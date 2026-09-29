import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { createLogger } from './logger.ts';

const log = createLogger('http');

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  method: string;
}

export type Handler = (ctx: Ctx) => Promise<unknown> | unknown;

interface Route { method: string; pattern: string; segs: string[]; handler: Handler }

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

export class HttpError extends Error {
  readonly status: number;
  readonly detail?: unknown;
  constructor(status: number, message: string, detail?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.detail = detail;
  }
}

/**
 * 依存ライブラリ無しの極小 HTTP ルータ。
 * ':param' 形式のパスパラメータ、JSON ボディ、SSE、静的配信に対応する。
 */
export class Router {
  private routes: Route[] = [];
  private staticDirs: { prefix: string; dir: string; spa: boolean }[] = [];

  add(method: string, pattern: string, handler: Handler): this {
    this.routes.push({ method: method.toUpperCase(), pattern, segs: pattern.split('/').filter(Boolean), handler });
    return this;
  }

  get(p: string, h: Handler): this { return this.add('GET', p, h); }
  post(p: string, h: Handler): this { return this.add('POST', p, h); }
  put(p: string, h: Handler): this { return this.add('PUT', p, h); }
  patch(p: string, h: Handler): this { return this.add('PATCH', p, h); }
  delete(p: string, h: Handler): this { return this.add('DELETE', p, h); }

  serveStatic(prefix: string, dir: string, spa = false): this {
    this.staticDirs.push({ prefix, dir: resolve(dir), spa });
    return this;
  }

  private match(method: string, pathname: string): { route: Route; params: Record<string, string> } | null {
    const parts = pathname.split('/').filter(Boolean);
    for (const r of this.routes) {
      if (r.method !== method && !(r.method === 'GET' && method === 'HEAD')) continue;
      if (r.segs.length !== parts.length && !r.segs.some((s) => s.startsWith('*'))) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < r.segs.length; i += 1) {
        const seg = r.segs[i];
        if (seg.startsWith('*')) { params['*'] = parts.slice(i).join('/'); break; }
        if (seg.startsWith(':')) { params[seg.slice(1)] = decodeURIComponent(parts[i] ?? ''); continue; }
        if (seg !== parts[i]) { ok = false; break; }
      }
      if (ok) return { route: r, params };
    }
    return null;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const method = (req.method ?? 'GET').toUpperCase();

    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type, authorization, mcp-session-id, mcp-protocol-version, x-api-key, last-event-id');
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('access-control-expose-headers', 'mcp-session-id');
    if (method === 'OPTIONS') { res.writeHead(204).end(); return; }

    const hit = this.match(method, url.pathname);
    if (hit) {
      let body: unknown = undefined;
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
        try { body = await readJson(req); } catch (e) {
          sendJson(res, 400, { error: 'リクエストボディの JSON を解析できません', detail: String(e) });
          return;
        }
      }
      const ctx: Ctx = { req, res, url, params: hit.params, query: url.searchParams, body, method };
      try {
        const out = await hit.route.handler(ctx);
        if (res.writableEnded || res.headersSent) return;
        if (out === undefined) { res.writeHead(204).end(); return; }
        sendJson(res, 200, out);
      } catch (e) {
        if (res.writableEnded) return;
        if (e instanceof HttpError) {
          sendJson(res, e.status, { error: e.message, detail: e.detail ?? null });
        } else {
          log.error(`${method} ${url.pathname} で例外`, e instanceof Error ? e.stack : String(e));
          sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      return;
    }

    for (const s of this.staticDirs) {
      if (!url.pathname.startsWith(s.prefix)) continue;
      const rel = normalize(url.pathname.slice(s.prefix.length)).replace(/^([/\\])+/, '');
      let file = join(s.dir, rel || 'index.html');
      if (!file.startsWith(s.dir)) { sendJson(res, 403, { error: 'アクセスできません' }); return; }
      if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
      if (!existsSync(file) && s.spa) file = join(s.dir, 'index.html');
      if (existsSync(file)) {
        res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream' });
        createReadStream(file).pipe(res);
        return;
      }
    }

    sendJson(res, 404, { error: `見つかりません: ${method} ${url.pathname}` });
  }

  listen(port: number, host = '127.0.0.1'): Promise<Server> {
    const server = createServer((req, res) => { void this.handle(req, res); });
    return new Promise((resolvePromise, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolvePromise(server));
    });
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

export function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 20 * 1024 * 1024) { reject(new Error('ボディが大きすぎます')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) { resolvePromise(undefined); return; }
      try { resolvePromise(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

/** SSE ストリームを開始する。戻り値で send / close する。 */
export function openSse(res: ServerResponse): { send: (data: unknown, event?: string, id?: string) => void; close: () => void } {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(': stream opened\n\n');
  const keepAlive = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15_000);
  return {
    send: (data, event, id) => {
      if (res.writableEnded) return;
      const payload = typeof data === 'string' ? data : JSON.stringify(data);
      let out = '';
      if (event) out += `event: ${event}\n`;
      if (id) out += `id: ${id}\n`;
      for (const line of payload.split('\n')) out += `data: ${line}\n`;
      res.write(`${out}\n`);
    },
    close: () => { clearInterval(keepAlive); if (!res.writableEnded) res.end(); },
  };
}
