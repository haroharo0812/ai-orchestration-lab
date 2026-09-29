import {
  RpcError, isResponse, notify, req,
  type JsonRpcMessage, type JsonRpcRequest, type JsonRpcResponse,
} from '../../util/jsonrpc.ts';
import { nextRpcId } from '../../util/ids.ts';
import { createMcpTransport, StreamableHttpTransport, type McpTransport } from './transport.ts';
import { createLogger } from '../../util/logger.ts';
import type { Trace } from '../types.ts';
import { nullTrace } from '../types.ts';

const log = createLogger('mcp/client');

export const MCP_PROTOCOL_VERSION = '2025-06-18';

export interface McpToolDef {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpResourceDef {
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptDef {
  name: string;
  title?: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
}

export interface McpContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface McpToolResult {
  content: McpContentBlock[];
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpServerInfo {
  protocolVersion: string;
  serverInfo: { name: string; version: string; title?: string };
  capabilities: Record<string, unknown>;
  instructions?: string;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
  startedAt: number;
}

/**
 * MCP クライアント (仕様 2025-06-18)。
 * initialize / tools / resources / prompts / ping を実装し、
 * 送受信した JSON-RPC フレームをすべて Trace に記録する。
 */
export class McpClient {
  private transport: McpTransport;
  private pending = new Map<string | number, Pending>();
  private initialized = false;
  private serverInfo: McpServerInfo | null = null;
  private lastError: Error | null = null;
  private readonly defaultTimeout: number;

  private readonly connectorId: string;

  constructor(config: Record<string, unknown>, connectorId = 'mcp') {
    this.connectorId = connectorId;
    this.transport = createMcpTransport(config);
    this.defaultTimeout = Number(config.timeoutMs ?? 60_000);
  }

  get transportKind(): string { return this.transport.kind; }
  get info(): McpServerInfo | null { return this.serverInfo; }
  get isInitialized(): boolean { return this.initialized; }
  transportInfo(): Record<string, unknown> { return this.transport.info(); }

  async connect(trace: Trace = nullTrace): Promise<McpServerInfo> {
    if (this.initialized && this.serverInfo) return this.serverInfo;
    this.transport.onMessage((m) => this.handleMessage(m));
    this.transport.onError((e) => {
      this.lastError = e;
      log.warn('MCP トランスポートエラー', e.message);
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(e);
        this.pending.delete(id);
      }
    });
    await this.transport.start();

    const result = await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { roots: { listChanged: false }, sampling: {}, elicitation: {} },
      clientInfo: { name: 'ai-orchestration-lab', title: 'AI Orchestration Lab', version: '1.0.0' },
    }, trace) as McpServerInfo;

    this.serverInfo = result;
    if (this.transport instanceof StreamableHttpTransport && result?.protocolVersion) {
      this.transport.setProtocolVersion(result.protocolVersion);
    }
    await this.sendNotification('notifications/initialized', undefined, trace);
    this.initialized = true;
    log.info('MCP initialize 完了', { server: result?.serverInfo, transport: this.transport.kind });
    return result;
  }

