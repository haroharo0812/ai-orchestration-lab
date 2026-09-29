import { RpcError, parseSse, req, type JsonRpcResponse } from '../../util/jsonrpc.ts';
import { nextRpcId, uid } from '../../util/ids.ts';
import { createLogger } from '../../util/logger.ts';
import { nullTrace, type Trace } from '../types.ts';
import type { A2AMessage, A2AStreamEvent, AgentCard, Part, Task } from './types.ts';
import { TERMINAL_STATES } from './types.ts';

const log = createLogger('a2a/client');

export interface A2AClientOptions {
  /** エージェントのベース URL (末尾スラッシュ不要)。agent card はここから取得する */
  baseUrl: string;
  /** agent card を直接指定する場合の URL */
  cardUrl?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Bearer トークン等 */
  auth?: { type: 'bearer' | 'apiKey' | 'none'; token?: string; header?: string };
}

const CARD_PATHS = ['/.well-known/agent-card.json', '/.well-known/agent.json'];

/**
 * A2A クライアント。
 *  1) agent card を取得して能力を把握
 *  2) message/send または message/stream でタスクを依頼
 *  3) tasks/get でポーリング、tasks/cancel で取消
 */
export class A2AClient {
  private card: AgentCard | null = null;
  private readonly timeoutMs: number;

  private readonly opts: A2AClientOptions;
  private readonly connectorId: string;

