import { createLogger } from '../util/logger.ts';
import { validate, formatIssues } from '../util/schema.ts';
import { toToolName, type ConnectorRegistry } from './registry.ts';
import { extractJson } from '../connectors/llm/connector.ts';
import type { RunRecorder } from './recorder.ts';
import type { ChatMessage, ChatResponse, LlmToolDef } from '../connectors/llm/types.ts';
import type { Trace, UnifiedCapability } from '../connectors/types.ts';
import { nullTrace } from '../connectors/types.ts';

const log = createLogger('agentloop');

export interface ToolSelector {
  /** 対象コネクタ ID。省略時は全コネクタ */
  connectorId?: string;
  /** 対象コネクタ種別 (mcp / a2a / api) */
  connectorKind?: 'mcp' | 'a2a' | 'api';
  /** 能力名のホワイトリスト */
  names?: string[];
  /** 能力名の除外リスト */
  exclude?: string[];
}

export interface AgentLoopParams {
  llmConnectorId: string;
  prompt: string;
  system?: string;
  history?: ChatMessage[];
  tools?: ToolSelector[];
  maxIterations?: number;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  responseFormat?: 'text' | 'json';
  toolChoice?: 'auto' | 'none' | 'required';
  /** ツール 1 件あたりのタイムアウト */
  toolTimeoutMs?: number;
}

export interface ToolInvocationLog {
  iteration: number;
  toolName: string;
  connectorId: string;
  connectorKind: string;
  capability: string;
  input: unknown;
  output: unknown;
  text: string;
  ok: boolean;
  error?: string;
  durationMs: number;
}

export interface AgentLoopResult {
  text: string;
  data: unknown;
  iterations: number;
  finishReason: string;
  toolInvocations: ToolInvocationLog[];
  messages: ChatMessage[];
  usage: { inputTokens: number; outputTokens: number };
  availableTools: string[];
  model: string;
}

export interface AgentLoopContext {
  registry: ConnectorRegistry;
  trace?: Trace;
  recorder?: RunRecorder;
  parentStepId?: string;
}

/** 選択条件に合う能力を集め、LLM のツール定義へ変換する。 */
export function collectTools(
  registry: ConnectorRegistry,
  selectors: ToolSelector[] | undefined,
): { defs: LlmToolDef[]; map: Map<string, UnifiedCapability> } {
  const map = new Map<string, UnifiedCapability>();
  const defs: LlmToolDef[] = [];
  const list = selectors && selectors.length ? selectors : [{}];

  for (const sel of list) {
    const caps = registry.capabilities({
      connectorId: sel.connectorId,
      connectorKind: sel.connectorKind,
    });
    for (const cap of caps) {
      // LLM 自身 (model) と resource は自動ツール化しない
      if (cap.kind === 'model' || cap.kind === 'resource') continue;
      if (sel.names && sel.names.length && !sel.names.includes(cap.name)) continue;
      if (sel.exclude && sel.exclude.includes(cap.name)) continue;
      const toolName = toToolName(cap);
      if (map.has(toolName)) continue;
      map.set(toolName, cap);
      defs.push({
        name: toolName,
        description: buildDescription(cap),
        inputSchema: cap.inputSchema ?? { type: 'object', properties: {} },
      });
    }
  }
  return { defs, map };
}

function buildDescription(cap: UnifiedCapability): string {
  const kindLabel = cap.connectorKind === 'mcp' ? 'MCP ツール'
    : cap.connectorKind === 'a2a' ? 'A2A エージェントスキル'
    : cap.connectorKind === 'api' ? 'REST API 操作' : '能力';
  const extra = cap.connectorKind === 'api' && cap.meta?.method ? ` (${cap.meta.method} ${cap.meta.path})` : '';
  return `[${kindLabel} / ${cap.connectorName}] ${cap.description || cap.title}${extra}`.slice(0, 900);
}

/**
 * LLM とツール (MCP / A2A / REST API) を組み合わせたエージェントループ。
 * 「モデルがツールを選び、実行結果を読み、次を決める」という流れを
 * 連携先の種類に依らず同じコードで回す。
 */
