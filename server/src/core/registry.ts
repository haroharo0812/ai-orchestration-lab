import { all, one, run as dbRun, toJson, fromJson } from '../db/db.ts';
import { nowIso, uid } from '../util/ids.ts';
import { createLogger } from '../util/logger.ts';
import { McpConnector } from '../connectors/mcp/connector.ts';
import { A2AConnector } from '../connectors/a2a/connector.ts';
import { ApiConnector } from '../connectors/api/connector.ts';
import { LlmConnector } from '../connectors/llm/connector.ts';
import { standaloneTrace } from './recorder.ts';
import type { Connector, ConnectorKind, ConnectorRecord, HealthResult, InvokeOptions, InvokeResult, Trace, UnifiedCapability } from '../connectors/types.ts';
import type { JsonSchema } from '../util/schema.ts';

const log = createLogger('registry');

export interface CreateConnectorInput {
  id?: string;
  name: string;
  kind: ConnectorKind;
  description?: string;
  config: Record<string, unknown>;
  enabled?: boolean;
}

function rowToRecord(r: Record<string, unknown>): ConnectorRecord {
  return {
    id: String(r.id),
    name: String(r.name),
    kind: r.kind as ConnectorKind,
    enabled: Number(r.enabled) === 1,
    description: String(r.description ?? ''),
    config: fromJson<Record<string, unknown>>(r.config_json, {}),
    lastStatus: (r.last_status as 'unknown' | 'up' | 'down') ?? 'unknown',
    lastError: (r.last_error as string) ?? null,
    lastCheckedAt: (r.last_checked_at as string) ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

/**
 * 連携先の登録・生成・能力探索を一手に引き受けるレジストリ。
 * 4 種類のコネクタ実装をここで束ね、上位 (オーケストレータ / API / A2A サーバ) には
 * UnifiedCapability だけを見せる。
 */
export class ConnectorRegistry {
  private instances = new Map<string, Connector>();

  list(kind?: ConnectorKind): ConnectorRecord[] {
    const rows = kind
      ? all<Record<string, unknown>>('SELECT * FROM connectors WHERE kind = ? ORDER BY kind, name', kind)
      : all<Record<string, unknown>>('SELECT * FROM connectors ORDER BY kind, name');
    return rows.map(rowToRecord);
  }

  get(id: string): ConnectorRecord | undefined {
    const r = one<Record<string, unknown>>('SELECT * FROM connectors WHERE id = ?', id);
    return r ? rowToRecord(r) : undefined;
  }

  create(input: CreateConnectorInput): ConnectorRecord {
    const id = input.id ?? uid(input.kind);
    if (this.get(id)) throw new Error(`コネクタ ID '${id}' は既に存在します`);
    const ts = nowIso();
    dbRun(
      `INSERT INTO connectors (id, name, kind, enabled, config_json, description, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      id, input.name, input.kind, input.enabled === false ? 0 : 1,
      toJson(input.config) ?? '{}', input.description ?? '', ts, ts,
    );
    log.info('コネクタを登録しました', { id, kind: input.kind, name: input.name });
    return this.get(id)!;
  }

  upsert(input: CreateConnectorInput & { id: string }): ConnectorRecord {
    return this.get(input.id) ? this.update(input.id, input) : this.create(input);
  }

  update(id: string, patch: Partial<CreateConnectorInput>): ConnectorRecord {
    const cur = this.get(id);
    if (!cur) throw new Error(`コネクタ '${id}' が見つかりません`);
    dbRun(
      `UPDATE connectors SET name=?, description=?, enabled=?, config_json=?, updated_at=? WHERE id=?`,
      patch.name ?? cur.name,
      patch.description ?? cur.description,
      (patch.enabled ?? cur.enabled) ? 1 : 0,
      toJson(patch.config ?? cur.config) ?? '{}',
      nowIso(), id,
    );
    void this.dispose(id);
    return this.get(id)!;
  }

  async remove(id: string): Promise<void> {
    await this.dispose(id);
    dbRun('DELETE FROM connectors WHERE id = ?', id);
    log.info('コネクタを削除しました', { id });
  }

  async dispose(id: string): Promise<void> {
    const inst = this.instances.get(id);
    if (!inst) return;
    this.instances.delete(id);
    try { await inst.close(); } catch (e) { log.warn('コネクタ終了時エラー', String(e)); }
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.instances.keys()]) await this.dispose(id);
  }

  /** コネクタ実装のインスタンスを取得 (キャッシュあり) */
  instance(id: string): Connector {
    const cached = this.instances.get(id);
    if (cached) return cached;
    const rec = this.get(id);
    if (!rec) throw new Error(`コネクタ '${id}' が見つかりません`);
    if (!rec.enabled) throw new Error(`コネクタ '${id}' は無効化されています`);
    const inst = buildConnector(rec);
    this.instances.set(id, inst);
    return inst;
  }

  async health(id: string, trace: Trace = standaloneTrace()): Promise<HealthResult> {
    let result: HealthResult;
    try {
      result = await this.instance(id).healthCheck(trace);
    } catch (e) {
      result = { ok: false, detail: e instanceof Error ? e.message : String(e), latencyMs: 0 };
    }
    dbRun(
      'UPDATE connectors SET last_status=?, last_error=?, last_checked_at=? WHERE id=?',
      result.ok ? 'up' : 'down', result.ok ? null : result.detail, nowIso(), id,
    );
    return result;
  }

  async healthAll(): Promise<Record<string, HealthResult>> {
    const out: Record<string, HealthResult> = {};
    for (const c of this.list()) {
      if (!c.enabled) { out[c.id] = { ok: false, detail: '無効化されています', latencyMs: 0 }; continue; }
      out[c.id] = await this.health(c.id);
    }
    return out;
  }

  /** 連携先へ問い合わせて能力を再取得し、DB キャッシュを更新する */
  async refreshCapabilities(id: string, trace: Trace = standaloneTrace()): Promise<UnifiedCapability[]> {
    const caps = await this.instance(id).discover(trace);
    dbRun('DELETE FROM capabilities WHERE connector_id = ?', id);
    for (const c of caps) {
      dbRun(
        `INSERT OR REPLACE INTO capabilities (id, connector_id, kind, name, title, description, input_schema, output_schema, meta_json, discovered_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        c.id, c.connectorId, c.kind, c.name, c.title, c.description,
        toJson(c.inputSchema), toJson(c.outputSchema), toJson(c.meta), nowIso(),
      );
    }
    log.info('能力を再取得しました', { connectorId: id, count: caps.length });
    return caps;
  }

  async refreshAll(): Promise<{ connectorId: string; count: number; error?: string }[]> {
    const out: { connectorId: string; count: number; error?: string }[] = [];
    for (const c of this.list()) {
      if (!c.enabled) { out.push({ connectorId: c.id, count: 0, error: '無効化されています' }); continue; }
      try {
        const caps = await this.refreshCapabilities(c.id);
        out.push({ connectorId: c.id, count: caps.length });
      } catch (e) {
        out.push({ connectorId: c.id, count: 0, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return out;
  }

  /** DB キャッシュ済みの能力一覧 */
  capabilities(filter: { connectorId?: string; kind?: string; connectorKind?: ConnectorKind } = {}): UnifiedCapability[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.connectorId) { where.push('c.connector_id = ?'); params.push(filter.connectorId); }
    if (filter.kind) { where.push('c.kind = ?'); params.push(filter.kind); }
    if (filter.connectorKind) { where.push('k.kind = ?'); params.push(filter.connectorKind); }
    const rows = all<Record<string, unknown>>(
      `SELECT c.*, k.name AS connector_name, k.kind AS connector_kind
       FROM capabilities c JOIN connectors k ON k.id = c.connector_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY k.kind, k.name, c.kind, c.name`,
      ...params,
    );
    return rows.map((r) => ({
      id: String(r.id),
      connectorId: String(r.connector_id),
      connectorName: String(r.connector_name),
      connectorKind: r.connector_kind as ConnectorKind,
      kind: r.kind as UnifiedCapability['kind'],
      name: String(r.name),
      title: String(r.title ?? ''),
      description: String(r.description ?? ''),
      inputSchema: fromJson<JsonSchema | undefined>(r.input_schema, undefined),
      outputSchema: fromJson<JsonSchema | undefined>(r.output_schema, undefined),
      meta: fromJson<Record<string, unknown>>(r.meta_json, {}),
    }));
  }

  async invoke(connectorId: string, capabilityName: string, input: unknown, opts: InvokeOptions = {}): Promise<InvokeResult> {
    return this.instance(connectorId).invoke(capabilityName, input, opts);
  }

  llm(connectorId: string): LlmConnector {
    const inst = this.instance(connectorId);
    if (!(inst instanceof LlmConnector)) throw new Error(`コネクタ '${connectorId}' は LLM ではありません`);
    return inst;
  }
}

export function buildConnector(rec: ConnectorRecord): Connector {
  switch (rec.kind) {
    case 'mcp': return new McpConnector(rec);
    case 'a2a': return new A2AConnector(rec);
    case 'api': return new ApiConnector(rec);
    case 'llm': return new LlmConnector(rec);
    default: throw new Error(`未対応のコネクタ種別: ${rec.kind}`);
  }
}

/** LLM のツール名として使える形に正規化する (OpenAI: ^[a-zA-Z0-9_-]{1,64}$) */
export function toToolName(cap: UnifiedCapability): string {
  const raw = `${cap.connectorId}__${cap.name}`;
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  return safe.length <= 64 ? safe : `${safe.slice(0, 55)}_${hash(raw)}`;
}

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36).slice(0, 8);
}

export const registry = new ConnectorRegistry();
