import { randomUUID } from 'node:crypto';
import { RpcCode, fail, ok, type JsonRpcMessage, type JsonRpcRequest } from '../util/jsonrpc.ts';
import { sendJson, type Ctx, type Router } from '../util/http.ts';
import { createLogger } from '../util/logger.ts';
import { getWorkflow, listWorkflows } from '../core/workflows.ts';
import { listRuns, getRunDetail } from '../core/recorder.ts';
import { capabilityMatrix } from '../probes/runner.ts';
import type { OrchestrationEngine } from '../core/engine.ts';
import type { ConnectorRegistry } from '../core/registry.ts';
import type { JsonSchema } from '../util/schema.ts';

const log = createLogger('expose/mcp');
const PROTOCOL_VERSION = '2025-06-18';

export interface McpServerOptions {
  engine: OrchestrationEngine;
  registry: ConnectorRegistry;
  path?: string;
}

const sessions = new Set<string>();

function toolNameOf(id: string, name: string, exposed?: string): string {
  return (exposed ?? `run_${id}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || `run_${name}`;
}

interface ExposedTool {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  workflowId?: string;
  builtin?: string;
}

function exposedTools(registry: ConnectorRegistry): ExposedTool[] {
  const tools: ExposedTool[] = listWorkflows().map((w) => ({
    name: toolNameOf(w.id, w.name, w.definition.expose?.mcp?.toolName),
    title: w.name,
    description: `${w.description || 'オーケストレーションワークフロー'} (ステップ数 ${w.definition.steps.length}, mode=${w.definition.mode ?? 'sequential'})`,
    inputSchema: w.definition.inputSchema ?? { type: 'object', properties: {} },
    workflowId: w.id,
  }));

  tools.push({
    name: 'lab_list_capabilities',
    title: '連携先の能力一覧',
    description: '本ラボに登録済みの LLM / MCP / A2A / REST API コネクタと、その能力 (ツール・スキル・operation) を一覧する',
    inputSchema: {
      type: 'object',
      properties: { connectorKind: { type: 'string', enum: ['llm', 'mcp', 'a2a', 'api'], description: '絞り込む連携先種別' } },
    },
    builtin: 'capabilities',
  });
  tools.push({
    name: 'lab_invoke_capability',
    title: '連携先の能力を直接実行',
    description: '任意のコネクタの能力 (MCP ツール / A2A スキル / REST operation) を 1 件実行する',
    inputSchema: {
      type: 'object',
      properties: {
        connectorId: { type: 'string', description: 'コネクタ ID' },
        capability: { type: 'string', description: '能力名' },
        input: { type: 'object', description: '入力引数' },
      },
      required: ['connectorId', 'capability'],
    },
    builtin: 'invoke',
  });
  tools.push({
    name: 'lab_verification_matrix',
    title: '能力検証マトリクス',
    description: '直近の能力検証 (プローブ) 結果を pass / fail / skip の一覧で返す',
    inputSchema: { type: 'object', properties: {} },
    builtin: 'matrix',
  });
  void registry;
  return tools;
}

async function callTool(name: string, args: Record<string, unknown>, opts: McpServerOptions): Promise<{ text: string; structured?: unknown; isError?: boolean }> {
  const tool = exposedTools(opts.registry).find((t) => t.name === name);
  if (!tool) return { text: `未知のツール: ${name}`, isError: true };

  if (tool.builtin === 'capabilities') {
    const kind = args.connectorKind as 'llm' | 'mcp' | 'a2a' | 'api' | undefined;
    const connectors = opts.registry.list(kind);
    const payload = connectors.map((c) => ({
      id: c.id, name: c.name, kind: c.kind, enabled: c.enabled, status: c.lastStatus,
      capabilities: opts.registry.capabilities({ connectorId: c.id }).map((x) => ({ kind: x.kind, name: x.name, title: x.title, description: x.description })),
    }));
    return { text: JSON.stringify(payload, null, 2), structured: payload };
  }

  if (tool.builtin === 'invoke') {
    const connectorId = String(args.connectorId ?? '');
    const capability = String(args.capability ?? '');
    try {
      const r = await opts.registry.invoke(connectorId, capability, args.input ?? {});
      return { text: r.text, structured: r.data, isError: r.isError };
    } catch (e) {
      return { text: e instanceof Error ? e.message : String(e), isError: true };
    }
  }

  if (tool.builtin === 'matrix') {
    const m = capabilityMatrix();
    return { text: JSON.stringify(m, null, 2), structured: m };
  }

  const wf = tool.workflowId ? getWorkflow(tool.workflowId) : undefined;
  if (!wf) return { text: `ワークフローが見つかりません: ${tool.workflowId}`, isError: true };
  try {
    const result = await opts.engine.run(wf.definition, { input: args, trigger: 'mcp', workflowId: wf.id });
    const text = typeof result.output === 'string' ? result.output : JSON.stringify(result.output, null, 2);
    return {
      text: result.status === 'succeeded' ? text : `ワークフローが失敗しました: ${result.error}`,
      structured: { runId: result.runId, status: result.status, output: result.output, steps: result.steps.map((s) => ({ id: s.id, type: s.type, status: s.status, durationMs: s.durationMs })) },
      isError: result.status !== 'succeeded',
    };
  } catch (e) {
    return { text: e instanceof Error ? e.message : String(e), isError: true };
  }
}

async function handleRpc(msg: JsonRpcRequest, opts: McpServerOptions): Promise<unknown | null> {
  const p = (msg.params ?? {}) as Record<string, unknown>;
  switch (msg.method) {
    case 'initialize':
      return ok(msg.id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: true }, resources: { listChanged: true, subscribe: false }, logging: {} },
        serverInfo: { name: 'ai-orchestration-lab', title: 'AI Orchestration Lab', version: '1.0.0' },
        instructions: '登録済みオーケストレーションワークフローをツールとして提供します。lab_list_capabilities で連携先の能力を確認し、lab_invoke_capability で個別実行、run_* でワークフローを実行できます。',
      });
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return ok(msg.id, {});
    case 'tools/list':
      return ok(msg.id, {
        tools: exposedTools(opts.registry).map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema })),
      });
    case 'tools/call': {
      const r = await callTool(String(p.name ?? ''), (p.arguments ?? {}) as Record<string, unknown>, opts);
      return ok(msg.id, {
        content: [{ type: 'text', text: r.text }],
        ...(r.structured !== undefined ? { structuredContent: r.structured } : {}),
        ...(r.isError ? { isError: true } : {}),
      });
    }
    case 'resources/list':
      return ok(msg.id, {
        resources: [
          { uri: 'lab://capabilities', name: 'capabilities', title: '連携先の能力一覧', mimeType: 'application/json' },
          { uri: 'lab://verification', name: 'verification', title: '能力検証マトリクス', mimeType: 'application/json' },
          ...listRuns(20).map((r) => ({
            uri: `lab://runs/${r.id}`, name: r.id,
            title: `${r.workflowName} (${r.status})`, mimeType: 'application/json',
          })),
        ],
      });
    case 'resources/read': {
      const uri = String(p.uri ?? '');
      if (uri === 'lab://capabilities') {
        const payload = opts.registry.capabilities();
        return ok(msg.id, { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(payload, null, 2) }] });
      }
      if (uri === 'lab://verification') {
        return ok(msg.id, { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(capabilityMatrix(), null, 2) }] });
      }
      const m = /^lab:\/\/runs\/(.+)$/.exec(uri);
      if (m) {
        const detail = getRunDetail(m[1]);
        if (!detail.run) return fail(msg.id, { code: -32002, message: `run が見つかりません: ${m[1]}` });
        return ok(msg.id, { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(detail, null, 2) }] });
      }
      return fail(msg.id, { code: -32002, message: `リソースが見つかりません: ${uri}` });
    }
    default:
      return fail(msg.id, { code: RpcCode.MethodNotFound, message: `未対応のメソッド: ${msg.method}` });
  }
}

