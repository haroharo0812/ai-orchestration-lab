/**
 * 稼働中の本体 (既定 http://127.0.0.1:4100) から実データを取得し、
 * docs/設計書.html を生成する。
 *
 *   node tools/gen-docs.ts [baseUrl]
 *
 * 検証項目一覧・連携先・ワークフロー・検証結果は実測値をそのまま埋め込む。
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.argv[2] ?? 'http://127.0.0.1:4100';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, 'docs/設計書.html');

interface Probe { id: string; kind: string; category: string; title: string; question: string }
interface MatrixRow { probe_id: string; connector_id: string | null; connector_kind: string; status: string; detail: string }

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

const esc = (s: unknown): string =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const KIND_LABEL: Record<string, string> = {
  mcp: 'MCP サーバ連携', a2a: 'A2A エージェント連携', api: 'REST API 連携',
  llm: 'LLM 連携', engine: 'オーケストレーション機能',
};
const MARK: Record<string, string> = { pass: '○', fail: '×', skip: '－' };

async function main(): Promise<void> {
  const overview = await get<{
    connectors: { total: number; enabled: number; byKind: Record<string, number> };
    capabilities: { total: number; byKind: Record<string, number> };
    workflows: number;
    totals: { runs: number; frames: number; steps: number };
    endpoints: Record<string, string>;
  }>('/api/overview');
  const connectors = (await get<{ items: Record<string, unknown>[] }>('/api/connectors')).items;
  const capabilities = (await get<{ items: Record<string, unknown>[] }>('/api/capabilities')).items;
  const workflows = (await get<{ items: Record<string, unknown>[] }>('/api/workflows')).items;
  const catalog = await get<{ connectorProbes: Probe[]; engineProbes: Probe[] }>('/api/probes/catalog');
  const matrix = await get<{ probes: Probe[]; rows: MatrixRow[] }>('/api/probes/matrix');

  const probes = [...catalog.connectorProbes, ...catalog.engineProbes];
  const counts = { pass: 0, fail: 0, skip: 0 };
  for (const r of matrix.rows) counts[r.status as 'pass' | 'fail' | 'skip'] += 1;

  const columns = [...new Map(matrix.rows.map((r) => [r.connector_id ?? 'engine', r.connector_kind])).entries()]
    .sort((a, b) => ['mcp', 'a2a', 'api', 'llm', 'engine'].indexOf(a[1]) - ['mcp', 'a2a', 'api', 'llm', 'engine'].indexOf(b[1]));
  const cell = new Map(matrix.rows.map((r) => [`${r.connector_id ?? 'engine'}|${r.probe_id}`, r]));

  const probeRows = probes.map((p) => `
      <tr>
        <td><span class="tag ${p.kind}">${esc(KIND_LABEL[p.kind] ?? p.kind)}</span></td>
        <td>${esc(p.category)}</td>
        <td><code>${esc(p.id)}</code></td>
        <td>${esc(p.title)}</td>
        <td>${esc(p.question)}</td>
      </tr>`).join('');

  const matrixProbes = probes.filter((p) => matrix.rows.some((r) => r.probe_id === p.id));
  const matrixRows = matrixProbes.map((p) => `
      <tr>
        <td>${esc(p.category)}</td>
        <td>${esc(p.title)}</td>
        ${columns.map(([id]) => {
          const r = cell.get(`${id}|${p.id}`);
          return `<td class="c ${r?.status ?? ''}" title="${esc(r?.detail ?? '')}">${r ? MARK[r.status] : ''}</td>`;
        }).join('')}
      </tr>`).join('');

  const connectorRows = connectors.map((c) => `
      <tr>
        <td><span class="tag ${esc(c.kind)}">${esc(String(c.kind).toUpperCase())}</span></td>
        <td><code>${esc(c.id)}</code></td>
        <td>${esc(c.name)}</td>
        <td>${c.enabled ? '有効' : '無効'}</td>
        <td>${capabilities.filter((x) => x.connectorId === c.id).length}</td>
        <td>${esc(c.description)}</td>
      </tr>`).join('');

  const workflowRows = workflows.map((w) => {
    const def = w.definition as { mode?: string; steps: { type: string }[] };
    const kinds = [...new Set(def.steps.filter((s) => ['mcp', 'a2a', 'api', 'llm', 'agent'].includes(s.type)).map((s) => s.type))];
    return `
      <tr>
        <td><code>${esc(w.id)}</code></td>
        <td>${esc(w.name)}</td>
        <td>${esc(def.mode ?? 'sequential')}</td>
        <td>${def.steps.length}</td>
        <td>${kinds.map((k) => `<span class="tag ${k === 'agent' ? 'llm' : k}">${esc(k)}</span>`).join(' ') || '-'}</td>
        <td>${esc(w.description)}</td>
      </tr>`;
  }).join('');

  const capabilityRows = capabilities.map((c) => `
      <tr>
        <td><span class="tag ${esc(c.connectorKind)}">${esc(String(c.connectorKind).toUpperCase())}</span></td>
        <td><code>${esc(c.connectorId)}</code></td>
        <td>${esc(c.kind)}</td>
        <td><code>${esc(c.name)}</code></td>
        <td>${esc(c.description || c.title)}</td>
      </tr>`).join('');

  const html = render({
    overview, counts, columns, probeRows, matrixRows, connectorRows, workflowRows, capabilityRows,
    capabilityCount: capabilities.length, probeCount: probes.length,
  });

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, html, 'utf8');
  process.stdout.write(`生成しました: ${OUT}\n`);
}

interface RenderInput {
  overview: {
    connectors: { total: number; enabled: number; byKind: Record<string, number> };
    capabilities: { total: number; byKind: Record<string, number> };
    workflows: number;
    totals: { runs: number; frames: number; steps: number };
    endpoints: Record<string, string>;
  };
  counts: { pass: number; fail: number; skip: number };
  columns: [string, string][];
  probeRows: string;
  matrixRows: string;
  connectorRows: string;
  workflowRows: string;
  capabilityRows: string;
  capabilityCount: number;
  probeCount: number;
}

function render(d: RenderInput): string {
  const now = new Date().toLocaleString('ja-JP', { hour12: false });
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI連携オーケストレーション検証ラボ 設計書</title>
<style>
:root{--bg:#fff;--fg:#1c2331;--dim:#5b6880;--line:#d8dee9;--accent:#1f6feb;--soft:#f4f7fb;
--mcp:#6b4fd8;--a2a:#128e83;--api:#c96a13;--llm:#1f6feb;--engine:#5b6880;--ok:#118a5a;--ng:#c0392b;}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font-family:"Yu Gothic UI","Meiryo",system-ui,sans-serif;line-height:1.85;font-size:15px}
.layout{display:flex;max-width:1500px;margin:0 auto}
nav.toc{width:290px;flex:0 0 290px;position:sticky;top:0;height:100vh;overflow-y:auto;border-right:1px solid var(--line);padding:26px 18px;background:var(--soft)}
nav.toc h2{font-size:14px;margin:0 0 12px;letter-spacing:.04em}
nav.toc a{display:block;color:var(--dim);text-decoration:none;font-size:13px;padding:3px 6px;border-radius:5px}
nav.toc a:hover{background:#e6edf7;color:var(--accent)}
nav.toc a.sub{padding-left:20px;font-size:12.5px}
main{flex:1;min-width:0;padding:34px 44px 90px}
h1{font-size:27px;margin:0 0 6px;border-bottom:3px solid var(--accent);padding-bottom:12px}
h2{font-size:20px;margin:44px 0 12px;padding-left:11px;border-left:5px solid var(--accent)}
h3{font-size:16px;margin:26px 0 8px;color:#243044}
p{margin:9px 0}
code{background:var(--soft);padding:1px 5px;border-radius:4px;font-family:Consolas,"Cascadia Mono",monospace;font-size:13px}
pre{background:#1b2130;color:#e6ecf5;padding:14px 16px;border-radius:8px;overflow-x:auto;font-family:Consolas,"Cascadia Mono",monospace;font-size:12.5px;line-height:1.65}
pre code{background:none;color:inherit;padding:0;font-size:inherit}
table{width:100%;border-collapse:collapse;margin:12px 0 18px;font-size:13.5px}
th{background:var(--soft);text-align:left;padding:8px 10px;border:1px solid var(--line);font-weight:600;white-space:nowrap}
td{padding:8px 10px;border:1px solid var(--line);vertical-align:top}
tr:nth-child(even) td{background:#fbfcfe}
.tag{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11.5px;color:#fff;white-space:nowrap}
.tag.mcp{background:var(--mcp)}.tag.a2a{background:var(--a2a)}.tag.api{background:var(--api)}
.tag.llm{background:var(--llm)}.tag.agent{background:var(--llm)}.tag.engine{background:var(--engine)}
.note{background:var(--soft);border-left:4px solid var(--accent);padding:11px 15px;margin:14px 0;border-radius:0 6px 6px 0;font-size:14px}
.warn{background:#fff6f4;border-left:4px solid var(--ng);padding:11px 15px;margin:14px 0;border-radius:0 6px 6px 0;font-size:14px}
.kpi{display:flex;gap:14px;flex-wrap:wrap;margin:16px 0}
.kpi div{flex:1 1 150px;border:1px solid var(--line);border-radius:8px;padding:12px 16px;background:var(--soft)}
.kpi .l{font-size:12px;color:var(--dim)}
.kpi .v{font-size:25px;font-weight:600}
td.c{text-align:center;font-size:16px}
td.c.pass{color:var(--ok);font-weight:700}
td.c.fail{color:var(--ng);font-weight:700}
td.c.skip{color:var(--dim)}
.scroll{overflow-x:auto}
figure{margin:18px 0}
figcaption{font-size:12.5px;color:var(--dim);margin-top:6px}
.flow{display:flex;gap:10px;flex-wrap:wrap;align-items:stretch}
.flow .box{border:1px solid var(--line);border-radius:8px;padding:10px 14px;background:#fff;font-size:13px;flex:1 1 170px}
.flow .box b{display:block;font-size:12px;color:var(--dim);font-weight:600}
footer{margin-top:60px;padding-top:18px;border-top:1px solid var(--line);color:var(--dim);font-size:12.5px}
@media(max-width:1000px){.layout{display:block}nav.toc{width:auto;height:auto;position:static;border-right:none;border-bottom:1px solid var(--line)}main{padding:24px 18px 60px}}
</style>
</head>
<body>
<div class="layout">
<nav class="toc">
  <h2>目次</h2>
  <a href="#s1">1. 目的と適用範囲</a>
  <a href="#s2">2. システム構成</a>
  <a href="#s3">3. 連携方式の設計</a>
  <a href="#s3-1" class="sub">3.1 A2A</a>
  <a href="#s3-2" class="sub">3.2 MCP</a>
  <a href="#s3-3" class="sub">3.3 REST API</a>
  <a href="#s3-4" class="sub">3.4 LLM</a>
  <a href="#s4">4. 能力の正規化</a>
  <a href="#s5">5. オーケストレーション仕様</a>
  <a href="#s6">6. 記録仕様</a>
  <a href="#s7">7. 能力検証の設計</a>
  <a href="#s8">8. 外部公開仕様</a>
  <a href="#s9">9. 登録済み連携先と能力</a>
  <a href="#s10">10. 検証結果 (実測)</a>
  <a href="#s11">11. 画面仕様</a>
  <a href="#s12">12. 運用手順</a>
  <a href="#s13">13. 制約と今後</a>
  <a href="#s14">14. 参照仕様</a>
</nav>
<main>

<h1>AI連携オーケストレーション検証ラボ 設計書</h1>
<p style="color:var(--dim);font-size:13px">生成日時 ${esc(now)} / 対象システム <code>${esc(BASE)}</code> / 本書は稼働中システムの実データから自動生成</p>

<h2 id="s1">1. 目的と適用範囲</h2>
<p>LLM および AI エージェントと連携する際の 3 方式 — <b>A2A（エージェント間プロトコル）</b>、<b>MCP サーバ連携</b>、<b>REST API 連携</b> —
について、実際に接続・実行し、<b>何が出来て何が出来ないかを記録として残す</b>ためのローカル検証環境である。</p>
<ul>
  <li>外部サービスと API キーが無くても全機能が動作する（同梱のデモ連携先とローカル擬似モデルを使用）</li>
  <li>実行結果だけでなく、<b>JSON-RPC / HTTP の生フレームを送受信の向きまで含めて保存</b>する</li>
  <li>本システム自体を A2A エージェントおよび MCP サーバとして公開し、<b>連携の受け側</b>も検証できる</li>
</ul>
<div class="kpi">
  <div><div class="l">連携先</div><div class="v">${d.overview.connectors.total}</div></div>
  <div><div class="l">利用できる能力</div><div class="v">${d.capabilityCount}</div></div>
  <div><div class="l">ワークフロー</div><div class="v">${d.overview.workflows}</div></div>
  <div><div class="l">検証項目</div><div class="v">${d.probeCount}</div></div>
  <div><div class="l">記録済みフレーム</div><div class="v">${d.overview.totals.frames}</div></div>
</div>

<h2 id="s2">2. システム構成</h2>
<figure>
<div class="flow">
  <div class="box"><b>連携先 (呼ぶ側)</b>LLM / MCP サーバ / A2A エージェント / REST API</div>
  <div class="box"><b>コネクタ層</b>プロトコル差を吸収し UnifiedCapability に正規化</div>
  <div class="box"><b>オーケストレーションエンジン</b>逐次 / DAG / 分岐 / 並列 / 反復 / エージェントループ</div>
  <div class="box"><b>記録層</b>run・step・frame を SQLite に保存</div>
  <div class="box"><b>公開層 (呼ばれる側)</b>A2A サーバ / MCP サーバ / REST API / Web UI</div>
</div>
<figcaption>図 2-1 全体構成。左から右へデータが流れ、記録層はすべての層を横断する。</figcaption>
</figure>

<h3>2.1 技術選定</h3>
<table>
<tr><th>層</th><th>採用</th><th>理由</th></tr>
<tr><td>バックエンド</td><td>Node.js 24 / TypeScript 直接実行</td><td>ビルド不要。<code>node server/src/index.ts</code> でそのまま起動できる</td></tr>
<tr><td>HTTP</td><td><code>node:http</code> 上の自作ルータ</td><td>依存ライブラリゼロ。SSE と静的配信まで自前で扱う</td></tr>
<tr><td>データストア</td><td><code>node:sqlite</code></td><td>標準同梱。単一ファイルで持ち運べる</td></tr>
<tr><td>フロントエンド</td><td>React 19 + Vite</td><td>能力マトリクスや実行記録の表現に必要な対話性</td></tr>
<tr><td>テスト</td><td><code>node:test</code></td><td>追加依存なしで実連携先に対する結合試験まで行う</td></tr>
</table>
<div class="note">本体の実行時依存はゼロである。<code>npm install</code> は TypeScript の型検査用であり、起動には不要。</div>

<h2 id="s3">3. 連携方式の設計</h2>

<h3 id="s3-1">3.1 A2A (Agent2Agent, 仕様 0.3.x)</h3>
<p>エージェントが自身の能力を Agent Card で公開し、JSON-RPC 2.0 でタスクを委譲し合うプロトコル。</p>
<table>
<tr><th>段階</th><th>実装</th><th>備考</th></tr>
<tr><td>発見</td><td><code>GET /.well-known/agent-card.json</code></td><td>取得失敗時は <code>agent.json</code> にフォールバック</td></tr>
<tr><td>依頼</td><td><code>message/send</code></td><td>TextPart + DataPart を送信。<code>metadata.skillId</code> でスキルを指定</td></tr>
<tr><td>逐次受信</td><td><code>message/stream</code> (SSE)</td><td><code>status-update</code> / <code>artifact-update</code> を受け取る</td></tr>
<tr><td>追跡</td><td><code>tasks/get</code></td><td>終了状態または <code>input-required</code> までポーリング</td></tr>
<tr><td>取消</td><td><code>tasks/cancel</code></td><td>終了済みは <code>-32002 TaskNotCancelable</code></td></tr>
<tr><td>結果取り出し</td><td>artifacts → status.message</td><td>本文は TextPart のみ、構造化値は DataPart から取得</td></tr>
</table>
<pre><code>{ "id":"a2a-demo", "kind":"a2a", "config": {
  "baseUrl":"http://127.0.0.1:4102", "timeoutMs":40000,
  "auth":{"type":"none"},
  "probe":{"skill":"risk-assess","text":"本番環境で一括削除を行う手順のリスクを評価してください"} } }</code></pre>
<div class="note">Agent Card の <code>skills</code> には JSON Schema が無いため、本システムは
<code>{text, data, taskId, contextId, stream}</code> という共通入力スキーマを合成して能力化する。
これにより A2A スキルも MCP ツールと同じ形で LLM に渡せる。</div>

<h3 id="s3-2">3.2 MCP (Model Context Protocol, 仕様 2025-06-18)</h3>
<p>LLM にツール・リソース・プロンプトを供給するプロトコル。本システムは 2 つのトランスポートに対応する。</p>
<table>
<tr><th>トランスポート</th><th>接続方法</th><th>特徴</th></tr>
<tr><td>stdio</td><td>子プロセスを起動し標準入出力を改行区切り JSON でやり取り</td><td>ローカル専用。プロセス寿命の管理が必要</td></tr>
<tr><td>Streamable HTTP</td><td><code>POST /mcp</code>。<code>Mcp-Session-Id</code> でセッションを維持</td><td>リモート可。応答は JSON または SSE</td></tr>
</table>
<p>接続手順は <code>initialize</code> による能力交渉 → <code>notifications/initialized</code> 通知 → 各種操作。
サーバが <code>capabilities</code> に含めていない機能（resources / prompts）は問い合わせ自体を行わない。</p>
<pre><code>// stdio
{ "transport":"stdio", "command":"node", "args":["samples/mcp-demo/server.ts"], "timeoutMs":30000 }
// Streamable HTTP
{ "transport":"streamable-http", "url":"http://127.0.0.1:4101/mcp", "timeoutMs":30000 }</code></pre>
<div class="note">ツールが返す <code>structuredContent</code> をステップ出力の <code>data</code> に取り出し、
後続の条件分岐にそのまま使えるようにしている。<code>isError</code> は例外ではなく結果として扱い、
呼び出し側（ステップ or エージェントループ）が扱い方を決める。</div>

<h3 id="s3-3">3.3 REST API</h3>
<table>
<tr><th>観点</th><th>実装</th></tr>
<tr><td>定義取り込み</td><td>OpenAPI 3.x の <code>paths</code> から operation を生成（path / query / requestBody を JSON Schema 化）</td></tr>
<tr><td>手動定義</td><td><code>config.operations[]</code> に method / path / query / body をテンプレート付きで記述</td></tr>
<tr><td>任意呼び出し</td><td><code>request</code> 能力で method / path / query / body を直接指定</td></tr>
<tr><td>認証</td><td>bearer / apiKey / basic / query。値は <code>tokenEnv</code> で環境変数から取得</td></tr>
<tr><td>再試行</td><td>5xx とネットワークエラーのみ。<code>config.retries</code> 回まで線形バックオフ</td></tr>
<tr><td>結果判定</td><td>4xx は <code>isError</code> として返し、ステップ側で失敗に変換</td></tr>
<tr><td>記録</td><td>リクエスト / レスポンスを全件保存。認証系ヘッダは <code>***</code> にマスク</td></tr>
</table>
<div class="warn">秘匿値を <code>config.auth.token</code> に直書きすると能力検証
<code>api.authRecorded</code> が不合格になる。<code>tokenEnv</code> による環境変数参照を使うこと。</div>

<h3 id="s3-4">3.4 LLM</h3>
<table>
<tr><th>プロバイダ</th><th>エンドポイント</th><th>用途</th></tr>
<tr><td><code>mock</code></td><td>ローカル（通信なし）</td><td>決定論的な擬似モデル。キー不要でツール選択ループを検証できる</td></tr>
<tr><td><code>ollama</code></td><td><code>POST /api/chat</code></td><td>完全ローカルの実モデル</td></tr>
<tr><td><code>openai</code></td><td><code>POST /v1/chat/completions</code></td><td>OpenAI / LM Studio / vLLM など互換エンドポイント</td></tr>
<tr><td><code>anthropic</code></td><td><code>POST /v1/messages</code></td><td>content block (tool_use / tool_result) を共通型へ相互変換</td></tr>
</table>
<p>プロバイダ差はすべて <code>ChatRequest</code> / <code>ChatResponse</code> に吸収され、
ツール呼び出しは <code>toolCalls[]</code>、使用量は <code>usage</code> に正規化される。</p>

<h2 id="s4">4. 能力の正規化</h2>
<p>4 種類の連携先はすべて <code>UnifiedCapability</code> という単一の語彙に写像される。
これがオーケストレーションと LLM ツール提供の共通基盤になる。</p>
<table>
<tr><th>連携先</th><th>取得元</th><th>能力種別</th><th>能力名の形</th></tr>
<tr><td>MCP</td><td><code>tools/list</code></td><td>tool</td><td>ツール名（例 <code>kb.search</code>）</td></tr>
<tr><td>MCP</td><td><code>resources/list</code></td><td>resource</td><td><code>resource:&lt;uri&gt;</code></td></tr>
<tr><td>MCP</td><td><code>prompts/list</code></td><td>prompt</td><td><code>prompt:&lt;名前&gt;</code></td></tr>
<tr><td>A2A</td><td>Agent Card の <code>skills</code></td><td>skill</td><td>スキル ID（＋汎用 <code>message</code>）</td></tr>
<tr><td>REST API</td><td>OpenAPI / 手動定義</td><td>operation</td><td>operationId（＋汎用 <code>request</code>）</td></tr>
<tr><td>LLM</td><td>プロバイダ</td><td>model</td><td><code>chat</code> と <code>model:&lt;名前&gt;</code></td></tr>
</table>
<p>LLM にツールとして渡す際は <code>&lt;connectorId&gt;__&lt;能力名&gt;</code> を
<code>^[a-zA-Z0-9_-]{1,64}$</code> に正規化する（64 文字超はハッシュ付与）。
LLM 自身（model）とリソースは自動ツール化の対象外。</p>

<h2 id="s5">5. オーケストレーション仕様</h2>
<h3>5.1 ステップ種別</h3>
<table>
<tr><th>種別</th><th>必須パラメータ</th><th>内容</th></tr>
<tr><td><code>llm</code></td><td>connector</td><td>テキスト生成。<code>responseFormat:"json"</code> で構造化出力</td></tr>
<tr><td><code>agent</code></td><td>connector</td><td>LLM + 連携先能力のツール利用ループ</td></tr>
<tr><td><code>mcp</code></td><td>connector, with.tool</td><td>MCP ツール / リソース / プロンプトの実行</td></tr>
<tr><td><code>a2a</code></td><td>connector, with.text</td><td>A2A スキルへのタスク委譲（<code>stream:true</code> で SSE）</td></tr>
<tr><td><code>api</code></td><td>connector, with.operation</td><td>REST operation の実行</td></tr>
<tr><td><code>capability</code></td><td>with.capability</td><td>能力 ID を直接指定する種別非依存の呼び出し</td></tr>
<tr><td><code>transform</code></td><td>with.value</td><td>テンプレートによる値の組み立て</td></tr>
<tr><td><code>branch</code></td><td>with.cases</td><td>条件分岐。<code>goto</code> で遷移、<code>__end__</code> で終了</td></tr>
<tr><td><code>parallel</code></td><td>with.branches</td><td>ブランチの並列実行。子ステップ出力は親から参照可</td></tr>
<tr><td><code>foreach</code></td><td>with.items, with.steps</td><td>反復。<code>maxConcurrency</code> で同時実行数を制御</td></tr>
<tr><td><code>workflow</code></td><td>with.workflow</td><td>サブワークフロー呼び出し（ネスト上限 3）</td></tr>
<tr><td><code>wait</code> / <code>assert</code></td><td>-</td><td>待機 / 条件検証</td></tr>
</table>

<h3>5.2 共通オプション</h3>
<table>
<tr><th>項目</th><th>内容</th></tr>
<tr><td><code>when</code></td><td>条件が偽ならステップを <code>skipped</code> として記録し後続を続行</td></tr>
<tr><td><code>retry</code></td><td><code>{max, delayMs, backoff}</code>。ステップ単位の再試行（コネクタ内リトライとは独立）</td></tr>
<tr><td><code>continueOnError</code></td><td>失敗を記録したうえで run を継続</td></tr>
<tr><td><code>timeoutMs</code></td><td>連携先呼び出しのタイムアウト</td></tr>
<tr><td><code>dependsOn</code></td><td><code>mode:"dag"</code> 時の先行ステップ。循環依存は実行前に検知</td></tr>
</table>

<h3>5.3 テンプレートと条件式</h3>
<pre><code>"\${{ input.category }}"                        入力値
"\${{ steps.fetch.output.data.items[0].sku }}"  前ステップ出力（配列添字可）
"\${{ steps.a.output.text | json }}"            パイプ
"\${{ vars.作成者 }}" / "\${{ run.id }}"        変数・実行メタ

steps.risk.output.data.score >= 0.7 && input.lang == 'ja'
steps.search.output.text contains 'MCP'
steps.report.output.data.本文 != ''</code></pre>
<p>文字列全体がちょうど 1 個のプレースホルダなら型を保った生値を返し、
前後に文字がある場合や複数ある場合は文字列化して連結する。
条件式は <code>eval</code> を使わない再帰下降パーサで評価し、日本語のプロパティ名にも対応する。
未設定の値は空文字と同一視するため、<code>x != ''</code> で「出力があるか」を判定できる。</p>

<h3>5.4 エージェントループ</h3>
<ol>
<li>選択条件に合う能力を集め、LLM のツール定義へ変換する</li>
<li>LLM に会話履歴とツール定義を渡す</li>
<li>ツール呼び出しが返れば、入力を JSON Schema で検証してから連携先を実行し、結果を <code>role:"tool"</code> で返す</li>
<li>ツール呼び出しが返らなくなるか、反復上限に達するまで 2〜3 を繰り返す</li>
<li>上限に達しても本文が空の場合は、ツール無しで最終回答を 1 回だけ求める</li>
</ol>
<p>各ツール呼び出しは run のサブステップとして記録され、モデルが渡した引数と連携先の応答が残る。</p>

<h2 id="s6">6. 記録仕様</h2>
<table>
<tr><th>テーブル</th><th>内容</th><th>主な用途</th></tr>
<tr><td><code>connectors</code></td><td>連携先の定義と疎通状態</td><td>接続先の管理</td></tr>
<tr><td><code>capabilities</code></td><td>探索で得た能力（入出力スキーマ込み）</td><td>ツール提供・カタログ</td></tr>
<tr><td><code>workflows</code></td><td>ワークフロー定義とバージョン</td><td>実行・外部公開</td></tr>
<tr><td><code>runs</code> / <code>run_steps</code></td><td>実行とステップの入出力・所要・トークン</td><td>結果の追跡</td></tr>
<tr><td><b><code>frames</code></b></td><td><b>JSON-RPC / HTTP の生フレーム</b>（protocol / transport / direction / method / payload / 所要）</td><td><b>監査・障害切り分け</b></td></tr>
<tr><td><code>probe_runs</code> / <code>probe_results</code></td><td>能力検証の結果と根拠</td><td>能力マトリクス</td></tr>
<tr><td><code>notes</code></td><td>人手で残す検証メモ</td><td>自動検証で拾えない知見</td></tr>
<tr><td><code>a2a_tasks</code></td><td>外部から受け付けた A2A タスク</td><td>受け側の追跡</td></tr>
</table>
<div class="note">フレームは run に紐づかない操作（疎通確認・能力探索）も記録する。
連携先を追加した直後に「どんなやり取りが行われたか」をそのまま確認できる。</div>

<h2 id="s7">7. 能力検証の設計</h2>
<p>「この連携先で何が出来るか」を人の判断に頼らず表にするため、検証項目（プローブ）を
連携先種別ごとに用意し、pass / fail / skip の 3 値で記録する。</p>
<table>
<tr><th>判定</th><th>意味</th></tr>
<tr><td>pass (○)</td><td>実際に実行して期待どおり動いた</td></tr>
<tr><td>fail (×)</td><td>実行したが期待と異なった、または失敗した</td></tr>
<tr><td>skip (－)</td><td>その連携先が当該機能を宣言していない、または検証に必要な前提が無い</td></tr>
</table>
<h3>7.1 検証項目一覧（${d.probeCount} 項目）</h3>
<div class="scroll">
<table>
<tr><th>対象</th><th>分類</th><th>ID</th><th>検証項目</th><th>確かめること</th></tr>
${d.probeRows}
</table>
</div>

<h2 id="s8">8. 外部公開仕様</h2>
<p>登録済みワークフローは、追加の記述なしに A2A スキルおよび MCP ツールとして公開される。</p>
<table>
<tr><th>経路</th><th>エンドポイント</th><th>提供内容</th></tr>
<tr><td>A2A Agent Card</td><td><code>${esc(d.overview.endpoints.a2aAgentCard)}</code></td><td>全ワークフローを skills として列挙</td></tr>
<tr><td>A2A JSON-RPC</td><td><code>${esc(d.overview.endpoints.a2aRpc)}</code></td><td><code>message/send</code> / <code>message/stream</code> / <code>tasks/get</code> / <code>tasks/cancel</code></td></tr>
<tr><td>MCP</td><td><code>${esc(d.overview.endpoints.mcp)}</code></td><td><code>run_*</code>（ワークフロー）、<code>lab_list_capabilities</code>、<code>lab_invoke_capability</code>、<code>lab_verification_matrix</code>、実行記録リソース</td></tr>
<tr><td>REST</td><td><code>POST /api/workflows/{id}/run</code></td><td>任意システムからの実行</td></tr>
</table>
<p>A2A のメッセージからワークフロー入力への写像は次の順で決まる。
①DataPart があればそれを入力とする ②<code>text</code> などの本文らしい項目があればそこへ本文を入れる
③文字列項目が 1 つだけで既定値が無ければそこへ入れる ④それ以外は推測せずスキーマの既定値に委ねる。</p>

<h2 id="s9">9. 登録済み連携先と能力</h2>
<h3>9.1 連携先</h3>
<table>
<tr><th>種別</th><th>ID</th><th>名称</th><th>状態</th><th>能力数</th><th>内容</th></tr>
${d.connectorRows}
</table>
<h3>9.2 ワークフロー</h3>
<div class="scroll">
<table>
<tr><th>ID</th><th>名称</th><th>モード</th><th>ステップ</th><th>使用プロトコル</th><th>内容</th></tr>
${d.workflowRows}
</table>
</div>
<h3>9.3 能力カタログ（${d.capabilityCount} 件）</h3>
<div class="scroll">
<table>
<tr><th>連携先種別</th><th>連携先</th><th>種類</th><th>名称</th><th>説明</th></tr>
${d.capabilityRows}
</table>
</div>

<h2 id="s10">10. 検証結果 (実測)</h2>
<div class="kpi">
  <div><div class="l">合格</div><div class="v" style="color:var(--ok)">${d.counts.pass}</div></div>
  <div><div class="l">不合格</div><div class="v" style="color:${d.counts.fail ? 'var(--ng)' : 'inherit'}">${d.counts.fail}</div></div>
  <div><div class="l">対象外</div><div class="v" style="color:var(--dim)">${d.counts.skip}</div></div>
</div>
<div class="scroll">
<table>
<tr><th>分類</th><th>検証項目</th>${d.columns.map(([id, kind]) => `<th><span class="tag ${esc(kind)}">${esc(String(kind).toUpperCase())}</span><br><code style="font-size:11px">${esc(id)}</code></th>`).join('')}</tr>
${d.matrixRows}
</table>
</div>
<p style="font-size:13px;color:var(--dim)">○ = 合格 / × = 不合格 / － = 対象外。セルにカーソルを合わせると判定理由が表示される。</p>

<h2 id="s11">11. 画面仕様</h2>
<table>
<tr><th>画面</th><th>目的</th><th>主な操作</th></tr>
<tr><td>ダッシュボード</td><td>全体状況の把握</td><td>疎通確認 + 能力再取得、直近実行への遷移</td></tr>
<tr><td>連携先</td><td>接続先の管理</td><td>追加・疎通確認・能力再取得・有効/無効・能力の単発実行</td></tr>
<tr><td>能力カタログ</td><td>使える操作の一覧</td><td>種別・キーワードでの絞り込み、入力スキーマの確認</td></tr>
<tr><td>ワークフロー</td><td>組み立てと実行</td><td>定義の編集・保存、入力を与えて実行（進行状況を SSE 表示）</td></tr>
<tr><td>エージェント試行</td><td>モデルの判断の確認</td><td>渡すツール種別の選択、依頼文の投入、ツール選択履歴の確認</td></tr>
<tr><td>実行記録</td><td>事後の追跡</td><td>ステップの入出力、プロトコル別フレームの展開</td></tr>
<tr><td>能力検証</td><td>出来ることの棚卸し</td><td>検証実行、マトリクス表示、判定理由の確認、Markdown 出力</td></tr>
<tr><td>検証メモ</td><td>知見の蓄積</td><td>判定（実現可能 / 条件付き / 実現不可）付きのメモ登録</td></tr>
</table>

<h2 id="s12">12. 運用手順</h2>
<h3>12.1 起動と停止</h3>
<p>プロジェクト直下のバッチをダブルクリック、またはコマンドプロンプト（管理者として実行）から実行する。
管理者権限は必須ではないが、管理者で起動してもカレントディレクトリが <code>System32</code> にならないよう作ってある。</p>
<pre><code>start-lab.bat      デモ連携先 + 本体を起動し、疎通確認と能力取得まで行ってブラウザを開く
status-lab.bat     稼働状況と連携先・能力・実行回数の要約を表示
stop-lab.bat       4100〜4103 で待ち受けているプロセスを停止

# PowerShell 版も同等
.\\tools\\lab.ps1 start | status | stop | restart</code></pre>
<p>サーバーは起動ウィンドウのコンソールから切り離して (ウィンドウ無しで) 起動するため、
起動画面を <code>Ctrl+C</code> や <code>[×]</code> で閉じても停止しない。
ログは <code>data\\server.log</code> / <code>data\\samples.log</code>、起動処理の経過は <code>data\\launcher.log</code>
(同内容が <code>%TEMP%\\ai-lab-launcher.log</code> にも出力される) に残る。</p>
<h3>12.2 検証の流れ</h3>
<ol>
<li>ダッシュボードで「疎通確認 + 能力再取得」</li>
<li>能力検証で「検証を実行」→ マトリクスを確認</li>
<li>不合格項目は判定理由と実行記録のフレームで原因を切り分ける</li>
<li>自動判定で拾えない事項は検証メモに残す</li>
<li><code>GET /api/report</code> で Markdown レポートを出力して共有する</li>
</ol>
<h3>12.3 連携先の追加</h3>
<p>連携先画面の「+ 連携先を追加」から種別を選ぶと雛形が入る。登録後に「疎通確認」「能力を再取得」を実行すれば、
その連携先の能力が能力カタログとエージェント試行のツール一覧に即座に現れる。</p>

<h2 id="s13">13. 制約と今後</h2>
<table>
<tr><th>項目</th><th>現状</th></tr>
<tr><td>MCP サーバ起点の要求</td><td><code>sampling/createMessage</code> / <code>roots/list</code> / elicitation は未対応（<code>-32601</code> を返す）</td></tr>
<tr><td>A2A プッシュ通知</td><td><code>tasks/pushNotificationConfig/*</code> は未対応（<code>-32003</code> を返す）</td></tr>
<tr><td>認証</td><td>Bearer / API キー / Basic のみ。OAuth 2.0 のフローは未実装</td></tr>
<tr><td>擬似モデル</td><td>キーワード一致による決定論的なツール選択。判断の質の評価には実モデルへの切り替えが必要</td></tr>
<tr><td>秘匿値</td><td>記録時はマスクされるが <code>config</code> 自体は平文保存。<code>tokenEnv</code> 運用が前提</td></tr>
<tr><td>同時実行</td><td>単一プロセス。多数の run を並行させる負荷試験は範囲外</td></tr>
</table>

<h2 id="s14">14. 参照仕様</h2>
<table>
<tr><th>対象</th><th>参照先</th></tr>
<tr><td>A2A プロトコル</td><td><a href="https://a2a-protocol.org/latest/specification/" target="_blank" rel="noopener">https://a2a-protocol.org/latest/specification/</a></td></tr>
<tr><td>Model Context Protocol</td><td><a href="https://modelcontextprotocol.io/specification/2025-06-18" target="_blank" rel="noopener">https://modelcontextprotocol.io/specification/2025-06-18</a></td></tr>
<tr><td>JSON-RPC 2.0</td><td><a href="https://www.jsonrpc.org/specification" target="_blank" rel="noopener">https://www.jsonrpc.org/specification</a></td></tr>
<tr><td>OpenAPI 3.1</td><td><a href="https://spec.openapis.org/oas/v3.1.0" target="_blank" rel="noopener">https://spec.openapis.org/oas/v3.1.0</a></td></tr>
<tr><td>Server-Sent Events</td><td><a href="https://html.spec.whatwg.org/multipage/server-sent-events.html" target="_blank" rel="noopener">https://html.spec.whatwg.org/multipage/server-sent-events.html</a></td></tr>
<tr><td>Node.js SQLite</td><td><a href="https://nodejs.org/api/sqlite.html" target="_blank" rel="noopener">https://nodejs.org/api/sqlite.html</a></td></tr>
</table>
<div class="note">仕様は改訂されるため、実装側の追随状況は能力検証（第 10 章）の実測結果で確認すること。
本書の検証結果は生成時点のものである。</div>

<footer>
AI連携オーケストレーション検証ラボ 設計書 / 生成 ${esc(now)} /
本書は <code>node tools/gen-docs.ts</code> で稼働中システムから再生成できる。
</footer>

</main>
</div>
</body>
</html>`;
}

await main();
