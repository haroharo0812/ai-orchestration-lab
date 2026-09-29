/**
 * 稼働中の本体に対して一連の検証をまとめて実行し、成果物を docs/ に出力する。
 *
 *   node tools/verify-all.ts [baseUrl]
 *
 * 処理内容:
 *   1. 全連携先の疎通確認と能力再取得
 *   2. 同梱ワークフローの全実行
 *   3. 能力検証 (プローブ) の実行
 *   4. docs/検証レポート.md と docs/設計書.html の出力
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const BASE = process.argv[2] ?? 'http://127.0.0.1:4100';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = resolve(ROOT, 'docs');

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(300_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
  try { return JSON.parse(text) as T; } catch { return text as unknown as T; }
}

function log(msg: string): void { process.stdout.write(`${msg}\n`); }

async function main(): Promise<void> {
  mkdirSync(DOCS, { recursive: true });

  log(`対象: ${BASE}`);
  log('');

  log('[1/4] 疎通確認と能力再取得');
  const health = await call<{ results: Record<string, { ok: boolean; detail: string }> }>('/api/connectors/health-all', { method: 'POST', body: '{}' });
  for (const [id, r] of Object.entries(health.results)) {
    const disabled = r.detail.includes('無効化');
    log(`      ${r.ok ? 'OK ' : disabled ? '-- ' : 'NG '} ${id.padEnd(18)} ${r.detail.slice(0, 90)}`);
  }
  const disc = await call<{ results: { connectorId: string; count: number; error?: string }[] }>('/api/connectors/discover-all', { method: 'POST', body: '{}' });
  const capTotal = disc.results.reduce((a, r) => a + r.count, 0);
  log(`      能力 ${capTotal} 件を取得`);
  log('');

  log('[2/4] ワークフローの実行');
  const wfs = await call<{ items: { id: string; name: string }[] }>('/api/workflows');
  let wfOk = 0;
  for (const w of wfs.items) {
    const r = await call<{ status: string; durationMs: number; error?: string }>(`/api/workflows/${w.id}/run`, { method: 'POST', body: '{"input":{}}' });
    if (r.status === 'succeeded') wfOk += 1;
    log(`      ${r.status === 'succeeded' ? 'OK ' : 'NG '} ${w.name.padEnd(28)} ${r.durationMs} ms ${r.error ?? ''}`);
  }
  log(`      ${wfOk}/${wfs.items.length} 件成功`);
  log('');

  log('[3/4] 能力検証');
  const probe = await call<{ passed: number; failed: number; skipped: number; results: { probeId: string; connectorId: string | null; status: string; title: string; detail: string }[] }>(
    '/api/probes/run', { method: 'POST', body: '{"target":"all"}' },
  );
  for (const r of probe.results.filter((x) => x.status !== 'pass')) {
    log(`      ${r.status === 'fail' ? 'NG ' : '-- '} ${(r.connectorId ?? 'engine').padEnd(18)} ${r.probeId.padEnd(24)} ${r.detail.slice(0, 80)}`);
  }
  log(`      合格 ${probe.passed} / 不合格 ${probe.failed} / 対象外 ${probe.skipped}`);
  log('');

  log('[4/4] 成果物の出力');
  const md = await call<string>('/api/report');
  const mdPath = resolve(DOCS, '検証レポート.md');
  writeFileSync(mdPath, md, 'utf8');
  log(`      ${mdPath}`);

  const gen = spawnSync(process.execPath, [resolve(ROOT, 'tools/gen-docs.ts'), BASE], { encoding: 'utf8' });
  log(`      ${(gen.stdout ?? '').trim() || (gen.stderr ?? '').trim()}`);
  log('');

  const ng = probe.failed > 0 || wfOk !== wfs.items.length;
  log(ng ? '結果: 不合格項目があります' : '結果: すべて合格');
  process.exitCode = ng ? 1 : 0;
}

await main();
