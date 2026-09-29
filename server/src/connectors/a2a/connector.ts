import { A2AClient } from './client.ts';
import { TERMINAL_STATES, plainTextOf, resultDataOf, resultTextOf, type A2AMessage, type Part, type Task } from './types.ts';
import { ConnectorError } from '../../util/errors.ts';
import { nullTrace, type Connector, type ConnectorRecord, type HealthResult, type InvokeOptions, type InvokeResult, type Trace, type UnifiedCapability } from '../types.ts';
import type { JsonSchema } from '../../util/schema.ts';

const SKILL_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    text: { type: 'string', description: 'エージェントへ渡す本文' },
    data: { type: 'object', description: '構造化データ (DataPart として送信)' },
    taskId: { type: 'string', description: '継続する既存タスク ID' },
    contextId: { type: 'string', description: '会話コンテキスト ID' },
    stream: { type: 'boolean', description: 'true で message/stream を使用', default: false },
  },
  required: ['text'],
};

/**
 * A2A エージェント連携コネクタ。
 * agent card の skills を UnifiedCapability に正規化し、message/send・message/stream を実行する。
 * skill を指定しない汎用呼び出しは "message" という名前の能力として公開する。
 */
export class A2AConnector implements Connector {
  private client: A2AClient;

  readonly record: ConnectorRecord;

  constructor(record: ConnectorRecord) {
    this.record = record;
    const cfg = record.config;
    this.client = new A2AClient({
      baseUrl: String(cfg.baseUrl ?? cfg.url ?? ''),
      cardUrl: cfg.cardUrl ? String(cfg.cardUrl) : undefined,
      headers: (cfg.headers as Record<string, string>) ?? {},
      timeoutMs: cfg.timeoutMs ? Number(cfg.timeoutMs) : undefined,
      auth: (cfg.auth as { type: 'bearer' | 'apiKey' | 'none'; token?: string; header?: string }) ?? { type: 'none' },
    }, record.id);
  }

  async connect(trace: Trace = nullTrace): Promise<void> {
    try {
      await this.client.fetchAgentCard(trace);
    } catch (e) {
      throw new ConnectorError({
        kind: 'a2a.card', connectorId: this.record.id,
        message: `Agent Card を取得できません: ${e instanceof Error ? e.message : String(e)}`,
        detail: { baseUrl: this.record.config.baseUrl }, cause: e, retryable: true,
      });
    }
  }

  async close(): Promise<void> { /* HTTP のためセッション保持なし */ }

