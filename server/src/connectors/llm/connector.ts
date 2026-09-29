import { MockProvider, type MockConfig } from './mock.ts';
import { OpenAiCompatibleProvider, type OpenAiCompatibleConfig } from './openai.ts';
import { AnthropicProvider, type AnthropicConfig } from './anthropic.ts';
import { OllamaProvider, type OllamaConfig } from './ollama.ts';
import type { ChatMessage, ChatRequest, LlmProvider } from './types.ts';
import { nullTrace, type Connector, type ConnectorRecord, type HealthResult, type InvokeOptions, type InvokeResult, type Trace, type UnifiedCapability } from '../types.ts';

export function createProvider(record: ConnectorRecord): LlmProvider {
  const cfg = record.config;
  const provider = String(cfg.provider ?? 'mock').toLowerCase();
  switch (provider) {
    case 'mock': return new MockProvider(record.id, cfg as MockConfig);
    case 'openai':
    case 'openai-compatible':
    case 'lmstudio':
    case 'vllm':
      return new OpenAiCompatibleProvider(record.id, cfg as OpenAiCompatibleConfig);
    case 'anthropic': return new AnthropicProvider(record.id, cfg as AnthropicConfig);
    case 'ollama': return new OllamaProvider(record.id, cfg as OllamaConfig);
    default: throw new Error(`未対応の LLM プロバイダ: ${provider}`);
  }
}

/**
 * LLM 連携コネクタ。
 * 能力は "chat" 1 本 (+ 利用可能モデル一覧) に正規化する。
 * ツール併用のエージェントループは core/agentloop.ts が provider() を直接使う。
 */
export class LlmConnector implements Connector {
  private readonly llm: LlmProvider;

  readonly record: ConnectorRecord;

  constructor(record: ConnectorRecord) {
    this.record = record;
    this.llm = createProvider(record);
  }

  provider(): LlmProvider { return this.llm; }

  async connect(): Promise<void> { /* 事前接続不要 */ }
  async close(): Promise<void> { /* noop */ }

  async healthCheck(trace: Trace = nullTrace): Promise<HealthResult> {
    const t0 = Date.now();
    if (!this.llm.health) return { ok: true, detail: 'ヘルスチェック未実装のプロバイダ', latencyMs: 0 };
    const r = await this.llm.health(trace);
    return { ok: r.ok, detail: r.detail, latencyMs: Date.now() - t0, info: { provider: this.llm.kind, ...(r.info ?? {}) } };
  }

  async discover(trace: Trace = nullTrace): Promise<UnifiedCapability[]> {
    const base = { connectorId: this.record.id, connectorName: this.record.name, connectorKind: 'llm' as const };
    const caps: UnifiedCapability[] = [{
      ...base,
      id: `${this.record.id}:model:chat`,
      kind: 'model',
      name: 'chat',
      title: `${this.record.name} へのチャット`,
      description: `${this.llm.kind} プロバイダ経由でテキスト生成を行う (ツール併用可)`,
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'ユーザ発話 (messages を指定しない場合に使用)' },
          system: { type: 'string', description: 'システムプロンプト' },
          messages: { type: 'array', description: '会話履歴', items: { type: 'object' } },
          model: { type: 'string' },
          temperature: { type: 'number' },
          maxTokens: { type: 'integer' },
          responseFormat: { type: 'string', enum: ['text', 'json'] },
        },
      },
      meta: { provider: this.llm.kind, defaultModel: this.record.config.model ?? null },
    }];

    if (this.llm.listModels) {
      try {
        const models = await this.llm.listModels(trace);
        for (const m of models.slice(0, 50)) {
          caps.push({
            ...base,
            id: `${this.record.id}:model:${m}`,
            kind: 'model',
            name: `model:${m}`,
            title: m,
            description: `${this.llm.kind} が提供するモデル ${m}`,
            meta: { provider: this.llm.kind, model: m },
          });
        }
      } catch { /* モデル一覧の取得失敗は致命的ではない */ }
    }
    return caps;
  }

  async invoke(capabilityName: string, input: unknown, opts: InvokeOptions = {}): Promise<InvokeResult> {
    const trace = opts.trace ?? nullTrace;
    const inp = (input && typeof input === 'object' ? input : { prompt: String(input ?? '') }) as Record<string, unknown>;
    const model = capabilityName.startsWith('model:') ? capabilityName.slice('model:'.length) : (inp.model as string | undefined);

    const messages: ChatMessage[] = Array.isArray(inp.messages) && inp.messages.length
      ? (inp.messages as ChatMessage[])
      : [{ role: 'user', content: String(inp.prompt ?? inp.text ?? '') }];

    const req: ChatRequest = {
      messages,
      system: inp.system ? String(inp.system) : undefined,
      model: model ?? (this.record.config.model as string | undefined),
      temperature: inp.temperature !== undefined ? Number(inp.temperature) : undefined,
      maxTokens: inp.maxTokens !== undefined ? Number(inp.maxTokens) : undefined,
      responseFormat: (inp.responseFormat as 'text' | 'json' | undefined) ?? 'text',
    };

    const res = await this.llm.chat(req, trace);
    let data: unknown = res.text;
    if (req.responseFormat === 'json') {
      try { data = JSON.parse(extractJson(res.text)); } catch { data = res.text; }
    }
    return {
      text: res.text,
      data,
      raw: res.raw,
      usage: { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens },
      meta: {
        model: res.model, finishReason: res.finishReason, provider: this.llm.kind,
        // ツールを渡していない chat でツール呼び出しが返った場合の診断用
        ...(res.toolCalls.length ? { toolCallsIgnored: res.toolCalls.map((c) => c.name) } : {}),
      },
    };
  }
}

/** ```json フェンスや前後の説明文を落として JSON 本体を取り出す */
export function extractJson(text: string): string {
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fence ? fence[1] : text;
  const start = body.search(/[[{]/);
  if (start < 0) return body.trim();
  const openCh = body[start];
  const closeCh = openCh === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < body.length; i += 1) {
    const c = body[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === openCh) depth += 1;
    else if (c === closeCh) {
      depth -= 1;
      if (depth === 0) return body.slice(start, i + 1);
    }
  }
  return body.slice(start).trim();
}
