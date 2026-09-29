import { ConnectorError } from '../../util/errors.ts';
import { createLogger } from '../../util/logger.ts';
import { render } from '../../util/template.ts';
import { validate, formatIssues, type JsonSchema } from '../../util/schema.ts';
import { nullTrace, type Connector, type ConnectorRecord, type HealthResult, type InvokeOptions, type InvokeResult, type Trace, type UnifiedCapability } from '../types.ts';

const log = createLogger('api/connector');

export interface ApiOperation {
  name: string;
  title?: string;
  description?: string;
  method: string;
  path: string;
  /** クエリ文字列。値にテンプレート ${{ input.x }} が使える */
  query?: Record<string, unknown>;
  headers?: Record<string, string>;
  /** リクエストボディ。テンプレート可。省略時は input をそのまま送る */
  body?: unknown;
  inputSchema?: JsonSchema;
  /** レスポンスから抜き出すパス (例: "items") */
  resultPath?: string;
  expectStatus?: number[];
}

export interface ApiAuth {
  type: 'none' | 'bearer' | 'apiKey' | 'basic' | 'query';
  token?: string;
  header?: string;
  username?: string;
  password?: string;
  queryName?: string;
  /** 環境変数名から読む (キーを設定ファイルに書かないため) */
  tokenEnv?: string;
}

/**
 * 汎用 REST API 連携コネクタ。
 * - 明示的な operations 定義
 * - OpenAPI 3.x からの自動取り込み (openapiUrl)
 * - 任意リクエストを投げる request 能力
 */
export class ApiConnector implements Connector {
  private operations: ApiOperation[] = [];
  private loaded = false;

  readonly record: ConnectorRecord;

  constructor(record: ConnectorRecord) {
    this.record = record;
    this.operations = ((record.config.operations as ApiOperation[]) ?? []).map((o) => ({ ...o }));
  }

  private get baseUrl(): string {
    return String(this.record.config.baseUrl ?? '').replace(/\/+$/, '');
  }

  private get auth(): ApiAuth {
    return (this.record.config.auth as ApiAuth) ?? { type: 'none' };
  }

  private authApply(headers: Record<string, string>, url: URL): void {
    const a = this.auth;
    const token = a.tokenEnv ? process.env[a.tokenEnv] : a.token;
    switch (a.type) {
      case 'bearer':
        if (token) headers.authorization = `Bearer ${token}`;
        break;
      case 'apiKey':
        if (token) headers[a.header ?? 'x-api-key'] = token;
        break;
      case 'basic':
        if (a.username) headers.authorization = `Basic ${Buffer.from(`${a.username}:${a.password ?? ''}`).toString('base64')}`;
        break;
      case 'query':
        if (token) url.searchParams.set(a.queryName ?? 'api_key', token);
        break;
      default:
        break;
    }
  }

  async connect(trace: Trace = nullTrace): Promise<void> {
    if (this.loaded) return;
    const openapiUrl = this.record.config.openapiUrl ? String(this.record.config.openapiUrl) : null;
    if (openapiUrl) {
      try {
        const imported = await importOpenApi(openapiUrl, trace, this.record.id);
        const existing = new Set(this.operations.map((o) => o.name));
        for (const op of imported) if (!existing.has(op.name)) this.operations.push(op);
        log.info('OpenAPI から operation を取り込みました', { url: openapiUrl, count: imported.length });
      } catch (e) {
        log.warn('OpenAPI の取り込みに失敗しました', String(e));
      }
    }
    this.loaded = true;
  }

  async close(): Promise<void> { /* 常時接続なし */ }

