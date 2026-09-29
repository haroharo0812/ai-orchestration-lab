import { uid } from '../../util/ids.ts';
import { nullTrace, type Trace } from '../types.ts';
import type { ChatRequest, ChatResponse, LlmProvider, ToolCall } from './types.ts';

export interface OllamaConfig {
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  options?: Record<string, unknown>;
}

interface OllamaResponse {
  model?: string;
  message?: { content?: string; tool_calls?: { function?: { name?: string; arguments?: Record<string, unknown> | string } }[] };
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

/**
 * Ollama ネイティブ API (/api/chat) プロバイダ。完全ローカル実行の検証に使う。
 * ツール呼び出しは Ollama 0.3 以降の tools パラメータに対応。
 */
export class OllamaProvider implements LlmProvider {
  readonly kind = 'ollama';

  readonly id: string;
  private readonly cfg: OllamaConfig;

  constructor(id: string, cfg: OllamaConfig = {}) {
    this.id = id;
    this.cfg = cfg;
  }

  private get baseUrl(): string { return (this.cfg.baseUrl ?? 'http://localhost:11434').replace(/\/+$/, ''); }

  async chat(req: ChatRequest, trace: Trace = nullTrace): Promise<ChatResponse> {
    const model = req.model ?? this.cfg.model ?? 'llama3.1';
    const messages: Record<string, unknown>[] = [];
    if (req.system) messages.push({ role: 'system', content: req.system });
    for (const m of req.messages) {
      if (m.role === 'tool') { messages.push({ role: 'tool', content: m.content }); continue; }
      if (m.role === 'assistant' && m.toolCalls?.length) {
        messages.push({ role: 'assistant', content: m.content ?? '', tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.arguments } })) });
        continue;
      }
      messages.push({ role: m.role, content: m.content });
    }

    const body: Record<string, unknown> = {
      model, messages, stream: false,
      ...(req.responseFormat === 'json' ? { format: 'json' } : {}),
      options: { ...(this.cfg.options ?? {}), ...(req.temperature !== undefined ? { temperature: req.temperature } : {}) },
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema ?? { type: 'object', properties: {} } } }));
    }

    const url = `${this.baseUrl}/api/chat`;
    const t0 = Date.now();
    trace.emit({ connectorId: this.id, protocol: 'llm', transport: 'http', direction: 'out', method: 'api/chat', summary: `→ ollama ${model}`, payload: { url, body } });

    const res = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 180_000),
    });
    const text = await res.text();
    let json: OllamaResponse;
    try { json = JSON.parse(text) as OllamaResponse; } catch { throw new Error(`Ollama が JSON を返しませんでした (HTTP ${res.status}): ${text.slice(0, 300)}`); }
    trace.emit({ connectorId: this.id, protocol: 'llm', transport: 'http', direction: 'in', method: 'api/chat', summary: `← HTTP ${res.status}`, payload: json, durationMs: Date.now() - t0 });
    if (!res.ok || json.error) throw new Error(`Ollama エラー HTTP ${res.status}: ${json.error ?? text.slice(0, 200)}`);

    const toolCalls: ToolCall[] = (json.message?.tool_calls ?? []).map((c) => ({
      id: uid('call'),
      name: c.function?.name ?? '',
      arguments: typeof c.function?.arguments === 'string' ? safeJson(c.function.arguments) : (c.function?.arguments ?? {}),
    }));

    return {
      text: json.message?.content ?? '',
      toolCalls,
      finishReason: toolCalls.length ? 'tool_calls' : (json.done_reason ?? 'stop'),
      usage: { inputTokens: json.prompt_eval_count ?? 0, outputTokens: json.eval_count ?? 0 },
      model: json.model ?? model,
      raw: json,
    };
  }

  async listModels(): Promise<string[]> {
    const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return [];
    const j = (await res.json()) as { models?: { name: string }[] };
    return (j.models ?? []).map((m) => m.name);
  }

  async health(): Promise<{ ok: boolean; detail: string; info?: Record<string, unknown> }> {
    try {
      const models = await this.listModels();
      return { ok: true, detail: `${this.baseUrl} 応答あり (models=${models.length})`, info: { baseUrl: this.baseUrl, models } };
    } catch (e) {
      return { ok: false, detail: `Ollama に接続できません (${this.baseUrl}): ${e instanceof Error ? e.message : String(e)}` };
    }
  }
}

function safeJson(s: string): Record<string, unknown> {
  try { return JSON.parse(s) as Record<string, unknown>; } catch { return { _raw: s }; }
}
