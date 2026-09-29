/**
 * JSON-RPC 2.0 の共通型とユーティリティ。
 * MCP (stdio / Streamable HTTP) と A2A (HTTP + SSE) の双方で使う。
 */

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorBody {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcErrorBody;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/** JSON-RPC 標準エラーコード + MCP / A2A の拡張コード */
export const RpcCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  // A2A 拡張
  TaskNotFound: -32001,
  TaskNotCancelable: -32002,
  PushNotificationNotSupported: -32003,
  UnsupportedOperation: -32004,
  ContentTypeNotSupported: -32005,
  InvalidAgentResponse: -32006,
} as const;

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
  toBody(): JsonRpcErrorBody {
    return { code: this.code, message: this.message, data: this.data };
  }
}

export function req(id: JsonRpcId, method: string, params?: unknown): JsonRpcRequest {
  return { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
}

export function notify(method: string, params?: unknown): JsonRpcNotification {
  return { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) };
}

export function ok(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

export function fail(id: JsonRpcId, error: JsonRpcErrorBody): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error };
}

export function isResponse(m: JsonRpcMessage): m is JsonRpcResponse {
  return 'id' in m && (('result' in m) || ('error' in m));
}

export function isRequest(m: JsonRpcMessage): m is JsonRpcRequest {
  return 'method' in m && 'id' in m && (m as JsonRpcRequest).id !== undefined;
}

/**
 * 改行区切り JSON (stdio トランスポート) のバッファ分割器。
 * 部分受信されたチャンクを溜め、完成した行だけを JSON として返す。
 */
export class LineFramer {
  private buffer = '';

  push(chunk: string): JsonRpcMessage[] {
    this.buffer += chunk;
    const out: JsonRpcMessage[] = [];
    let idx = this.buffer.indexOf('\n');
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line) {
        try {
          out.push(JSON.parse(line) as JsonRpcMessage);
        } catch {
          // JSON でない行 (サーバのログ出力など) は破棄する
        }
      }
      idx = this.buffer.indexOf('\n');
    }
    return out;
  }
}

export interface SseEvent { event: string; data: string; id?: string }

/** text/event-stream のパーサ。ReadableStream を SSE イベント列に変換する。 */
export async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sep = buf.indexOf('\n\n');
      while (sep >= 0) {
        const raw = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const ev = parseSseBlock(raw);
        if (ev) yield ev;
        sep = buf.indexOf('\n\n');
      }
    }
    if (buf.trim()) {
      const ev = parseSseBlock(buf);
      if (ev) yield ev;
    }
  } finally {
    reader.releaseLock();
  }
}

function parseSseBlock(raw: string): SseEvent | null {
  let event = 'message';
  let id: string | undefined;
  const data: string[] = [];
  for (const line of raw.split('\n')) {
    const l = line.replace(/\r$/, '');
    if (!l || l.startsWith(':')) continue;
    const colon = l.indexOf(':');
    const field = colon < 0 ? l : l.slice(0, colon);
    const val = colon < 0 ? '' : l.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = val;
    else if (field === 'data') data.push(val);
    else if (field === 'id') id = val;
  }
  if (data.length === 0) return null;
  return { event, data: data.join('\n'), id };
}

/** SSE の 1 フレームを文字列化する。 */
export function sseFrame(data: unknown, event?: string, id?: string): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  let out = '';
  if (event) out += `event: ${event}\n`;
  if (id) out += `id: ${id}\n`;
  for (const line of payload.split('\n')) out += `data: ${line}\n`;
  return `${out}\n`;
}