  async healthCheck(trace: Trace = nullTrace): Promise<HealthResult> {
    const t0 = Date.now();
    try {
      const card = await this.client.fetchAgentCard(trace, true);
      return {
        ok: true,
        detail: `${card.name} v${card.version} / protocol ${card.protocolVersion} / skills ${card.skills?.length ?? 0}`,
        latencyMs: Date.now() - t0,
        info: {
          url: card.url,
          preferredTransport: card.preferredTransport ?? 'JSONRPC',
          capabilities: card.capabilities ?? {},
          defaultInputModes: card.defaultInputModes ?? [],
          defaultOutputModes: card.defaultOutputModes ?? [],
        },
      };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e), latencyMs: Date.now() - t0 };
    }
  }

  async discover(trace: Trace = nullTrace): Promise<UnifiedCapability[]> {
    const card = await this.client.fetchAgentCard(trace, true);
    const base = { connectorId: this.record.id, connectorName: this.record.name, connectorKind: 'a2a' as const };
    const caps: UnifiedCapability[] = (card.skills ?? []).map((s) => ({
      ...base,
      id: `${this.record.id}:skill:${s.id}`,
      kind: 'skill' as const,
      name: s.id,
      title: s.name,
      description: s.description,
      inputSchema: SKILL_INPUT_SCHEMA,
      meta: {
        tags: s.tags ?? [],
        examples: s.examples ?? [],
        inputModes: s.inputModes ?? card.defaultInputModes ?? [],
        outputModes: s.outputModes ?? card.defaultOutputModes ?? [],
        streaming: card.capabilities?.streaming ?? false,
      },
    }));
    caps.push({
      ...base,
      id: `${this.record.id}:skill:message`,
      kind: 'skill',
      name: 'message',
      title: `${card.name} へ自由にメッセージを送る`,
      description: card.description,
      inputSchema: SKILL_INPUT_SCHEMA,
      meta: { generic: true, streaming: card.capabilities?.streaming ?? false },
    });
    return caps;
  }

  async invoke(capabilityName: string, input: unknown, opts: InvokeOptions = {}): Promise<InvokeResult> {
    const trace = opts.trace ?? nullTrace;
    await this.client.fetchAgentCard(trace);
    const card = this.client.agentCard;

    const inp = normalizeInput(input);
    const parts: Part[] = [{ kind: 'text', text: inp.text }];
    if (inp.data) parts.push({ kind: 'data', data: inp.data });

    const metadata: Record<string, unknown> = {};
    if (capabilityName && capabilityName !== 'message') metadata.skillId = capabilityName;

    const wantStream = inp.stream === true && card?.capabilities?.streaming === true;

    if (wantStream) {
      let finalTask: Task | null = null;
      let text = '';
      const events: unknown[] = [];
      for await (const ev of this.client.streamMessage(parts, { taskId: inp.taskId, contextId: inp.contextId, metadata }, trace)) {
        events.push(ev);
        opts.onEvent?.({ type: (ev as { kind?: string }).kind ?? 'event', data: ev });
        if ((ev as { kind?: string }).kind === 'task') finalTask = ev as Task;
        if ((ev as { kind?: string }).kind === 'artifact-update') {
          const a = (ev as { artifact: { parts: Part[] } }).artifact;
          text += a.parts.map((p) => (p.kind === 'text' ? p.text : '')).join('');
        }
        if ((ev as { kind?: string }).kind === 'status-update') {
          const s = ev as { status: { state: string; message?: A2AMessage }; taskId: string; contextId: string };
          if (s.status.message) text += plainTextOf(s.status.message.parts);
          if (TERMINAL_STATES.includes(s.status.state as never)) {
            finalTask = await this.client.getTask(s.taskId, 50, trace);
          }
        }
      }
      const outText = text || (finalTask ? resultTextOf(finalTask) : '');
      return {
        text: outText,
        data: finalTask ? resultDataOf(finalTask) : outText,
        raw: { streamed: true, events, task: finalTask },
        isError: finalTask?.status.state === 'failed' || finalTask?.status.state === 'rejected',
        meta: { taskId: finalTask?.id, contextId: finalTask?.contextId, state: finalTask?.status.state, eventCount: events.length },
      };
    }

    let result = await this.client.sendMessage(parts, {
      taskId: inp.taskId, contextId: inp.contextId,
      metadata: Object.keys(metadata).length ? metadata : undefined,
      blocking: true,
    }, trace);

    if (result.kind === 'task' && !TERMINAL_STATES.includes(result.status.state) && result.status.state !== 'input-required') {
      result = await this.client.waitForTask(result.id, { timeoutMs: opts.timeoutMs }, trace);
    }

    const text = resultTextOf(result);
    if (result.kind === 'task') {
      return {
        text,
        data: resultDataOf(result) ?? text,
        raw: result,
        isError: result.status.state === 'failed' || result.status.state === 'rejected',
        meta: {
          taskId: result.id, contextId: result.contextId,
          state: result.status.state, artifacts: result.artifacts?.length ?? 0,
        },
      };
    }
    return {
      text,
      data: resultDataOf(result) ?? text,
      raw: result,
      meta: { messageId: result.messageId },
    };
  }

  /** 実行中タスクの取消 (検証用に公開) */
  async cancel(taskId: string, trace: Trace = nullTrace): Promise<Task> {
    return this.client.cancelTask(taskId, trace);
  }

  raw(): A2AClient { return this.client; }
}

function normalizeInput(input: unknown): { text: string; data?: Record<string, unknown>; taskId?: string; contextId?: string; stream?: boolean } {
  if (typeof input === 'string') return { text: input };
  if (input && typeof input === 'object') {
    const o = input as Record<string, unknown>;
    const text = typeof o.text === 'string' ? o.text
      : typeof o.message === 'string' ? o.message
      : typeof o.prompt === 'string' ? o.prompt
      : JSON.stringify(o);
    const rest: Record<string, unknown> = { ...o };
    delete rest.text; delete rest.message; delete rest.prompt;
    delete rest.taskId; delete rest.contextId; delete rest.stream; delete rest.data;
    const data = (o.data as Record<string, unknown>) ?? (Object.keys(rest).length ? rest : undefined);
    return {
      text,
      data,
      taskId: o.taskId ? String(o.taskId) : undefined,
      contextId: o.contextId ? String(o.contextId) : undefined,
      stream: o.stream === true,
    };
  }
  return { text: String(input ?? '') };
}
