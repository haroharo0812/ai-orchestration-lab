import { all } from '../db/db.ts';
import { nowIso } from '../util/ids.ts';
import { registry } from '../core/registry.ts';
import { listWorkflows } from '../core/workflows.ts';
import { listRuns } from '../core/recorder.ts';
import { capabilityMatrix, listProbeRuns } from '../probes/runner.ts';

const MARK: Record<string, string> = { pass: '○', fail: '×', skip: '－' };

/**
 * 「何が出来るのか」を 1 枚にまとめた Markdown レポートを生成する。
 * 能力検証の結果・登録済み連携先・実行記録の統計を含む。
 */
export function buildReport(baseUrl: string): string {
  const lines: string[] = [];
  const connectors = registry.list();
  const caps = registry.capabilities();
  const matrix = capabilityMatrix();
  const probeRun = listProbeRuns(1)[0];
  const runs = listRuns(20);

  lines.push('# AI連携オーケストレーション検証レポート');
  lines.push('');
  lines.push(`生成日時: ${nowIso()}`);
  lines.push(`対象システム: ${baseUrl}`);
  lines.push('');

  /* 1. 連携先 */
  lines.push('## 1. 登録済み連携先');
  lines.push('');
  lines.push('| ID | 名称 | 種別 | 有効 | 疎通 | 能力数 | 最終確認 |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const c of connectors) {
    const n = caps.filter((x) => x.connectorId === c.id).length;
    lines.push(`| \`${c.id}\` | ${c.name} | ${c.kind.toUpperCase()} | ${c.enabled ? '有効' : '無効'} | ${statusLabel(c.lastStatus)} | ${n} | ${c.lastCheckedAt ?? '未実施'} |`);
  }
  lines.push('');

  /* 2. 能力一覧 */
  lines.push('## 2. 利用できる能力');
  lines.push('');
  for (const kind of ['mcp', 'a2a', 'api', 'llm'] as const) {
    const items = caps.filter((c) => c.connectorKind === kind);
    if (!items.length) continue;
    lines.push(`### ${kindLabel(kind)} (${items.length} 件)`);
    lines.push('');
    lines.push('| 連携先 | 種類 | 名称 | 説明 |');
    lines.push('|---|---|---|---|');
    for (const c of items) {
      lines.push(`| ${c.connectorName} | ${c.kind} | \`${c.name}\` | ${escapeCell(c.description || c.title)} |`);
    }
    lines.push('');
  }

  /* 3. 能力検証マトリクス */
  lines.push('## 3. 能力検証マトリクス');
  lines.push('');
  if (!probeRun) {
    lines.push('検証は未実施です。`POST /api/probes/run` または UI の「検証を実行」から実施してください。');
    lines.push('');
  } else {
    lines.push(`直近の検証: ${String(probeRun.started_at)} / 合格 ${String(probeRun.passed)} ・ 不合格 ${String(probeRun.failed)} ・ 対象外 ${String(probeRun.skipped)}`);
    lines.push('');
    const byKind = groupRows(matrix.rows);
    for (const [kind, rows] of Object.entries(byKind)) {
      lines.push(`### ${kindLabel(kind)}`);
      lines.push('');
      lines.push('| 判定 | 検証項目 | 確かめたこと | 連携先 | 結果 |');
      lines.push('|---|---|---|---|---|');
      for (const r of rows) {
        const probe = matrix.probes.find((p) => p.id === String(r.probe_id));
        lines.push(`| ${MARK[String(r.status)] ?? '?'} | ${String(r.title)} | ${escapeCell(probe?.question ?? '')} | ${String(r.connector_id ?? '-')} | ${escapeCell(String(r.detail))} |`);
      }
      lines.push('');
    }
  }

  /* 4. ワークフロー */
  lines.push('## 4. 登録済みワークフロー');
  lines.push('');
  lines.push('| 名称 | 説明 | モード | ステップ | 使用プロトコル |');
  lines.push('|---|---|---|---|---|');
  for (const w of listWorkflows()) {
    const kinds = new Set<string>();
    const walk = (steps: typeof w.definition.steps): void => {
      for (const s of steps ?? []) {
        if (['mcp', 'a2a', 'api', 'llm', 'agent'].includes(s.type)) kinds.add(s.type);
        const sub = s.with as { steps?: typeof steps; branches?: (typeof steps)[] } | undefined;
        if (sub?.steps) walk(sub.steps);
        for (const b of sub?.branches ?? []) walk(b);
      }
    };
    walk(w.definition.steps);
    lines.push(`| ${w.name} | ${escapeCell(w.description)} | ${w.definition.mode ?? 'sequential'} | ${w.definition.steps.length} | ${[...kinds].join(', ') || '-'} |`);
  }
  lines.push('');

  /* 5. 実行記録 */
  lines.push('## 5. 実行記録 (直近 20 件)');
  lines.push('');
  const stats = all<Record<string, unknown>>(
    `SELECT status, COUNT(*) AS n, AVG(duration_ms) AS avg_ms FROM runs GROUP BY status`,
  );
  lines.push('| 状態 | 件数 | 平均所要 (ms) |');
  lines.push('|---|---|---|');
  for (const s of stats) lines.push(`| ${String(s.status)} | ${String(s.n)} | ${Math.round(Number(s.avg_ms ?? 0))} |`);
  lines.push('');
  lines.push('| 実行ID | ワークフロー | 状態 | 契機 | ステップ | 所要(ms) | トークン(入/出) |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const r of runs) {
    lines.push(`| \`${r.id}\` | ${r.workflowName} | ${r.status} | ${r.trigger} | ${r.stepCount} | ${r.durationMs ?? '-'} | ${r.tokenIn}/${r.tokenOut} |`);
  }
  lines.push('');

  /* 6. プロトコル別フレーム統計 */
  lines.push('## 6. 記録された通信フレーム');
  lines.push('');
  const frameStats = all<Record<string, unknown>>(
    `SELECT protocol, transport, direction, COUNT(*) AS n FROM frames GROUP BY protocol, transport, direction ORDER BY protocol, transport, direction`,
  );
  lines.push('| プロトコル | トランスポート | 方向 | 件数 |');
  lines.push('|---|---|---|---|');
  for (const f of frameStats) {
    lines.push(`| ${String(f.protocol)} | ${String(f.transport) || '-'} | ${String(f.direction) === 'out' ? '送信' : '受信'} | ${String(f.n)} |`);
  }
  lines.push('');

  /* 7. 検証メモ */
  const notes = all<Record<string, unknown>>('SELECT * FROM notes ORDER BY created_at DESC LIMIT 50');
  lines.push('## 7. 検証メモ');
  lines.push('');
  if (!notes.length) lines.push('メモは登録されていません。');
  for (const n of notes) {
    lines.push(`### ${String(n.title)} (${verdictLabel(String(n.verdict))})`);
    lines.push('');
    lines.push(`対象: ${String(n.subject_type)} ${String(n.subject_id ?? '')} / 記録日時: ${String(n.created_at)}`);
    lines.push('');
    if (n.body) lines.push(String(n.body));
    lines.push('');
  }

  /* 8. 外部からの呼び出し方 */
  lines.push('## 8. 本システムを外部から呼ぶ方法');
  lines.push('');
  lines.push('| 経路 | エンドポイント | 用途 |');
  lines.push('|---|---|---|');
  lines.push(`| A2A Agent Card | \`${baseUrl}/.well-known/agent-card.json\` | 他エージェントからの能力発見 |`);
  lines.push(`| A2A JSON-RPC | \`${baseUrl}/a2a\` | message/send・message/stream でワークフロー実行 |`);
  lines.push(`| MCP (Streamable HTTP) | \`${baseUrl}/mcp\` | MCP クライアント (Claude Desktop 等) からツールとして実行 |`);
  lines.push(`| REST API | \`${baseUrl}/api/workflows/{id}/run\` | 任意のシステムから HTTP で実行 |`);
  lines.push('');

  return lines.join('\n');
}

function groupRows(rows: Record<string, unknown>[]): Record<string, Record<string, unknown>[]> {
  const out: Record<string, Record<string, unknown>[]> = {};
  for (const r of rows) {
    const k = String(r.connector_kind ?? 'other');
    (out[k] ??= []).push(r);
  }
  return out;
}

function kindLabel(kind: string): string {
  switch (kind) {
    case 'mcp': return 'MCP サーバ連携';
    case 'a2a': return 'A2A エージェント連携';
    case 'api': return 'REST API 連携';
    case 'llm': return 'LLM 連携';
    case 'engine': return 'オーケストレーション機能';
    default: return kind;
  }
}

function statusLabel(s: string): string {
  return s === 'up' ? '正常' : s === 'down' ? '異常' : '未確認';
}

function verdictLabel(v: string): string {
  switch (v) {
    case 'works': return '実現可能';
    case 'limited': return '条件付き';
    case 'unsupported': return '実現不可';
    default: return '参考';
  }
}

function escapeCell(s: string): string {
  return String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 300);
}
