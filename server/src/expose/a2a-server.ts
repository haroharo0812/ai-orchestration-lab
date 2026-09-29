import { randomUUID } from 'node:crypto';
import { RpcCode, fail, ok, type JsonRpcRequest } from '../util/jsonrpc.ts';
import { openSse, type Ctx, type Router } from '../util/http.ts';
import { run as dbRun, all, one, toJson, fromJson } from '../db/db.ts';
import { nowIso } from '../util/ids.ts';
import { createLogger } from '../util/logger.ts';
import { getWorkflow, listWorkflows } from '../core/workflows.ts';
import type { OrchestrationEngine } from '../core/engine.ts';
import type { WorkflowDef } from '../core/workflow-types.ts';
import type { A2AMessage, AgentCard, AgentSkill, Artifact, Part, Task, TaskState } from '../connectors/a2a/types.ts';

const log = createLogger('expose/a2a');

export interface A2AServerOptions {
  engine: OrchestrationEngine;
  baseUrl: string;
  /** JSON-RPC エンドポイントのパス */
  rpcPath?: string;
}

function textOf(parts: Part[]): string {
  return parts.map((p) => (p.kind === 'text' ? p.text : p.kind === 'data' ? JSON.stringify(p.data) : '')).filter(Boolean).join('\n');
}

function dataOf(parts: Part[]): Record<string, unknown> | null {
  for (const p of parts) if (p.kind === 'data') return p.data;
  return null;
}

function skillIdOf(wf: WorkflowDef & { id?: string }): string {
  return wf.expose?.a2a?.skillId ?? (wf.id ?? wf.name).replace(/[^a-zA-Z0-9_-]/g, '-');
}

/** 保存済みワークフローを A2A スキルとして公開する。 */
export function buildAgentCard(baseUrl: string, rpcPath: string): AgentCard {
  const skills: AgentSkill[] = listWorkflows().map((w) => {
    const def = w.definition;
    const props = Object.keys(def.inputSchema?.properties ?? {});
    return {
      id: skillIdOf({ ...def, id: w.id }),
      name: w.name,
      description: `${w.description || 'オーケストレーションワークフロー'}${props.length ? ` / 入力項目: ${props.join(', ')} (DataPart で指定可)` : ''}`,
      tags: [...(def.expose?.a2a?.tags ?? []), 'workflow', def.mode ?? 'sequential'],
      examples: def.expose?.a2a?.examples ?? [],
      inputModes: ['text/plain', 'application/json'],
      outputModes: ['text/plain', 'application/json'],
    };
  });

  return {
    protocolVersion: '0.3.0',
    name: 'ai-orchestration-lab',
    description: 'LLM / MCP / A2A / REST API を束ねるオーケストレーション検証ラボ。登録済みワークフローをスキルとして公開する。',
    url: `${baseUrl}${rpcPath}`,
    preferredTransport: 'JSONRPC',
    version: '1.0.0',
    provider: { organization: 'AI Orchestration Lab', url: baseUrl },
    capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: true },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills,
    securitySchemes: {},
    security: [],
    supportsAuthenticatedExtendedCard: false,
  };
}

/* ---------------------------- タスク永続化 ---------------------------- */

function saveTask(t: Task & { runId?: string | null; skillId?: string | null }): void {
  const exists = one('SELECT id FROM a2a_tasks WHERE id = ?', t.id);
  if (exists) {
    dbRun(
      'UPDATE a2a_tasks SET state=?, run_id=?, history_json=?, artifacts_json=?, status_json=?, updated_at=? WHERE id=?',
      t.status.state, t.runId ?? null, toJson(t.history) ?? '[]', toJson(t.artifacts) ?? '[]', toJson(t.status) ?? '{}', nowIso(), t.id,
    );
    return;
  }
  dbRun(
    'INSERT INTO a2a_tasks (id, context_id, state, run_id, skill_id, history_json, artifacts_json, status_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    t.id, t.contextId, t.status.state, t.runId ?? null, t.skillId ?? null,
    toJson(t.history) ?? '[]', toJson(t.artifacts) ?? '[]', toJson(t.status) ?? '{}', nowIso(), nowIso(),
  );
}

function loadTask(id: string): Task | null {
  const r = one<Record<string, unknown>>('SELECT * FROM a2a_tasks WHERE id = ?', id);
  if (!r) return null;
  return {
    kind: 'task',
    id: String(r.id),
    contextId: String(r.context_id),
    status: fromJson(r.status_json, { state: 'unknown' as TaskState }),
    artifacts: fromJson<Artifact[]>(r.artifacts_json, []),
    history: fromJson<A2AMessage[]>(r.history_json, []),
    metadata: { runId: r.run_id, skillId: r.skill_id },
  };
}

