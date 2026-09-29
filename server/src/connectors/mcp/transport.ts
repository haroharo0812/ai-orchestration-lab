import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { LineFramer, parseSse, type JsonRpcMessage } from '../../util/jsonrpc.ts';
import { createLogger } from '../../util/logger.ts';

const log = createLogger('mcp/transport');

export type McpTransportKind = 'stdio' | 'streamable-http';

export interface McpTransport {
  readonly kind: McpTransportKind;
  start(): Promise<void>;
  send(message: JsonRpcMessage): Promise<void>;
  close(): Promise<void>;
  onMessage(cb: (m: JsonRpcMessage) => void): void;
  onError(cb: (e: Error) => void): void;
  /** initialize 後に確定する情報 (session id 等) */
  info(): Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* stdio                                                               */
/* ------------------------------------------------------------------ */

export interface StdioOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** 継承する環境変数を絞る。既定は PATH 等の最小セット + 指定 env */
  inheritEnv?: boolean;
}

export class StdioTransport implements McpTransport {
  readonly kind: McpTransportKind = 'stdio';
  private child: ChildProcessWithoutNullStreams | null = null;
  private framer = new LineFramer();
  private msgCb: (m: JsonRpcMessage) => void = () => {};
  private errCb: (e: Error) => void = () => {};
  private stderrTail: string[] = [];

  private readonly opts: StdioOptions;

  constructor(opts: StdioOptions) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    if (this.child) return;
    const baseEnv = this.opts.inheritEnv === false
      ? { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' }
      : { ...process.env };
    const child = spawn(this.opts.command, this.opts.args ?? [], {
      cwd: this.opts.cwd,
      env: { ...baseEnv, ...(this.opts.env ?? {}) } as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.opts.command),
    }) as ChildProcessWithoutNullStreams;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      for (const m of this.framer.push(chunk)) this.msgCb(m);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      const line = chunk.trimEnd();
      this.stderrTail.push(line);
      if (this.stderrTail.length > 50) this.stderrTail.shift();
      log.debug(`[${this.opts.command}] ${line}`);
    });
    child.on('error', (e) => this.errCb(e));
    child.on('exit', (code, signal) => {
      this.child = null;
      if (code !== 0 && code !== null) {
        this.errCb(new Error(`MCP サーバプロセスが終了しました (code=${code} signal=${signal}) stderr=${this.stderrTail.slice(-5).join(' | ')}`));
      }
    });
    this.child = child;
    log.info('stdio MCP サーバを起動しました', { command: this.opts.command, args: this.opts.args });
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (!this.child) throw new Error('stdio トランスポートが起動していません');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async close(): Promise<void> {
    if (!this.child) return;
    const c = this.child;
    this.child = null;
    try { c.stdin.end(); } catch { /* noop */ }
    await new Promise<void>((res) => {
      const t = setTimeout(() => { c.kill('SIGKILL'); res(); }, 1500);
      c.once('exit', () => { clearTimeout(t); res(); });
      c.kill();
    });
  }

  onMessage(cb: (m: JsonRpcMessage) => void): void { this.msgCb = cb; }
  onError(cb: (e: Error) => void): void { this.errCb = cb; }
  info(): Record<string, unknown> {
    return { command: this.opts.command, args: this.opts.args ?? [], pid: this.child?.pid ?? null, stderrTail: this.stderrTail.slice(-5) };
  }
}

/* ------------------------------------------------------------------ */
/* Streamable HTTP                                                     */
/* ------------------------------------------------------------------ */

export interface StreamableHttpOptions {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export class StreamableHttpTransport implements McpTransport {
  readonly kind: McpTransportKind = 'streamable-http';
  private sessionId: string | null = null;
  private protocolVersion = '2025-06-18';
  private msgCb: (m: JsonRpcMessage) => void = () => {};
  private errCb: (e: Error) => void = () => {};

  private readonly opts: StreamableHttpOptions;

  constructor(opts: StreamableHttpOptions) {
    this.opts = opts;
  }

  async start(): Promise<void> { /* HTTP はリクエスト毎に接続するため事前処理不要 */ }

  async send(message: JsonRpcMessage): Promise<void> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': this.protocolVersion,
      ...(this.opts.headers ?? {}),
    };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;

    let res: Response;
    try {
      res = await fetch(this.opts.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 60_000),
      });
    } catch (e) {
      this.errCb(e instanceof Error ? e : new Error(String(e)));
      return;
    }

    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;

    if (res.status === 202) return; // notification の ACK
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      this.errCb(new Error(`MCP HTTP ${res.status}: ${body.slice(0, 400)}`));
      return;
    }

    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('text/event-stream') && res.body) {
      for await (const ev of parseSse(res.body)) {
        try { this.msgCb(JSON.parse(ev.data) as JsonRpcMessage); } catch { /* skip */ }
      }
      return;
    }
    const text = await res.text();
    if (!text.trim()) return;
    try {
      const parsed = JSON.parse(text) as JsonRpcMessage | JsonRpcMessage[];
      for (const m of Array.isArray(parsed) ? parsed : [parsed]) this.msgCb(m);
    } catch (e) {
      this.errCb(new Error(`MCP HTTP レスポンスが JSON ではありません: ${text.slice(0, 200)}`));
    }
  }

  async close(): Promise<void> {
    if (!this.sessionId) return;
    try {
      await fetch(this.opts.url, {
        method: 'DELETE',
        headers: { 'mcp-session-id': this.sessionId, ...(this.opts.headers ?? {}) },
        signal: AbortSignal.timeout(5000),
      });
    } catch { /* サーバが DELETE 未対応でも無視 */ }
    this.sessionId = null;
  }

  setProtocolVersion(v: string): void { this.protocolVersion = v; }
  onMessage(cb: (m: JsonRpcMessage) => void): void { this.msgCb = cb; }
  onError(cb: (e: Error) => void): void { this.errCb = cb; }
  info(): Record<string, unknown> { return { url: this.opts.url, sessionId: this.sessionId, protocolVersion: this.protocolVersion }; }
}

export function createMcpTransport(config: Record<string, unknown>): McpTransport {
  const transport = String(config.transport ?? (config.url ? 'streamable-http' : 'stdio'));
  if (transport === 'stdio') {
    if (!config.command) throw new Error('MCP stdio 連携には command が必要です');
    return new StdioTransport({
      command: String(config.command),
      args: (config.args as string[]) ?? [],
      env: (config.env as Record<string, string>) ?? {},
      cwd: config.cwd ? String(config.cwd) : undefined,
      inheritEnv: config.inheritEnv !== false,
    });
  }
  if (transport === 'streamable-http' || transport === 'http') {
    if (!config.url) throw new Error('MCP HTTP 連携には url が必要です');
    return new StreamableHttpTransport({
      url: String(config.url),
      headers: (config.headers as Record<string, string>) ?? {},
      timeoutMs: config.timeoutMs ? Number(config.timeoutMs) : undefined,
    });
  }
  throw new Error(`未対応の MCP トランスポート: ${transport}`);
}
