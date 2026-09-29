import { uid } from '../../util/ids.ts';
import { nullTrace, type Trace } from '../types.ts';
import type { ChatRequest, ChatResponse, LlmProvider, ToolCall } from './types.ts';

export interface OpenAiCompatibleConfig {
  /** 例: https://api.openai.com/v1 / http://localhost:1234/v1 (LM Studio) / http://localhost:11434/v1 (Ollama) */
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  model?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  organization?: string;
}

interface OaiToolCall { id?: string; type?: string; function?: { name?: string; arguments?: string } }
interface OaiChoice { message?: { content?: string | null; tool_calls?: OaiToolCall[] }; finish_reason?: string }
interface OaiResponse { id?: string; model?: string; choices?: OaiChoice[]; usage?: { prompt_tokens?: number; completion_tokens?: number }; error?: { message?: string } }

/**
 * OpenAI Chat Completions 互換プロバイダ。
 * OpenAI 本体のほか、LM Studio / vLLM / Ollama の /v1 互換エンドポイントでも動作する。
 */
export class OpenAiCompatibleProvider implements LlmProvider {
  readonly kind = 'openai';

  readonly id: string;
  private readonly cfg: OpenAiCompatibleConfig;

  constructor(id: string, cfg: OpenAiCompatibleConfig = {}) {
    this.id = id;
    this.cfg = cfg;
  }

  private get baseUrl(): string { return (this.cfg.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, ''); }
  private get apiKey(): string { return this.cfg.apiKey ?? (this.cfg.apiKeyEnv ? process.env[this.cfg.apiKeyEnv] ?? '' : process.env.OPENAI_API_KEY ?? ''); }

  async chat(req: ChatRequest, trace: Trace = nullTrace): Promise<ChatResponse> {
    const model = req.model ?? this.cfg.model ?? 'gpt-4o-mini';
    const messages: Record<string, unknown>[] = [];
    if (req.system) messages.push({ role: 'system', content: req.system });
    for (const m of req.messages) {
      if (m.role === 'tool') {
        messages.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
      } else if (m.role === 'assistant' && m.toolCalls?.length) {
        messages.push({
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })),
        });
      } else {
        messages.push({ role: m.role, content: m.content });
      }
    }

    const body: Record<string, unknown> = {
      model, messages,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
      ...(req.responseFormat === 'json' ? { response_format: { type: 'json_object' } } : {}),
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema ?? { type: 'object', properties: {} } } }));
      body.tool_choice = req.toolChoice === 'required' ? 'required' : req.toolChoice === 'none' ? 'none' : 'auto';
    }

    const url = `${this.baseUrl}/chat/completions`;
    const t0 = Date.now();
    trace.emit({ connectorId: this.id, protocol: 'llm', transport: 'http', direction: 'out', method: 'chat/completions', summary: `→ ${model} (${messages.length} msgs)`, payload: { url, body } });

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        ...(this.cfg.organization ? { 'openai-organization': this.cfg.organization } : {}),
        ...(this.cfg.headers ?? {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 120_000),
    });
    const text = await res.text();
    let json: OaiResponse;
    try { json = JSON.parse(text) as OaiResponse; } catch { throw new Error(`OpenAI 互換 API が JSON を返しませんでした (HTTP ${res.status}): ${text.slice(0, 300)}`); }
    trace.emit({ connectorId: this.id, protocol: 'llm', transport: 'http', direction: 'in', method: 'chat/completions', summary: `← HTTP ${res.status}`, payload: json, durationMs: Date.now() - t0 });
    if (!res.ok) throw new Error(`OpenAI 互換 API エラー HTTP ${res.status}: ${json.error?.message ?? text.slice(0, 200)}`);

    const choice = json.choices?.[0];
    const toolCalls: ToolCall[] = (choice?.message?.tool_calls ?? []).map((c) => ({
      id: c.id ?? uid('call'),
      name: c.function?.name ?? '',
      arguments: parseArgs(c.function?.arguments),
    }));

    return {
      text: choice?.message?.content ?? '',
      toolCalls,
      finishReason: choice?.finish_reason ?? 'stop',
      usage: { inputTokens: json.usage?.prompt_tokens ?? 0, outputTokens: json.usage?.completion_tokens ?? 0 },
      model: json.model ?? model,
      raw: json,
    };
  }

  async listModels(trace: Trace = nullTrace): Promise<string[]> {
    const res = await fetch(`${this.baseUrl}/models`, {
      headers: this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {},
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return [];
    const j = (await res.json()) as { data?: { id: string }[] };
    trace.emit({ connectorId: this.id, protocol: 'llm', transport: 'http', direction: 'in', method: 'models', summary: `← models ${j.data?.length ?? 0}`, payload: j });
    return (j.data ?? []).map((d) => d.id);
  }

  async health(trace: Trace = nullTrace): Promise<{ ok: boolean; detail: string; info?: Record<string, unknown> }> {
    if (!this.apiKey && this.baseUrl.includes('api.openai.com')) {
      return { ok: false, detail: 'API キーが設定されていません (apiKeyEnv または OPENAI_API_KEY)' };
    }
    try {
      const models = await this.listModels(trace);
      return { ok: true, detail: `${this.baseUrl} 接続可 (models=${models.length})`, info: { baseUrl: this.baseUrl, models: models.slice(0, 20) } };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
  }
}

function parseArgs(s?: string): Record<string, unknown> {
  if (!s) return {};
  try { return JSON.parse(s) as Record<string, unknown>; } catch { return { _raw: s }; }
}