export function listExposedTasks(limit = 50): Record<string, unknown>[] {
  return all<Record<string, unknown>>('SELECT id, context_id, state, run_id, skill_id, created_at, updated_at FROM a2a_tasks ORDER BY created_at DESC LIMIT ?', limit);
}

/* ---------------------------- 実行 ---------------------------- */

function resolveWorkflowBySkill(skillId: string): { id: string; def: WorkflowDef } | null {
  for (const w of listWorkflows()) {
    if (skillIdOf({ ...w.definition, id: w.id }) === skillId || w.id === skillId || w.name === skillId) {
      return { id: w.id, def: w.definition };
    }
  }
  return null;
}

/** 本文らしさで優先される入力項目名 */
const TEXT_LIKE_KEYS = ['text', 'prompt', 'question', 'query', 'input', 'message', 'topic', 'content', 'body'];

/**
 * A2A のメッセージをワークフロー入力へ写像する。
 *   1. DataPart があればそれをそのまま入力にする (最も確実)
 *   2. 本文らしい項目名があればそこへ text を入れる
 *   3. 文字列項目が 1 つだけで既定値が無ければそこへ入れる
 *   4. それ以外は推測せず、スキーマの既定値に委ねる
 */
function buildInput(def: WorkflowDef, text: string, data: Record<string, unknown> | null): Record<string, unknown> {
  if (data && Object.keys(data).length) return data;
  const props = def.inputSchema?.properties ?? {};
  const keys = Object.keys(props);
  if (keys.length === 0) return {};

  const preferred = TEXT_LIKE_KEYS.find((k) => keys.includes(k) && props[k].type === 'string');
  if (preferred) return { [preferred]: text };

  const stringKeys = keys.filter((k) => props[k].type === 'string');
  if (stringKeys.length === 1 && props[stringKeys[0]].default === undefined) {
    return { [stringKeys[0]]: text };
  }
  return {};
}

export function registerA2AServer(router: Router, opts: A2AServerOptions): void {
  const rpcPath = opts.rpcPath ?? '/a2a';

  router.get('/.well-known/agent-card.json', () => buildAgentCard(opts.baseUrl, rpcPath));
  router.get('/.well-known/agent.json', () => buildAgentCard(opts.baseUrl, rpcPath));
  router.get('/a2a/tasks', () => ({ items: listExposedTasks() }));

  const handler = async (ctx: Ctx): Promise<unknown> => {
    const msg = ctx.body as JsonRpcRequest;
    if (!msg || msg.jsonrpc !== '2.0') {
      return fail(null, { code: RpcCode.InvalidRequest, message: 'JSON-RPC 2.0 のリクエストが必要です' });
    }
    const accept = String(ctx.req.headers.accept ?? '');
    if (msg.method === 'message/stream' || (accept.includes('text/event-stream') && msg.method?.startsWith('message/'))) {
      const sse = openSse(ctx.res);
      try {
        await handleStream(msg, opts, (ev) => sse.send({ jsonrpc: '2.0', id: msg.id, result: ev }));
      } catch (e) {
        sse.send({ jsonrpc: '2.0', id: msg.id, error: { code: RpcCode.InternalError, message: e instanceof Error ? e.message : String(e) } });
      }
      sse.close();
      return undefined;
    }
    return handleRpc(msg, opts);
  };

  router.post(rpcPath, handler);
  router.post(`${rpcPath}/`, handler);
}

async function handleRpc(msg: JsonRpcRequest, opts: A2AServerOptions): Promise<unknown> {
  const p = (msg.params ?? {}) as Record<string, unknown>;
  switch (msg.method) {
    case 'message/send': {
      const message = p.message as A2AMessage;
      if (!message?.parts) return fail(msg.id, { code: RpcCode.InvalidParams, message: 'message.parts が必要です' });
      const task = await executeAsTask(message, opts, () => {});
      return ok(msg.id, task);
    }
    case 'tasks/get': {
      const t = loadTask(String(p.id ?? ''));
      if (!t) return fail(msg.id, { code: RpcCode.TaskNotFound, message: `タスクが見つかりません: ${String(p.id)}` });
      const historyLength = p.historyLength === undefined ? undefined : Number(p.historyLength);
      return ok(msg.id, historyLength === undefined ? t : { ...t, history: t.history?.slice(-historyLength) ?? [] });
    }
    case 'tasks/cancel': {
      const t = loadTask(String(p.id ?? ''));
      if (!t) return fail(msg.id, { code: RpcCode.TaskNotFound, message: `タスクが見つかりません: ${String(p.id)}` });
      if (['completed', 'failed', 'rejected', 'canceled'].includes(t.status.state)) {
        return fail(msg.id, { code: RpcCode.TaskNotCancelable, message: `状態 ${t.status.state} のタスクは取消できません` });
      }
      t.status = { state: 'canceled', timestamp: nowIso() };
      saveTask(t);
      return ok(msg.id, t);
    }
    case 'tasks/pushNotificationConfig/set':
      return fail(msg.id, { code: RpcCode.PushNotificationNotSupported, message: 'push 通知には対応していません' });
    default:
      return fail(msg.id, { code: RpcCode.MethodNotFound, message: `未対応のメソッド: ${msg.method}` });
  }
}