export async function runAgentLoop(params: AgentLoopParams, ctx: AgentLoopContext): Promise<AgentLoopResult> {
  const trace = ctx.trace ?? nullTrace;
  const registry = ctx.registry;
  const provider = registry.llm(params.llmConnectorId).provider();
  const { defs, map } = collectTools(registry, params.tools);
  const maxIterations = params.maxIterations ?? 5;

  const messages: ChatMessage[] = [...(params.history ?? []), { role: 'user', content: params.prompt }];
  const toolInvocations: ToolInvocationLog[] = [];
  let usageIn = 0;
  let usageOut = 0;
  let iterations = 0;
  let finishReason = 'stop';
  let finalText = '';
  let model = params.model ?? '';

  trace.emit({
    protocol: 'engine', direction: 'out', method: 'agent-loop/start',
    summary: `エージェントループ開始 (tools=${defs.length}, maxIterations=${maxIterations})`,
    payload: { llmConnectorId: params.llmConnectorId, tools: defs.map((d) => d.name), prompt: params.prompt },
  });

  for (let i = 0; i < maxIterations; i += 1) {
    iterations = i + 1;
    let res: ChatResponse;
    try {
      res = await provider.chat({
        messages,
        system: params.system,
        tools: defs.length ? defs : undefined,
        model: params.model,
        temperature: params.temperature,
        maxTokens: params.maxTokens,
        responseFormat: params.responseFormat,
        toolChoice: params.toolChoice ?? (defs.length ? 'auto' : 'none'),
      }, trace);
    } catch (e) {
      trace.emit({ protocol: 'engine', direction: 'in', method: 'agent-loop/error', summary: `LLM 呼び出し失敗: ${String(e)}`, payload: { error: String(e) } });
      throw e;
    }

    usageIn += res.usage.inputTokens;
    usageOut += res.usage.outputTokens;
    model = res.model;
    finishReason = res.finishReason;
    finalText = res.text || finalText;

    if (!res.toolCalls.length) {
      messages.push({ role: 'assistant', content: res.text });
      break;
    }

    messages.push({ role: 'assistant', content: res.text, toolCalls: res.toolCalls });

    for (const call of res.toolCalls) {
      const cap = map.get(call.name);
      const t0 = Date.now();
      if (!cap) {
        const msg = `未知のツール '${call.name}' が要求されました`;
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: msg });
        toolInvocations.push({
          iteration: iterations, toolName: call.name, connectorId: '', connectorKind: '',
          capability: '', input: call.arguments, output: null, text: msg, ok: false, error: msg, durationMs: 0,
        });
        continue;
      }

      const step = ctx.recorder?.step({
        stepId: `${ctx.parentStepId ?? 'agent'}#${iterations}:${cap.name}`,
        stepType: `tool:${cap.connectorKind}`,
        connectorId: cap.connectorId,
        input: call.arguments,
      });
      const toolTrace = step?.trace ?? trace;

      let args: unknown = call.arguments;
      if (cap.inputSchema) {
        const v = validate(cap.inputSchema, call.arguments);
        if (!v.valid) {
          const msg = `入力検証エラー: ${formatIssues(v.issues)}`;
          log.warn('ツール入力がスキーマに適合しません', { tool: call.name, issues: v.issues });
          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: msg });
          toolInvocations.push({
            iteration: iterations, toolName: call.name, connectorId: cap.connectorId, connectorKind: cap.connectorKind,
            capability: cap.name, input: call.arguments, output: null, text: msg, ok: false, error: msg, durationMs: Date.now() - t0,
          });
          step?.fail(new Error(msg));
          continue;
        }
        args = v.value;
      }

      try {
        const result = await registry.invoke(cap.connectorId, cap.name, args, { trace: toolTrace, timeoutMs: params.toolTimeoutMs });
        const durationMs = Date.now() - t0;
        const content = result.text || JSON.stringify(result.data ?? null);
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: truncate(content, 8000) });
        toolInvocations.push({
          iteration: iterations, toolName: call.name, connectorId: cap.connectorId, connectorKind: cap.connectorKind,
          capability: cap.name, input: args, output: result.data, text: result.text, ok: !result.isError,
          error: result.isError ? result.text : undefined, durationMs,
        });
        step?.succeed({ text: result.text, data: result.data, meta: result.meta }, result.usage);
      } catch (e) {
        const durationMs = Date.now() - t0;
        const msg = e instanceof Error ? e.message : String(e);
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: `エラー: ${msg}` });
        toolInvocations.push({
          iteration: iterations, toolName: call.name, connectorId: cap.connectorId, connectorKind: cap.connectorKind,
          capability: cap.name, input: args, output: null, text: msg, ok: false, error: msg, durationMs,
        });
        step?.fail(e);
      }
    }

    if (iterations >= maxIterations) {
      finishReason = 'max_iterations';
    }
  }

  // 反復上限に達してもモデルが本文を返していない場合、ツール無しで最終回答を 1 回だけ求める。
  // 「ツールは呼べたが結論が出ない」状態で空文字を返さないための保険。
  if (finishReason === 'max_iterations' && !finalText.trim()) {
    try {
      const closing = await provider.chat({
        messages,
        system: params.system,
        model: params.model,
        temperature: params.temperature,
        maxTokens: params.maxTokens,
        responseFormat: params.responseFormat,
        toolChoice: 'none',
      }, trace);
      usageIn += closing.usage.inputTokens;
      usageOut += closing.usage.outputTokens;
      finalText = closing.text;
      finishReason = 'max_iterations+forced_answer';
      messages.push({ role: 'assistant', content: closing.text });
    } catch (e) {
      log.warn('最終回答の強制取得に失敗しました', String(e));
    }
  }

  let data: unknown = finalText;
  if (params.responseFormat === 'json') {
    try { data = JSON.parse(extractJson(finalText)); } catch { data = finalText; }
  }

  trace.emit({
    protocol: 'engine', direction: 'in', method: 'agent-loop/end',
    summary: `エージェントループ終了 (iterations=${iterations}, toolCalls=${toolInvocations.length}, reason=${finishReason})`,
    payload: { finishReason, toolInvocations: toolInvocations.map((t) => ({ tool: t.toolName, ok: t.ok, ms: t.durationMs })) },
  });

  return {
    text: finalText,
    data,
    iterations,
    finishReason,
    toolInvocations,
    messages,
    usage: { inputTokens: usageIn, outputTokens: usageOut },
    availableTools: defs.map((d) => d.name),
    model,
  };
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}\n…(${s.length - n} 文字省略)` : s;
}