  constructor(opts: A2AClientOptions, connectorId = 'a2a') {
    this.opts = opts;
    this.connectorId = connectorId;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  get agentCard(): AgentCard | null { return this.card; }

  private authHeaders(): Record<string, string> {
    const h: Record<string, string> = { ...(this.opts.headers ?? {}) };
    const a = this.opts.auth;
    if (a?.type === 'bearer' && a.token) h.authorization = `Bearer ${a.token}`;
    if (a?.type === 'apiKey' && a.token) h[a.header ?? 'x-api-key'] = a.token;
    return h;
  }

  /** agent card を取得する。/.well-known/agent-card.json → agent.json の順に試す。 */
  async fetchAgentCard(trace: Trace = nullTrace, force = false): Promise<AgentCard> {
    if (this.card && !force) return this.card;
    const candidates = this.opts.cardUrl ? [this.opts.cardUrl] : CARD_PATHS.map((p) => joinUrl(this.opts.baseUrl, p));
    let lastErr: unknown = null;
    for (const url of candidates) {
      const t0 = Date.now();
      trace.emit({ connectorId: this.connectorId, protocol: 'a2a', transport: 'http', direction: 'out', method: 'GET agent-card', summary: `→ GET ${url}`, payload: { url } });
      try {
        const res = await fetch(url, { headers: this.authHeaders(), signal: AbortSignal.timeout(this.timeoutMs) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const card = (await res.json()) as AgentCard;
        trace.emit({
          connectorId: this.connectorId, protocol: 'a2a', transport: 'http', direction: 'in',
          method: 'GET agent-card', summary: `← agent card: ${card.name}`, payload: card, durationMs: Date.now() - t0,
        });
        this.card = card;
        return card;
      } catch (e) {
        lastErr = e;
        trace.emit({
          connectorId: this.connectorId, protocol: 'a2a', transport: 'http', direction: 'in',
          method: 'GET agent-card', summary: `← 失敗 ${url}`, payload: { error: String(e) }, durationMs: Date.now() - t0,
        });
      }
    }
    throw new Error(`Agent Card を取得できませんでした (${candidates.join(', ')}): ${String(lastErr)}`);
  }

  /** JSON-RPC エンドポイント (agent card の url、無ければ baseUrl) */
  private endpoint(): string {
    const url = this.card?.url;
    if (url) return url;
    return this.opts.baseUrl;
  }

  async rpc(method: string, params: unknown, trace: Trace = nullTrace): Promise<unknown> {
    const id = nextRpcId();
    const body = req(id, method, params);
    const url = this.endpoint();
    const t0 = Date.now();
    trace.emit({ connectorId: this.connectorId, protocol: 'a2a', transport: 'http', direction: 'out', method, summary: `→ ${method}`, payload: body });

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...this.authHeaders() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let parsed: JsonRpcResponse;
    try {
      parsed = JSON.parse(text) as JsonRpcResponse;
    } catch {
      throw new Error(`A2A ${method}: JSON 以外の応答 (HTTP ${res.status}): ${text.slice(0, 300)}`);
    }
    trace.emit({
      connectorId: this.connectorId, protocol: 'a2a', transport: 'http', direction: 'in',
      method, summary: `← ${method} ${parsed.error ? 'error' : 'ok'}`, payload: parsed, durationMs: Date.now() - t0,
    });
    if (parsed.error) throw new RpcError(parsed.error.code, parsed.error.message, parsed.error.data);
    return parsed.result;
  }

  /** message/send。同期的に Task か Message が返る。 */
  async sendMessage(parts: Part[], opts: {
    taskId?: string; contextId?: string; metadata?: Record<string, unknown>;
    blocking?: boolean; acceptedOutputModes?: string[];
  } = {}, trace: Trace = nullTrace): Promise<Task | A2AMessage> {
    const message: A2AMessage = {
      kind: 'message',
      role: 'user',
      parts,
      messageId: uid('msg'),
      ...(opts.taskId ? { taskId: opts.taskId } : {}),
      ...(opts.contextId ? { contextId: opts.contextId } : {}),
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
    };
    const params = {
      message,
      configuration: {
        acceptedOutputModes: opts.acceptedOutputModes ?? ['text/plain', 'application/json'],
        blocking: opts.blocking ?? true,
      },
    };
    return (await this.rpc('message/send', params, trace)) as Task | A2AMessage;
  }

  /** message/stream。SSE で status-update / artifact-update を逐次受け取る。 */
  async *streamMessage(parts: Part[], opts: {
    taskId?: string; contextId?: string; metadata?: Record<string, unknown>;
  } = {}, trace: Trace = nullTrace): AsyncGenerator<A2AStreamEvent> {
    const message: A2AMessage = {
      kind: 'message', role: 'user', parts, messageId: uid('msg'),
      ...(opts.taskId ? { taskId: opts.taskId } : {}),
      ...(opts.contextId ? { contextId: opts.contextId } : {}),
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
    };
    const body = req(nextRpcId(), 'message/stream', { message });
    const url = this.endpoint();
    const t0 = Date.now();
    trace.emit({ connectorId: this.connectorId, protocol: 'a2a', transport: 'sse', direction: 'out', method: 'message/stream', summary: '→ message/stream', payload: body });

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...this.authHeaders() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok || !res.body) {
      const t = await res.text().catch(() => '');
      throw new Error(`A2A message/stream: HTTP ${res.status} ${t.slice(0, 200)}`);
    }
    let count = 0;
    for await (const ev of parseSse(res.body)) {
      let payload: JsonRpcResponse;
      try { payload = JSON.parse(ev.data) as JsonRpcResponse; } catch { continue; }
      count += 1;
      trace.emit({
        connectorId: this.connectorId, protocol: 'a2a', transport: 'sse', direction: 'in',
        method: 'message/stream', summary: `← event #${count}`, payload,
      });
      if (payload.error) throw new RpcError(payload.error.code, payload.error.message, payload.error.data);
      yield payload.result as A2AStreamEvent;
    }
    log.debug('A2A ストリーム終了', { events: count, ms: Date.now() - t0 });
  }

  async getTask(taskId: string, historyLength?: number, trace: Trace = nullTrace): Promise<Task> {
    return (await this.rpc('tasks/get', { id: taskId, ...(historyLength !== undefined ? { historyLength } : {}) }, trace)) as Task;
  }

  async cancelTask(taskId: string, trace: Trace = nullTrace): Promise<Task> {
    return (await this.rpc('tasks/cancel', { id: taskId }, trace)) as Task;
  }

  /** 終了状態になるまで tasks/get でポーリングする。 */
  async waitForTask(taskId: string, opts: { timeoutMs?: number; intervalMs?: number } = {}, trace: Trace = nullTrace): Promise<Task> {
    const deadline = Date.now() + (opts.timeoutMs ?? this.timeoutMs);
    const interval = opts.intervalMs ?? 300;
    let last: Task | null = null;
    for (;;) {
      last = await this.getTask(taskId, 50, trace);
      if (TERMINAL_STATES.includes(last.status.state) || last.status.state === 'input-required') return last;
      if (Date.now() > deadline) {
        throw new Error(`A2A タスク ${taskId} が期限内に完了しませんでした (最終状態: ${last.status.state})`);
      }
      await new Promise((r) => setTimeout(r, interval));
    }
  }
}

export function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${b}${p}`;
}
