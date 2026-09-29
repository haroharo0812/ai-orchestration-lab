import { uid } from '../../util/ids.ts';
import { nullTrace, type Trace } from '../types.ts';
import type { ChatRequest, ChatResponse, LlmProvider, ToolCall } from './types.ts';

export interface AnthropicConfig {
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  model?: string;
  maxTokens?: number;
  timeoutMs?: number;
  version?: string;
  headers?: Record<string, string>;
}

interface AnthropicBlock { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }
interface AnthropicResponse {
  id?: string; model?: string; content?: AnthropicBlock[]; stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { type?: string; message?: string };
}

/**
 * Anthropic Messages API プロバイダ。
 * content block (text / tool_use / tool_result) を共通型へ相互変換する。
 */
export class AnthropicProvider implements LlmProvider {
  readonly kind = 'anthropic';

  readonly id: string;
  private readonly cfg: AnthropicConfig;

  constructor(id: string, cfg: AnthropicConfig = {}) {
    this.id = id;
    this.cfg = cfg;
  }

  private get baseUrl(): string { return (this.cfg.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, ''); }
  private get apiKey(): string { return this.cfg.apiKey ?? (this.cfg.apiKeyEnv ? process.env[this.cfg.apiKeyEnv] ?? '' : process.env.ANTHROPIC_API_KEY ?? ''); }

  async chat(req: ChatRequest, trace: Trace = nullTrace): Promise<ChatResponse> {
    const model = req.model ?? this.cfg.model ?? 'claude-sonnet-5';
    const messages: Record<string, unknown>[] = [];

    for (const m of req.messages) {
      if (m.role === 'system') continue;
      if (m.role === 'tool') {
        messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }] });
        continue;
      }
      if (m.role === 'assistant' && m.toolCalls?.length) {
        const blocks: Record<string, unknown>[] = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const c of m.toolCalls) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments });
        messages.push({ role: 'assistant', content: blocks });
        continue;
      }
      messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content });
    }

    const systemParts = [req.system, ...req.messages.filter((m) => m.role === 'system').map((m) => m.content)].filter(Boolean);
    const body: Record<string, unknown> = {
      model,
      max_tokens: req.maxTokens ?? this.cfg.maxTokens ?? 2048,
      messages,
      ...(systemParts.length ? { system: systemParts.join('\n\n') } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema ?? { type: 'object', properties: {} } }));
      if (req.toolChoice === 'required') body.tool_choice = { type: 'any' };
      else if (req.toolChoice === 'none') body.tool_choice = { type: 'none' };
    }

    const url = `${this.baseUrl}/v1/messages`;
    const t0 = Date.now();
    trace.emit({ connectorId: this.id, protocol: 'llm', transport: 'http', direction: 'out', method: 'messages', summary: `→ ${model} (${messages.length} msgs)`, payload: { url, body } });

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': this.cfg.version ?? '2023-06-01',
        ...(this.cfg.headers ?? {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 120_000),
    });
    const text = await res.text();
    let json: AnthropicResponse;
    try { json = JSON.parse(text) as AnthropicResponse; } catch { throw new Error(`Anthropic API が JSON を返しませんでした (HTTP ${res.status}): ${text.slice(0, 300)}`); }
    trace.emit({ connectorId: this.id, protocol: 'llm', transport: 'http', direction: 'in', method: 'messages', summary: `← HTTP ${res.status} (${json.stop_reason ?? '-'})`, payload: json, durationMs: Date.now() - t0 });
    if (!res.ok) throw new Error(`Anthropic API エラー HTTP ${res.status}: ${json.error?.message ?? text.slice(0, 200)}`);

    const blocks = json.content ?? [];
    const outText = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
    const toolCalls: ToolCall[] = blocks
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({ id: b.id ?? uid('call'), name: b.name ?? '', arguments: b.input ?? {} }));

    return {
      text: outText,
      toolCalls,
      finishReason: json.stop_reason === 'tool_use' ? 'tool_calls' : (json.stop_reason ?? 'stop'),
      usage: { inputTokens: json.usage?.input_tokens ?? 0, outputTokens: json.usage?.output_tokens ?? 0 },
      model: json.model ?? model,
      raw: json,
    };
  }

  async health(trace: Trace = nullTrace): Promise<{ ok: boolean; detail: string; info?: Record<string, unknown> }> {
    if (!this.apiKey) return { ok: false, detail: 'API キーが設定されていません (apiKeyEnv または ANTHROPIC_API_KEY)' };
    try {
      const r = await this.chat({ messages: [{ role: 'user', content: 'ping' }], maxTokens: 8 }, trace);
      return { ok: true, detail: `${r.model} 応答あり`, info: { model: r.model } };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
  }
}