async function handleStream(msg: JsonRpcRequest, opts: A2AServerOptions, emit: (ev: unknown) => void): Promise<void> {
  const p = (msg.params ?? {}) as Record<string, unknown>;
  const message = p.message as A2AMessage;
  if (!message?.parts) throw new Error('message.parts が必要です');
  await executeAsTask(message, opts, emit, true);
}

async function executeAsTask(
  message: A2AMessage,
  opts: A2AServerOptions,
  emit: (ev: unknown) => void,
  streaming = false,
): Promise<Task> {
  const skillId = String(message.metadata?.skillId ?? '');
  const text = textOf(message.parts);
  const data = dataOf(message.parts);

  const task: Task & { runId?: string | null; skillId?: string | null } = {
    kind: 'task',
    id: message.taskId ?? randomUUID(),
    contextId: message.contextId ?? randomUUID(),
    status: { state: 'submitted', timestamp: nowIso() },
    artifacts: [],
    history: [message],
    skillId: skillId || null,
  };
  saveTask(task);
  if (streaming) emit(task);

  const setState = (state: TaskState, note?: string, final = false): void => {
    task.status = {
      state,
      timestamp: nowIso(),
      ...(note ? { message: { kind: 'message', role: 'agent', parts: [{ kind: 'text', text: note }], messageId: randomUUID(), taskId: task.id, contextId: task.contextId } } : {}),
    };
    saveTask(task);
    if (streaming) emit({ kind: 'status-update', taskId: task.id, contextId: task.contextId, status: task.status, final });
  };

  const resolved = skillId ? resolveWorkflowBySkill(skillId) : null;
  if (skillId && !resolved) {
    setState('rejected', `スキル '${skillId}' に対応するワークフローがありません`, true);
    return task;
  }
  const chosen = resolved ?? (() => {
    const list = listWorkflows();
    const hit = list.find((w) => text.includes(w.name)) ?? list[0];
    return hit ? { id: hit.id, def: hit.definition } : null;
  })();

  if (!chosen) {
    setState('failed', '公開されているワークフローがありません', true);
    return task;
  }

  setState('working', `ワークフロー '${chosen.def.name}' を実行します`);

  try {
    const input = buildInput(chosen.def, text, data);
    const result = await opts.engine.run(chosen.def, {
      input,
      trigger: 'a2a',
      workflowId: chosen.id,
      onEvent: (ev) => {
        if (!streaming) return;
        if (ev.type === 'step.start') {
          task.status = { state: 'working', timestamp: nowIso() };
          emit({
            kind: 'status-update', taskId: task.id, contextId: task.contextId,
            status: { state: 'working', timestamp: nowIso(), message: { kind: 'message', role: 'agent', parts: [{ kind: 'text', text: `ステップ ${ev.stepId} を実行中` }], messageId: randomUUID(), taskId: task.id, contextId: task.contextId } },
            final: false,
          });
        }
      },
    });
    task.runId = result.runId;

    const outText = typeof result.output === 'string' ? result.output : JSON.stringify(result.output, null, 2);
    const artifact: Artifact = {
      artifactId: randomUUID(),
      name: chosen.def.name,
      description: chosen.def.description ?? '',
      parts: [
        { kind: 'text', text: outText },
        ...(result.output && typeof result.output === 'object' ? [{ kind: 'data' as const, data: result.output as Record<string, unknown> }] : []),
      ],
      metadata: { runId: result.runId, steps: result.steps.length, durationMs: result.durationMs },
    };
    (task.artifacts ??= []).push(artifact);
    if (streaming) emit({ kind: 'artifact-update', taskId: task.id, contextId: task.contextId, artifact, append: false, lastChunk: true });

    if (result.status === 'succeeded') setState('completed', outText.slice(0, 2000), true);
    else setState('failed', result.error ?? 'ワークフローが失敗しました', true);
    log.info('A2A 経由でワークフローを実行しました', { skillId, workflow: chosen.def.name, runId: result.runId, status: result.status });
  } catch (e) {
    setState('failed', e instanceof Error ? e.message : String(e), true);
  }

  saveTask(task);
  return task;
}
