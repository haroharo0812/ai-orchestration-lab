import type { JsonSchema } from '../../util/schema.ts';
import type { Trace } from '../types.ts';

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** assistant がツール呼び出しを要求した場合 */
  toolCalls?: ToolCall[];
  /** role === 'tool' の応答が対応する呼び出し ID */
  toolCallId?: string;
  name?: string;
}

export interface LlmToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ChatRequest {
  messages: ChatMessage[];
  system?: string;
  tools?: LlmToolDef[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  /** 'json' の場合 JSON オブジェクトのみを返すよう指示する */
  responseFormat?: 'text' | 'json';
  toolChoice?: 'auto' | 'none' | 'required';
}

export interface ChatUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ChatResponse {
  text: string;
  toolCalls: ToolCall[];
  finishReason: 'stop' | 'tool_calls' | 'length' | 'error' | string;
  usage: ChatUsage;
  model: string;
  raw: unknown;
}

export interface LlmProvider {
  readonly id: string;
  readonly kind: string;
  chat(req: ChatRequest, trace?: Trace): Promise<ChatResponse>;
  listModels?(trace?: Trace): Promise<string[]>;
  health?(trace?: Trace): Promise<{ ok: boolean; detail: string; info?: Record<string, unknown> }>;
}

/** トークン数の概算 (英数 4 文字 / 日本語 1.6 文字 ≒ 1 token) */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[　-鿿＀-￯]/g) ?? []).length;
  const rest = text.length - cjk;
  return Math.ceil(cjk / 1.6 + rest / 4);
}

export function lastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') return messages[i].content;
  }
  return '';
}