/** 本システム自体を MCP サーバ (Streamable HTTP) として公開する。 */
export function registerMcpServer(router: Router, opts: McpServerOptions): void {
  const path = opts.path ?? '/mcp';

  router.post(path, async (ctx: Ctx) => {
    const body = ctx.body as JsonRpcMessage | JsonRpcMessage[];
    const messages = Array.isArray(body) ? body : [body];
    const responses: unknown[] = [];
    for (const m of messages) {
      const r = await handleRpc(m as JsonRpcRequest, opts);
      if (r) responses.push(r);
      if ((m as JsonRpcRequest).method === 'initialize') {
        const sid = randomUUID();
        sessions.add(sid);
        ctx.res.setHeader('mcp-session-id', sid);
        log.info('MCP セッションを開始しました', { sessionId: sid });
      }
    }
    if (responses.length === 0) { ctx.res.writeHead(202).end(); return undefined; }
    sendJson(ctx.res, 200, responses.length === 1 ? responses[0] : responses);
    return undefined;
  });

  router.delete(path, (ctx: Ctx) => {
    sessions.delete(String(ctx.req.headers['mcp-session-id'] ?? ''));
    return { ok: true };
  });

  router.get(`${path}/info`, () => ({
    protocolVersion: PROTOCOL_VERSION,
    endpoint: path,
    transport: 'streamable-http',
    tools: exposedTools(opts.registry).map((t) => ({ name: t.name, title: t.title })),
    sessions: sessions.size,
  }));
}