  async close(): Promise<void> {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('クライアントを終了しました'));
      this.pending.delete(id);
    }
    await this.transport.close();
    this.initialized = false;
  }

  private handleMessage(m: JsonRpcMessage): void {
    if (isResponse(m)) {
      const res = m as JsonRpcResponse;
      const id = res.id as string | number;
      const p = this.pending.get(id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(id);
      if (res.error) p.reject(new RpcError(res.error.code, res.error.message, res.error.data));
      else p.resolve(res.result);
      return;
    }
    // サーバ→クライアント方向のリクエスト / 通知 (roots/list, sampling 等) は
    // 本システムでは未対応。MethodNotFound を返す。
    const rq = m as JsonRpcRequest;
    if (rq.method && rq.id !== undefined && rq.id !== null) {
      void this.transport.send({ jsonrpc: '2.0', id: rq.id, error: { code: -32601, message: `未対応のメソッド: ${rq.method}` } });
    }
  }

  async request(method: string, params: unknown, trace: Trace = nullTrace, timeoutMs?: number): Promise<unknown> {
    const id = nextRpcId();
    const message = req(id, method, params);
    const startedAt = Date.now();
    trace.emit({
      connectorId: this.connectorId, protocol: 'mcp', transport: this.transport.kind,
      direction: 'out', method, summary: `→ ${method}`, payload: message,
    });

    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${method} がタイムアウトしました (${timeoutMs ?? this.defaultTimeout}ms)`));
      }, timeoutMs ?? this.defaultTimeout);
      this.pending.set(id, { resolve, reject, timer, method, startedAt });
    });

    await this.transport.send(message);
    try {
      const result = await promise;
      trace.emit({
        connectorId: this.connectorId, protocol: 'mcp', transport: this.transport.kind,
        direction: 'in', method, summary: `← ${method} ok`, payload: { jsonrpc: '2.0', id, result },
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      trace.emit({
        connectorId: this.connectorId, protocol: 'mcp', transport: this.transport.kind,
        direction: 'in', method, summary: `← ${method} error`,
        payload: { error: err instanceof RpcError ? { code: err.code, message: err.message, data: err.data } : { message: err.message } },
        durationMs: Date.now() - startedAt,
      });
      throw err;
    }
  }

  async sendNotification(method: string, params: unknown, trace: Trace = nullTrace): Promise<void> {
    const message = notify(method, params);
    trace.emit({
      connectorId: this.connectorId, protocol: 'mcp', transport: this.transport.kind,
      direction: 'out', method, summary: `→ ${method} (notification)`, payload: message,
    });
    await this.transport.send(message);
  }

  /* ---------------- 高レベル API ---------------- */

  async ping(trace?: Trace): Promise<void> {
    await this.request('ping', {}, trace, 10_000);
  }

  async listTools(trace?: Trace): Promise<McpToolDef[]> {
    const caps = this.serverInfo?.capabilities ?? {};
    if (!('tools' in caps)) return [];
    const out: McpToolDef[] = [];
    let cursor: string | undefined;
    do {
      const r = (await this.request('tools/list', cursor ? { cursor } : {}, trace)) as { tools?: McpToolDef[]; nextCursor?: string };
      out.push(...(r.tools ?? []));
      cursor = r.nextCursor;
    } while (cursor);
    return out;
  }

  async callTool(name: string, args: unknown, trace?: Trace, timeoutMs?: number): Promise<McpToolResult> {
    const r = (await this.request('tools/call', { name, arguments: args ?? {} }, trace, timeoutMs)) as McpToolResult;
    return { content: r?.content ?? [], structuredContent: r?.structuredContent, isError: r?.isError ?? false };
  }

  async listResources(trace?: Trace): Promise<McpResourceDef[]> {
    const caps = this.serverInfo?.capabilities ?? {};
    if (!('resources' in caps)) return [];
    const r = (await this.request('resources/list', {}, trace)) as { resources?: McpResourceDef[] };
    return r.resources ?? [];
  }

  async readResource(uri: string, trace?: Trace): Promise<{ contents: Record<string, unknown>[] }> {
    return (await this.request('resources/read', { uri }, trace)) as { contents: Record<string, unknown>[] };
  }

  async listPrompts(trace?: Trace): Promise<McpPromptDef[]> {
    const caps = this.serverInfo?.capabilities ?? {};
    if (!('prompts' in caps)) return [];
    const r = (await this.request('prompts/list', {}, trace)) as { prompts?: McpPromptDef[] };
    return r.prompts ?? [];
  }

  async getPrompt(name: string, args: Record<string, unknown>, trace?: Trace): Promise<unknown> {
    return this.request('prompts/get', { name, arguments: args }, trace);
  }

  lastTransportError(): Error | null { return this.lastError; }
}

/** MCP のツール結果をプレーンテキストに畳み込む。 */
export function flattenMcpContent(content: McpContentBlock[]): string {
  return content
    .map((c) => {
      if (c.type === 'text') return c.text ?? '';
      if (c.type === 'resource' && c.resource) {
        const r = c.resource as { text?: string; uri?: string };
        return r.text ?? `[resource ${r.uri ?? ''}]`;
      }
      if (c.type === 'image') return `[image ${c.mimeType ?? ''}]`;
      if (c.type === 'audio') return `[audio ${c.mimeType ?? ''}]`;
      return `[${c.type}]`;
    })
    .filter(Boolean)
    .join('\n');
}
