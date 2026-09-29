import { HttpError, openSse, type Ctx, type Router } from '../util/http.ts';
import { all, one, run as dbRun, fromJson, toJson } from '../db/db.ts';
import { nowIso, uid } from '../util/ids.ts';
import { registry } from '../core/registry.ts';
import { deleteWorkflow, getWorkflow, listWorkflows, loadWorkflowsFromDir, saveWorkflow, validateWorkflow } from '../core/workflows.ts';
import { getRunDetail, listFrames, listRuns, standaloneTrace } from '../core/recorder.ts';
import { runAgentLoop, collectTools } from '../core/agentloop.ts';
import { runProbes, listProbeRuns, getProbeRun, capabilityMatrix } from '../probes/runner.ts';
import { PROBES } from '../probes/catalog.ts';
import { ENGINE_PROBES } from '../probes/engine-probes.ts';
import { buildReport } from './report.ts';
import type { OrchestrationEngine } from '../core/engine.ts';
import type { ConnectorKind } from '../connectors/types.ts';
import type { WorkflowDef } from '../core/workflow-types.ts';

export interface ApiDeps {
  engine: OrchestrationEngine;
  startedAt: string;
  baseUrl: string;
}

export function registerApiRoutes(router: Router, deps: ApiDeps): void {
  const { engine } = deps;

  /* ---------------------------- 概要 ---------------------------- */

  router.get('/api/health', () => ({ status: 'ok', startedAt: deps.startedAt, now: nowIso() }));

  router.get('/api/overview', () => {
    const connectors = registry.list();
    const caps = registry.capabilities();
    const runs = listRuns(10);
    const probeRuns = listProbeRuns(1);
    const totals = one<Record<string, unknown>>(
      `SELECT (SELECT COUNT(*) FROM runs) AS runs,
              (SELECT COUNT(*) FROM frames) AS frames,
              (SELECT COUNT(*) FROM run_steps) AS steps,
              (SELECT COUNT(*) FROM notes) AS notes`,
    );
    return {
      connectors: {
        total: connectors.length,
        enabled: connectors.filter((c) => c.enabled).length,
        byKind: countBy(connectors.map((c) => c.kind)),
        up: connectors.filter((c) => c.lastStatus === 'up').length,
        down: connectors.filter((c) => c.lastStatus === 'down').length,
      },
      capabilities: { total: caps.length, byKind: countBy(caps.map((c) => c.kind)), byConnectorKind: countBy(caps.map((c) => c.connectorKind)) },
      workflows: listWorkflows().length,
      recentRuns: runs,
      totals,
      lastProbeRun: probeRuns[0] ?? null,
      endpoints: {
        a2aAgentCard: `${deps.baseUrl}/.well-known/agent-card.json`,
        a2aRpc: `${deps.baseUrl}/a2a`,
        mcp: `${deps.baseUrl}/mcp`,
      },
    };
  });

  /* ---------------------------- コネクタ ---------------------------- */

  router.get('/api/connectors', (ctx) => {
    const kind = ctx.query.get('kind') as ConnectorKind | null;
    return { items: registry.list(kind ?? undefined).map((c) => ({ ...c, config: redactConfig(c.config) })) };
  });

  router.get('/api/connectors/:id', (ctx) => {
    const c = registry.get(ctx.params.id);
    if (!c) throw new HttpError(404, `コネクタが見つかりません: ${ctx.params.id}`);
    return { ...c, config: redactConfig(c.config), capabilities: registry.capabilities({ connectorId: c.id }) };
  });

  router.post('/api/connectors', (ctx) => {
    const b = ctx.body as { id?: string; name?: string; kind?: ConnectorKind; description?: string; config?: Record<string, unknown>; enabled?: boolean };
    if (!b?.name || !b?.kind) throw new HttpError(400, 'name と kind は必須です');
    if (!['llm', 'mcp', 'a2a', 'api'].includes(b.kind)) throw new HttpError(400, `kind が不正です: ${b.kind}`);
    return registry.create({ id: b.id, name: b.name, kind: b.kind, description: b.description, config: b.config ?? {}, enabled: b.enabled });
  });

  router.put('/api/connectors/:id', (ctx) => {
    const b = ctx.body as Record<string, unknown>;
    return registry.update(ctx.params.id, b as never);
  });

  router.delete('/api/connectors/:id', async (ctx) => {
    await registry.remove(ctx.params.id);
    return { ok: true };
  });

  router.post('/api/connectors/:id/health', async (ctx) => registry.health(ctx.params.id));

  router.post('/api/connectors/:id/discover', async (ctx) => ({
    items: await registry.refreshCapabilities(ctx.params.id),
  }));

  router.post('/api/connectors/discover-all', async () => ({ results: await registry.refreshAll() }));
  router.post('/api/connectors/health-all', async () => ({ results: await registry.healthAll() }));

  router.post('/api/connectors/:id/invoke', async (ctx) => {
    const b = (ctx.body ?? {}) as { capability?: string; input?: unknown; timeoutMs?: number };
    if (!b.capability) throw new HttpError(400, 'capability は必須です');
    const t0 = Date.now();
    const r = await registry.invoke(ctx.params.id, b.capability, b.input ?? {}, { trace: standaloneTrace(), timeoutMs: b.timeoutMs });
    return { ...r, durationMs: Date.now() - t0 };
  });

  router.get('/api/capabilities', (ctx) => ({
    items: registry.capabilities({
      connectorId: ctx.query.get('connectorId') ?? undefined,
      kind: ctx.query.get('kind') ?? undefined,
      connectorKind: (ctx.query.get('connectorKind') as ConnectorKind) ?? undefined,
    }),
  }));

  /* ---------------------------- ワークフロー ---------------------------- */

  router.get('/api/workflows', () => ({ items: listWorkflows() }));

  router.get('/api/workflows/:id', (ctx) => {
    const w = getWorkflow(ctx.params.id);
    if (!w) throw new HttpError(404, `ワークフローが見つかりません: ${ctx.params.id}`);
    return w;
  });

  router.post('/api/workflows', (ctx) => {
    const def = ctx.body as WorkflowDef;
    try {
      return saveWorkflow(def, 'api');
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : String(e));
    }
  });

  router.put('/api/workflows/:id', (ctx) => {
    const def = { ...(ctx.body as WorkflowDef), id: ctx.params.id };
    try {
      return saveWorkflow(def, 'api');
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : String(e));
    }
  });

  router.delete('/api/workflows/:id', (ctx) => { deleteWorkflow(ctx.params.id); return { ok: true }; });

  router.post('/api/workflows/validate', (ctx) => {
    try {
      validateWorkflow(ctx.body as WorkflowDef);
      return { valid: true, issues: [] };
    } catch (e) {
      return { valid: false, issues: [e instanceof Error ? e.message : String(e)] };
    }
  });

  router.post('/api/workflows/reload', () => ({ results: loadWorkflowsFromDir() }));

  router.post('/api/workflows/:id/run', async (ctx) => {
    const w = getWorkflow(ctx.params.id);
    if (!w) throw new HttpError(404, `ワークフローが見つかりません: ${ctx.params.id}`);
    const b = (ctx.body ?? {}) as { input?: Record<string, unknown> };
    try {
      return await engine.run(w.definition, { input: b.input ?? {}, trigger: 'api', workflowId: w.id });
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : String(e));
    }
  });

  /** SSE でステップ進行を配信しながら実行する */
  router.post('/api/workflows/:id/stream', async (ctx) => {
    const w = getWorkflow(ctx.params.id);
    if (!w) throw new HttpError(404, `ワークフローが見つかりません: ${ctx.params.id}`);
    const b = (ctx.body ?? {}) as { input?: Record<string, unknown> };
    const sse = openSse(ctx.res);
    try {
      const result = await engine.run(w.definition, {
        input: b.input ?? {},
        trigger: 'api',
        workflowId: w.id,
        onEvent: (ev) => sse.send(ev, ev.type),
      });
      sse.send(result, 'result');
    } catch (e) {
      sse.send({ error: e instanceof Error ? e.message : String(e) }, 'error');
    }
    sse.close();
    return undefined;
  });

  /** 定義を保存せずにその場で実行する (試験用) */
  router.post('/api/workflows/run-adhoc', async (ctx) => {
    const b = (ctx.body ?? {}) as { definition?: WorkflowDef; input?: Record<string, unknown> };
    if (!b.definition) throw new HttpError(400, 'definition は必須です');
    try {
      validateWorkflow(b.definition);
      return await engine.run(b.definition, { input: b.input ?? {}, trigger: 'api' });
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : String(e));
    }
  });

  /* ---------------------------- 実行記録 ---------------------------- */

  router.get('/api/runs', (ctx) => ({
    items: listRuns(Number(ctx.query.get('limit') ?? 50), Number(ctx.query.get('offset') ?? 0)),
  }));

  router.get('/api/runs/:id', (ctx) => {
    const d = getRunDetail(ctx.params.id);
    if (!d.run) throw new HttpError(404, `run が見つかりません: ${ctx.params.id}`);
    return d;
  });

  router.get('/api/frames', (ctx) => ({
    items: listFrames({
      connectorId: ctx.query.get('connectorId') ?? undefined,
      protocol: ctx.query.get('protocol') ?? undefined,
      limit: Number(ctx.query.get('limit') ?? 100),
    }),
  }));

  /* ---------------------------- 能力検証 ---------------------------- */

  router.get('/api/probes/catalog', () => ({
    connectorProbes: PROBES.map((p) => ({ id: p.id, kind: p.kind, category: p.category, title: p.title, question: p.question })),
    engineProbes: ENGINE_PROBES.map((p) => ({ id: p.id, kind: 'engine', category: p.category, title: p.title, question: p.question })),
  }));

  router.post('/api/probes/run', async (ctx) => {
    const b = (ctx.body ?? {}) as { target?: string; refresh?: boolean };
    return runProbes({ registry, engine, target: b.target ?? 'all', refresh: b.refresh !== false });
  });

  router.post('/api/probes/stream', async (ctx) => {
    const b = (ctx.body ?? {}) as { target?: string; refresh?: boolean };
    const sse = openSse(ctx.res);
    try {
      const summary = await runProbes({
        registry, engine, target: b.target ?? 'all', refresh: b.refresh !== false,
        onProgress: (r) => sse.send(r, 'probe'),
      });
      sse.send(summary, 'summary');
    } catch (e) {
      sse.send({ error: e instanceof Error ? e.message : String(e) }, 'error');
    }
    sse.close();
    return undefined;
  });

  router.get('/api/probes/runs', () => ({ items: listProbeRuns(30) }));
  router.get('/api/probes/runs/:id', (ctx) => {
    const r = getProbeRun(ctx.params.id);
    if (!r.run) throw new HttpError(404, `検証実行が見つかりません: ${ctx.params.id}`);
    return r;
  });
  router.get('/api/probes/matrix', () => capabilityMatrix());

  /* ---------------------------- エージェント試行 ---------------------------- */

  router.get('/api/agent/tools', (ctx) => {
    const connectorKind = ctx.query.get('connectorKind') as 'mcp' | 'a2a' | 'api' | null;
    const { defs, map } = collectTools(registry, connectorKind ? [{ connectorKind }] : undefined);
    return {
      items: defs.map((d) => ({
        name: d.name,
        description: d.description,
        connectorId: map.get(d.name)?.connectorId,
        connectorKind: map.get(d.name)?.connectorKind,
        capability: map.get(d.name)?.name,
        inputSchema: d.inputSchema,
      })),
    };
  });

  router.post('/api/agent/run', async (ctx) => {
    const b = (ctx.body ?? {}) as {
      llmConnectorId?: string; prompt?: string; system?: string;
      tools?: { connectorId?: string; connectorKind?: 'mcp' | 'a2a' | 'api'; names?: string[] }[];
      maxIterations?: number; responseFormat?: 'text' | 'json'; model?: string;
    };
    if (!b.prompt) throw new HttpError(400, 'prompt は必須です');
    const llmId = b.llmConnectorId ?? registry.list('llm').find((c) => c.enabled)?.id;
    if (!llmId) throw new HttpError(400, '有効な LLM コネクタがありません');
    const trace = standaloneTrace();
    const t0 = Date.now();
    const r = await runAgentLoop({
      llmConnectorId: llmId,
      prompt: b.prompt,
      system: b.system,
      tools: b.tools,
      maxIterations: b.maxIterations ?? 4,
      responseFormat: b.responseFormat,
      model: b.model,
    }, { registry, trace });
    return { ...r, durationMs: Date.now() - t0 };
  });

  /* ---------------------------- 検証メモ ---------------------------- */

  router.get('/api/notes', (ctx) => {
    const subjectType = ctx.query.get('subjectType');
    const subjectId = ctx.query.get('subjectId');
    const rows = subjectType
      ? all<Record<string, unknown>>('SELECT * FROM notes WHERE subject_type=? AND (subject_id=? OR ? IS NULL) ORDER BY created_at DESC', subjectType, subjectId, subjectId)
      : all<Record<string, unknown>>('SELECT * FROM notes ORDER BY created_at DESC LIMIT 200');
    return { items: rows };
  });

  router.post('/api/notes', (ctx) => {
    const b = (ctx.body ?? {}) as { title?: string; body?: string; subjectType?: string; subjectId?: string; tags?: string; verdict?: string };
    if (!b.title) throw new HttpError(400, 'title は必須です');
    const id = uid('note');
    dbRun(
      'INSERT INTO notes (id, subject_type, subject_id, title, body, tags, verdict, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
      id, b.subjectType ?? 'general', b.subjectId ?? null, b.title, b.body ?? '', b.tags ?? '', b.verdict ?? 'info', nowIso(), nowIso(),
    );
    return one('SELECT * FROM notes WHERE id = ?', id);
  });

  router.put('/api/notes/:id', (ctx) => {
    const b = (ctx.body ?? {}) as Record<string, string>;
    const cur = one<Record<string, unknown>>('SELECT * FROM notes WHERE id = ?', ctx.params.id);
    if (!cur) throw new HttpError(404, 'メモが見つかりません');
    dbRun(
      'UPDATE notes SET title=?, body=?, tags=?, verdict=?, updated_at=? WHERE id=?',
      b.title ?? cur.title, b.body ?? cur.body, b.tags ?? cur.tags, b.verdict ?? cur.verdict, nowIso(), ctx.params.id,
    );
    return one('SELECT * FROM notes WHERE id = ?', ctx.params.id);
  });

  router.delete('/api/notes/:id', (ctx) => { dbRun('DELETE FROM notes WHERE id = ?', ctx.params.id); return { ok: true }; });

  /* ---------------------------- レポート出力 ---------------------------- */

  router.get('/api/report', (ctx: Ctx) => {
    const md = buildReport(deps.baseUrl);
    if (ctx.query.get('format') === 'json') return { markdown: md };
    ctx.res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
    ctx.res.end(md);
    return undefined;
  });

  router.get('/api/export', () => ({
    exportedAt: nowIso(),
    connectors: registry.list().map((c) => ({ ...c, config: redactConfig(c.config) })),
    capabilities: registry.capabilities(),
    workflows: listWorkflows(),
    recentRuns: listRuns(50),
    matrix: capabilityMatrix(),
    notes: all('SELECT * FROM notes ORDER BY created_at DESC'),
  }));
}

function countBy(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
}

/** 設定値のうち秘匿すべき項目を伏せる */
export function redactConfig(config: Record<string, unknown>): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(config ?? {})) as Record<string, unknown>;
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (/^(apiKey|token|password|secret|authorization)$/i.test(k) && typeof v === 'string' && v) {
        (node as Record<string, unknown>)[k] = '***';
      } else walk(v);
    }
  };
  walk(clone);
  return clone;
}

export { toJson, fromJson };
