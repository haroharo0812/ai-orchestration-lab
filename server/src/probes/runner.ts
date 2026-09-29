import { all, one, run as dbRun, toJson, fromJson } from '../db/db.ts';
import { nowIso, uid } from '../util/ids.ts';
import { createLogger } from '../util/logger.ts';
import { standaloneTrace } from '../core/recorder.ts';
import { PROBES, probesFor, type Probe, type ProbeOutcome } from './catalog.ts';
import { ENGINE_PROBES } from './engine-probes.ts';
import type { OrchestrationEngine } from '../core/engine.ts';
import type { ConnectorRegistry } from '../core/registry.ts';

const log = createLogger('probes');

export interface ProbeResultRow {
  probeId: string;
  connectorId: string | null;
  connectorKind: string;
  category: string;
  title: string;
  question: string;
  status: ProbeOutcome['status'];
  detail: string;
  evidence: unknown;
  durationMs: number;
}

export interface ProbeRunSummary {
  id: string;
  target: string;
  startedAt: string;
  finishedAt: string;
  passed: number;
  failed: number;
  skipped: number;
  results: ProbeResultRow[];
}

export interface RunProbesOptions {
  registry: ConnectorRegistry;
  engine: OrchestrationEngine;
  /** 'all' | コネクタ ID | 'engine' */
  target?: string;
  /** 能力探索を先に実行する */
  refresh?: boolean;
  onProgress?: (r: ProbeResultRow) => void;
}

/**
 * 能力検証 (プローブ) を実行し、結果を DB に保存する。
 * 「この連携先で何が出来て何が出来ないか」を pass / fail / skip の表として残すのが目的。
 */
export async function runProbes(opts: RunProbesOptions): Promise<ProbeRunSummary> {
  const { registry, engine } = opts;
  const target = opts.target ?? 'all';
  const probeRunId = uid('prb');
  const startedAt = nowIso();
  dbRun('INSERT INTO probe_runs (id, target, started_at) VALUES (?,?,?)', probeRunId, target, startedAt);

  const results: ProbeResultRow[] = [];

  const connectors = registry.list().filter((c) => c.enabled && (target === 'all' || c.id === target));

  if (opts.refresh !== false) {
    for (const c of connectors) {
      try { await registry.refreshCapabilities(c.id); } catch (e) { log.warn('能力探索に失敗', { connector: c.id, error: String(e) }); }
    }
  }

  for (const record of connectors) {
    for (const probe of probesFor(record.kind)) {
      const row = await executeProbe(probe, registry, record.id, record.kind);
      results.push(row);
      opts.onProgress?.(row);
      persist(probeRunId, row);
    }
  }

  if (target === 'all' || target === 'engine') {
    for (const p of ENGINE_PROBES) {
      const t0 = Date.now();
      let outcome: ProbeOutcome;
      try {
        outcome = await p.run(engine, registry);
      } catch (e) {
        outcome = { status: 'fail', detail: e instanceof Error ? e.message : String(e) };
      }
      const row: ProbeResultRow = {
        probeId: p.id, connectorId: null, connectorKind: 'engine',
        category: p.category, title: p.title, question: p.question,
        status: outcome.status, detail: outcome.detail, evidence: outcome.evidence ?? null,
        durationMs: Date.now() - t0,
      };
      results.push(row);
      opts.onProgress?.(row);
      persist(probeRunId, row);
    }
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  const failed = results.filter((r) => r.status === 'fail').length;
  const skipped = results.filter((r) => r.status === 'skip').length;
  const finishedAt = nowIso();
  dbRun(
    'UPDATE probe_runs SET finished_at=?, passed=?, failed=?, skipped=?, summary_json=? WHERE id=?',
    finishedAt, passed, failed, skipped,
    toJson({ byCategory: groupBy(results) }), probeRunId,
  );
  log.info('能力検証を完了しました', { probeRunId, passed, failed, skipped });

  return { id: probeRunId, target, startedAt, finishedAt, passed, failed, skipped, results };
}

async function executeProbe(probe: Probe, registry: ConnectorRegistry, connectorId: string, kind: string): Promise<ProbeResultRow> {
  const t0 = Date.now();
  let outcome: ProbeOutcome;
  try {
    const record = registry.get(connectorId);
    if (!record) throw new Error(`コネクタ ${connectorId} が見つかりません`);
    outcome = await probe.run({ registry, record, trace: standaloneTrace() });
  } catch (e) {
    outcome = { status: 'fail', detail: e instanceof Error ? e.message : String(e) };
  }
  return {
    probeId: probe.id, connectorId, connectorKind: kind,
    category: probe.category, title: probe.title, question: probe.question,
    status: outcome.status, detail: outcome.detail, evidence: outcome.evidence ?? null,
    durationMs: Date.now() - t0,
  };
}

function persist(probeRunId: string, r: ProbeResultRow): void {
  dbRun(
    `INSERT INTO probe_results (id, probe_run_id, connector_id, connector_kind, probe_id, category, title, status, detail, evidence_json, duration_ms, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    uid('pr'), probeRunId, r.connectorId, r.connectorKind, r.probeId, r.category, r.title,
    r.status, r.detail, toJson(r.evidence), r.durationMs, nowIso(),
  );
}

function groupBy(results: ProbeResultRow[]): Record<string, { pass: number; fail: number; skip: number }> {
  const out: Record<string, { pass: number; fail: number; skip: number }> = {};
  for (const r of results) {
    const key = `${r.connectorKind}/${r.category}`;
    const g = (out[key] ??= { pass: 0, fail: 0, skip: 0 });
    g[r.status] += 1;
  }
  return out;
}

export function listProbeRuns(limit = 20): Record<string, unknown>[] {
  return all<Record<string, unknown>>('SELECT * FROM probe_runs ORDER BY started_at DESC LIMIT ?', limit)
    .map((r) => ({ ...r, summary: fromJson(r.summary_json, null) }));
}

export function getProbeRun(id: string): { run: Record<string, unknown> | null; results: Record<string, unknown>[] } {
  const run = one<Record<string, unknown>>('SELECT * FROM probe_runs WHERE id = ?', id) ?? null;
  const results = all<Record<string, unknown>>('SELECT * FROM probe_results WHERE probe_run_id = ? ORDER BY connector_kind, category, probe_id', id)
    .map((r) => ({ ...r, evidence: fromJson(r.evidence_json, null) }));
  return { run: run ? { ...run, summary: fromJson(run.summary_json, null) } : null, results };
}

/** 最新の検証結果から能力マトリクスを組み立てる (連携先 × プローブ) */
export function capabilityMatrix(): {
  probes: { id: string; category: string; title: string; question: string; kind: string }[];
  rows: Record<string, unknown>[];
} {
  const latest = one<Record<string, unknown>>('SELECT id FROM probe_runs WHERE finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 1');
  const probeDefs = [
    ...PROBES.map((p) => ({ id: p.id, category: p.category, title: p.title, question: p.question, kind: p.kind as string })),
    ...ENGINE_PROBES.map((p) => ({ id: p.id, category: p.category, title: p.title, question: p.question, kind: 'engine' })),
  ];
  if (!latest) return { probes: probeDefs, rows: [] };
  const rows = all<Record<string, unknown>>(
    'SELECT * FROM probe_results WHERE probe_run_id = ? ORDER BY connector_kind, probe_id', String(latest.id),
  ).map((r) => ({ ...r, evidence: fromJson(r.evidence_json, null) }));
  return { probes: probeDefs, rows };
}
