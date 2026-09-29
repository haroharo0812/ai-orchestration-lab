import type { JsonSchema } from '../util/schema.ts';

export type ConnectorKind = 'llm' | 'mcp' | 'a2a' | 'api';

export type CapabilityKind = 'tool' | 'resource' | 'prompt' | 'skill' | 'operation' | 'model';

export interface ConnectorRecord {
  id: string;
  name: string;
  kind: ConnectorKind;
  enabled: boolean;
  description: string;
  config: Record<string, unknown>;
  lastStatus: 'unknown' | 'up' | 'down';
  lastError: string | null;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * 4 種類の連携先 (LLM / MCP / A2A / REST API) を 1 つの語彙に正規化したもの。
 * オーケストレータと LLM のツール呼び出しはこの型だけを見る。
 */
export interface UnifiedCapability {
  id: string;
  connectorId: string;
  connectorName: string;
  connectorKind: ConnectorKind;
  kind: CapabilityKind;
  name: string;
  title: string;
  description: string;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  meta?: Record<string, unknown>;
}

export interface FrameInput {
  connectorId?: string;
  protocol: 'mcp' | 'a2a' | 'http' | 'llm' | 'engine';
  transport?: string;
  direction: 'out' | 'in';
  method?: string;
  summary?: string;
  payload: unknown;
  durationMs?: number;
}

/** 実行文脈。プロトコルの生フレームをこの経路で記録する。 */
export interface Trace {
  runId?: string;
  runStepId?: string;
  emit(frame: FrameInput): void;
}

export const nullTrace: Trace = { emit: () => {} };

export interface InvokeOptions {
  trace?: Trace;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** ストリーミング対応の連携先で逐次イベントを受け取る */
  onEvent?: (event: { type: string; data: unknown }) => void;
}

export interface InvokeResult {
  /** 正規化した本文 (文字列化しやすい形) */
  text: string;
  /** 構造化された出力。step の output.data に入る */
  data: unknown;
  /** 連携先が返した生レスポンス */
  raw: unknown;
  isError?: boolean;
  usage?: { inputTokens?: number; outputTokens?: number };
  meta?: Record<string, unknown>;
}

export interface HealthResult {
  ok: boolean;
  detail: string;
  latencyMs: number;
  info?: Record<string, unknown>;
}

export interface Connector {
  readonly record: ConnectorRecord;
  /** 接続を確立する (stdio 起動 / initialize ハンドシェイク等)。冪等。 */
  connect(trace?: Trace): Promise<void>;
  close(): Promise<void>;
  healthCheck(trace?: Trace): Promise<HealthResult>;
  /** 能力一覧を取得する (MCP: tools/list, A2A: agent card の skills, API: 定義済み operation) */
  discover(trace?: Trace): Promise<UnifiedCapability[]>;
  /** 能力を 1 件実行する */
  invoke(capabilityName: string, input: unknown, opts?: InvokeOptions): Promise<InvokeResult>;
}