  async healthCheck(trace: Trace = nullTrace): Promise<HealthResult> {
    const t0 = Date.now();
    const healthPath = String(this.record.config.healthPath ?? '/health');
    try {
      await this.connect(trace);
      const url = new URL(this.baseUrl + healthPath);
      const headers: Record<string, string> = { accept: 'application/json', ...(this.record.config.defaultHeaders as Record<string, string> ?? {}) };
      this.authApply(headers, url);
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
      const body = await res.text();
      return {
        ok: res.ok,
        detail: `HTTP ${res.status} ${res.statusText} ${body.slice(0, 120)}`,
        latencyMs: Date.now() - t0,
        info: { baseUrl: this.baseUrl, operations: this.operations.length, healthPath },
      };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e), latencyMs: Date.now() - t0 };
    }
  }

  async discover(trace: Trace = nullTrace): Promise<UnifiedCapability[]> {
    await this.connect(trace);
    const base = { connectorId: this.record.id, connectorName: this.record.name, connectorKind: 'api' as const };
    const caps: UnifiedCapability[] = this.operations.map((op) => ({
      ...base,
      id: `${this.record.id}:operation:${op.name}`,
      kind: 'operation' as const,
      name: op.name,
      title: op.title ?? op.name,
      description: op.description ?? `${op.method.toUpperCase()} ${op.path}`,
      inputSchema: op.inputSchema,
      meta: { method: op.method.toUpperCase(), path: op.path, baseUrl: this.baseUrl },
    }));
    caps.push({
      ...base,
      id: `${this.record.id}:operation:request`,
      kind: 'operation',
      name: 'request',
      title: '任意 HTTP リクエスト',
      description: 'method / path / query / body を指定して baseUrl 配下へ直接リクエストする',
      inputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string', default: 'GET' },
          path: { type: 'string' },
          query: { type: 'object' },
          headers: { type: 'object' },
          body: {},
        },
        required: ['path'],
      },
      meta: { generic: true },
    });
    return caps;
  }

  async invoke(capabilityName: string, input: unknown, opts: InvokeOptions = {}): Promise<InvokeResult> {
    const trace = opts.trace ?? nullTrace;
    await this.connect(trace);
    const inputObj = (input && typeof input === 'object' ? input : { value: input }) as Record<string, unknown>;

    let method = 'GET';
    let path = '';
    let query: Record<string, unknown> = {};
    let headers: Record<string, string> = {};
    let body: unknown;
    let resultPath: string | undefined;
    let expectStatus: number[] | undefined;

    if (capabilityName === 'request') {
      method = String(inputObj.method ?? 'GET').toUpperCase();
      path = String(inputObj.path ?? '/');
      query = (inputObj.query as Record<string, unknown>) ?? {};
      headers = (inputObj.headers as Record<string, string>) ?? {};
      body = inputObj.body;
    } else {
      const op = this.operations.find((o) => o.name === capabilityName);
      if (!op) {
        throw new ConnectorError({
          kind: 'api.unknownOperation', connectorId: this.record.id,
          message: `operation '${capabilityName}' は定義されていません (定義済み: ${this.operations.map((o) => o.name).join(', ') || 'なし'})`,
        });
      }
      if (op.inputSchema) {
        const v = validate(op.inputSchema, inputObj);
        if (!v.valid) {
          throw new ConnectorError({
            kind: 'api.invalidInput', connectorId: this.record.id,
            message: `入力が operation '${op.name}' のスキーマに適合しません: ${formatIssues(v.issues)}`,
            detail: v.issues,
          });
        }
      }
      const ctx = { input: inputObj, env: process.env as Record<string, unknown> };
      method = op.method.toUpperCase();
      path = render(op.path, ctx).replace(/\{(\w+)\}/g, (_m, k: string) => encodeURIComponent(String(inputObj[k] ?? '')));
      query = render(op.query ?? {}, ctx) as Record<string, unknown>;
      headers = render(op.headers ?? {}, ctx) as Record<string, string>;
      body = op.body !== undefined ? render(op.body, ctx) : (method === 'GET' || method === 'DELETE' ? undefined : inputObj);
      resultPath = op.resultPath;
      expectStatus = op.expectStatus;
    }

    const url = new URL(path.startsWith('http') ? path : this.baseUrl + (path.startsWith('/') ? path : `/${path}`));
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }

    const finalHeaders: Record<string, string> = {
      accept: 'application/json',
      ...((this.record.config.defaultHeaders as Record<string, string>) ?? {}),
      ...headers,
    };
    if (body !== undefined && !finalHeaders['content-type']) finalHeaders['content-type'] = 'application/json';
    this.authApply(finalHeaders, url);

    const retries = Number(this.record.config.retries ?? 1);
    const timeoutMs = opts.timeoutMs ?? Number(this.record.config.timeoutMs ?? 30_000);
    let lastErr: unknown = null;

    for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
      const t0 = Date.now();
      trace.emit({
        connectorId: this.record.id, protocol: 'http', transport: 'http', direction: 'out',
        method: `${method} ${url.pathname}`,
        summary: `→ ${method} ${url.toString()}${attempt > 1 ? ` (retry ${attempt - 1})` : ''}`,
        payload: { method, url: url.toString(), headers: redact(finalHeaders), body },
      });
      try {
        const res = await fetch(url, {
          method,
          headers: finalHeaders,
          body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
          signal: opts.signal ?? AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        let parsed: unknown = text;
        const ct = res.headers.get('content-type') ?? '';
        if (ct.includes('json') && text) {
          try { parsed = JSON.parse(text); } catch { /* テキストのまま */ }
        }
        const durationMs = Date.now() - t0;
        trace.emit({
          connectorId: this.record.id, protocol: 'http', transport: 'http', direction: 'in',
          method: `${method} ${url.pathname}`,
          summary: `← HTTP ${res.status} (${durationMs}ms)`,
          payload: { status: res.status, headers: Object.fromEntries(res.headers), body: parsed },
          durationMs,
        });

        const okStatus = expectStatus ? expectStatus.includes(res.status) : res.ok;
        if (!okStatus) {
          if (res.status >= 500 && attempt <= retries) {
            lastErr = new Error(`HTTP ${res.status}`);
            await new Promise((r) => setTimeout(r, 200 * attempt));
            continue;
          }
          return {
            text: typeof parsed === 'string' ? parsed : JSON.stringify(parsed),
            data: parsed,
            raw: { status: res.status, body: parsed },
            isError: true,
            meta: { status: res.status, url: url.toString(), method, durationMs },
          };
        }

        const picked = resultPath ? pick(parsed, resultPath) : parsed;
        return {
          text: typeof picked === 'string' ? picked : JSON.stringify(picked),
          data: picked,
          raw: { status: res.status, headers: Object.fromEntries(res.headers), body: parsed },
          meta: { status: res.status, url: url.toString(), method, durationMs, attempt },
        };
      } catch (e) {
        lastErr = e;
        trace.emit({
          connectorId: this.record.id, protocol: 'http', transport: 'http', direction: 'in',
          method: `${method} ${url.pathname}`, summary: `← 通信エラー: ${String(e)}`,
          payload: { error: String(e) }, durationMs: Date.now() - t0,
        });
        if (attempt <= retries) {
          await new Promise((r) => setTimeout(r, 200 * attempt));
          continue;
        }
      }
    }

    throw new ConnectorError({
      kind: 'api.request', connectorId: this.record.id,
      message: `API 呼び出しに失敗しました: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
      detail: { url: url.toString(), method }, retryable: true, cause: lastErr,
    });
  }

  listOperations(): ApiOperation[] { return this.operations; }
}

function pick(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function redact(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = /authorization|api[-_]?key|token|secret/i.test(k) ? '***' : v;
  }
  return out;
}

interface OpenApiDoc {
  paths?: Record<string, Record<string, {
    operationId?: string; summary?: string; description?: string;
    parameters?: { name: string; in: string; required?: boolean; schema?: JsonSchema; description?: string }[];
    requestBody?: { content?: Record<string, { schema?: JsonSchema }> };
  }>>;
  servers?: { url: string }[];
}

/** OpenAPI 3.x ドキュメントから ApiOperation を生成する。 */
export async function importOpenApi(url: string, trace: Trace, connectorId: string): Promise<ApiOperation[]> {
  const t0 = Date.now();
  trace.emit({ connectorId, protocol: 'http', transport: 'http', direction: 'out', method: 'GET openapi', summary: `→ OpenAPI 取得 ${url}`, payload: { url } });
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`OpenAPI 取得失敗 HTTP ${res.status}`);
  const doc = (await res.json()) as OpenApiDoc;
  trace.emit({ connectorId, protocol: 'http', transport: 'http', direction: 'in', method: 'GET openapi', summary: `← OpenAPI 取得 (${Object.keys(doc.paths ?? {}).length} paths)`, payload: { paths: Object.keys(doc.paths ?? {}) }, durationMs: Date.now() - t0 });

  const ops: ApiOperation[] = [];
  for (const [p, methods] of Object.entries(doc.paths ?? {})) {
    for (const [m, def] of Object.entries(methods)) {
      if (!['get', 'post', 'put', 'patch', 'delete'].includes(m)) continue;
      const name = def.operationId ?? `${m}${p.replace(/[^\w]+/g, '_')}`;
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      const query: Record<string, unknown> = {};
      for (const prm of def.parameters ?? []) {
        properties[prm.name] = { ...(prm.schema ?? { type: 'string' }), description: prm.description ?? '' };
        if (prm.required) required.push(prm.name);
        if (prm.in === 'query') query[prm.name] = `\${{ input.${prm.name} }}`;
      }
      const bodySchema = def.requestBody?.content?.['application/json']?.schema;
      if (bodySchema?.properties) {
        for (const [k, v] of Object.entries(bodySchema.properties)) properties[k] = v;
        for (const r of bodySchema.required ?? []) required.push(r);
      }
      ops.push({
        name,
        title: def.summary ?? name,
        description: def.description ?? def.summary ?? `${m.toUpperCase()} ${p}`,
        method: m.toUpperCase(),
        path: p,
        query: Object.keys(query).length ? query : undefined,
        inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}) },
      });
    }
  }
  return ops;
}
