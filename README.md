# AI連携オーケストレーション検証ラボ (ai-orchestration-lab)

LLM・AIエージェントと連携し、**①A2A ②MCPサーバ ③REST API** の 3 方式をひとつのワークフローとして
オーケストレーションできるローカル環境です。
「どのような連携が出来るのか」を実際に動かして確かめ、**プロトコルの生フレームまで記録**して残すことを目的にしています。

- 外部サービス・API キー無しで全機能が動きます（同梱のデモ連携先とローカル擬似モデルを使用）
- 本体はバックエンドの依存ライブラリがゼロ（Node.js 24 の標準機能のみ：`node:sqlite` / `node:http` / TypeScript 直接実行）
- 本システム自体も **A2A エージェント** および **MCP サーバ** として外部へ公開されます（連携の受け側も検証可能）

---

## 1. 動かす

### 必要環境
- Node.js 24 以上（`node:sqlite` と TypeScript の直接実行を使用）
- Windows / macOS / Linux（動作確認は Windows 11 + Node.js 24.18）

### 起動（Windows／いちばん簡単）

プロジェクト直下のバッチをダブルクリック、または**コマンドプロンプト（管理者として実行）**から実行します。

```bat
"C:\Users\HideoA\Desktop\Calude\ai-orchestration-lab\start-lab.bat"
```

| バッチ | 動作 |
|---|---|
| `start-lab.bat` | 既存プロセスを止め、デモ連携先 3 種と本体を起動 → 疎通確認と能力取得 → ブラウザを開く |
| `stop-lab.bat` | 4100〜4103 で待ち受けているプロセスを停止 |
| `status-lab.bat` | 稼働状況と、連携先・能力・実行回数の要約を表示 |

デスクトップにショートカットも作成済みです（`AI連携ラボ 起動` / `停止` / `状態確認`）。
3 本とも**「管理者として実行」フラグ付き**なので、クリックすると UAC の確認が出ます。

```powershell
.\tools\make-shortcuts.ps1 -AsAdmin   # 管理者フラグ付きで作成 (現在の設定)
.\tools\make-shortcuts.ps1            # フラグなし (UAC 確認なし) で作り直す
.\tools\make-shortcuts.ps1 -Remove    # 削除
```

- 管理者権限は**動作上は必須ではありません**（127.0.0.1 のみで待ち受けるため）。管理者で実行しても
  カレントディレクトリが `System32` にならないよう作ってあるので、そのまま動きます
- 管理者で起動すると node プロセスも昇格するため、**停止も管理者側から行ってください**
  （`AI連携ラボ 停止` ショートカット、または管理者のコマンドプロンプトで `stop-lab.bat`）。
  非管理者の `tools\lab.ps1 stop` では止められません
- ブラウザは `explorer.exe` 経由で開くので、管理者起動でもブラウザは通常権限のまま立ち上がります
- サーバーは起動ウィンドウから**切り離して（ウィンドウ無しで）**起動します。
  起動画面は `Ctrl+C` でも `[×]` でも閉じて構いません。サーバーは止まりません
- ログは `data\server.log` / `data\samples.log`、起動処理そのものの経過は `data\launcher.log` に出ます
  （`launcher.log` は `%TEMP%\ai-lab-launcher.log` にも同じ内容が出るので、起動に失敗したときの切り分けに使えます）
- PowerShell 版 `tools\lab.ps1 start|stop|restart|status` も同じ操作ができます

### 起動（手動・OS 共通）

```bash
npm install                 # 開発依存（TypeScript 型定義）だけ。本体の実行には不要
node samples/launch-all.ts  # デモ連携先 3 種を起動（別ターミナル）
node server/src/index.ts    # 本体を起動
```

ブラウザで <http://127.0.0.1:4100> を開きます。

### Web UI を作り直す場合

```bash
npm --prefix web install
npm --prefix web run build   # web/dist が本体から配信される
npm --prefix web run dev     # 開発サーバ (http://127.0.0.1:4200、API は 4100 へプロキシ)
```

### 使用ポート

| ポート | 役割 |
|---|---|
| 4100 | 本体（Web UI / 管理 API / A2A サーバ / MCP サーバ） |
| 4101 | デモ MCP サーバ（Streamable HTTP） |
| 4102 | デモ A2A エージェント |
| 4103 | デモ REST API（在庫・受注、OpenAPI 付き） |

デモ MCP サーバの stdio 版はポートを使わず、本体が必要時に子プロセスとして起動します。

---

## 2. 最初にやること

1. ダッシュボードの **「疎通確認 + 能力再取得」** を押す
   → 全連携先へ接続し、MCP の `tools/list`、A2A の Agent Card、OpenAPI から能力を取り込みます
2. **能力検証** タブで **「検証を実行」**
   → 47 項目前後の検証が走り、「何が出来て何が出来ないか」が ○ / × / － の表になります
3. **ワークフロー** タブで同梱の 6 本を実行
   → ステップの進行が SSE で流れ、結果と実行記録が残ります
4. **実行記録** タブで JSON-RPC / HTTP の生フレームを確認
5. **エージェント試行** タブで、LLM に全連携先の能力を渡して自律的に選ばせる挙動を確認

---

## 3. 何が確かめられるか

### ① A2A（Agent2Agent, 仕様 0.3.x）

| 観点 | 実装 |
|---|---|
| エージェント発見 | `/.well-known/agent-card.json` の取得（`agent.json` にフォールバック） |
| タスク依頼 | `message/send`（JSON-RPC 2.0 over HTTP） |
| ストリーミング | `message/stream`（SSE, `status-update` / `artifact-update`） |
| 状態追跡 | `tasks/get` によるポーリング、状態遷移 `submitted → working → completed` |
| 取消 | `tasks/cancel`（終了済みは `-32002` で拒否） |
| マルチターン | `input-required` を受けて同一 `taskId` で継続送信 |
| 構造化結果 | `DataPart` による JSON 受け取り（後段の分岐条件に使用） |
| エラー仕様 | `-32001 TaskNotFound` 等の A2A 拡張コード |
| **受け側** | 本システムの登録ワークフローを A2A スキルとして公開（`/a2a`） |

### ② MCP（Model Context Protocol, 仕様 2025-06-18）

| 観点 | 実装 |
|---|---|
| トランスポート | **stdio**（子プロセス）と **Streamable HTTP**（`Mcp-Session-Id` 対応）の両方 |
| ハンドシェイク | `initialize` → `notifications/initialized`、能力交渉とプロトコル版の確定 |
| ツール | `tools/list` / `tools/call`、`structuredContent` の取り出し、`isError` の伝播 |
| リソース | `resources/list` / `resources/read` |
| プロンプト | `prompts/list` / `prompts/get` |
| 死活 | `ping`、タイムアウト制御 |
| **受け側** | 本システムを MCP サーバとして公開（`/mcp`）。ワークフローがツールとして見える |

### ③ REST API

| 観点 | 実装 |
|---|---|
| 定義取り込み | OpenAPI 3.x から operation を自動生成（パス/クエリ/ボディのスキーマ込み） |
| 認証 | bearer / apiKey / basic / query、値は環境変数（`tokenEnv`）から取得 |
| 記録 | 通信内容を全件記録。`Authorization` 等は `***` にマスク |
| 異常系 | 4xx はステップ失敗として伝播、5xx は指数バックオフで再試行 |
| 検証 | 入力を JSON Schema で事前検証してから送信 |

### ④ オーケストレーション

| ステップ種別 | 用途 |
|---|---|
| `llm` | LLM へのテキスト生成（JSON 出力指定可） |
| `agent` | LLM + 全連携先の能力によるツール利用ループ |
| `mcp` / `a2a` / `api` | 各プロトコルの直接呼び出し |
| `capability` | 能力 ID を指定した種別非依存の呼び出し |
| `transform` | テンプレートによる値の組み立て |
| `branch` | 条件分岐（`goto` / `__end__`） |
| `parallel` | 並列ブランチ |
| `foreach` | 反復（同時実行数の制御あり） |
| `workflow` | サブワークフロー呼び出し |
| `wait` / `assert` | 待機 / 検証 |

実行モードは **`sequential`（逐次 + 分岐）** と **`dag`（`dependsOn` による依存解決 + 並列）** の 2 種類。
各ステップに `when`（条件スキップ）、`retry`（再試行とバックオフ）、`continueOnError`（部分失敗の許容）、
`timeoutMs` を指定できます。

---

## 4. 同梱ワークフロー

| ファイル | 内容 |
|---|---|
| `workflows/01-mcp-basic.json` | MCP ツールを stdio / HTTP の両トランスポートで呼び比べ、検索結果で分岐 |
| `workflows/02-api-openapi.json` | OpenAPI 取り込み → foreach で在庫照会 → 在庫不足（409）を記録して継続 |
| `workflows/03-a2a-delegation.json` | A2A へ翻訳・要約を並列委譲 → リスク評価 → スコアで 3 分岐 → 高リスク時はストリーミング生成 |
| `workflows/04-agent-tooluse.json` | LLM に MCP / A2A / API の全能力を渡し、モデル自身に選ばせる |
| `workflows/05-cross-protocol.json` | MCP + REST を並列取得 → LLM 統合 → A2A リスク評価 → 分岐 → レポート組み立て |
| `workflows/06-dag-parallel.json` | `dependsOn` による DAG 実行 |

`workflows/*.json` は起動時に自動で取り込まれます（UI の「workflows/ を再読込」でも可）。

### テンプレート記法

```
"${{ input.category }}"                      入力値
"${{ steps.fetch.output.data.items[0].sku }}" 前ステップの出力
"${{ steps.a.output.text | json }}"           パイプ（json/pretty/upper/length/join/default/number ほか）
"${{ vars.作成者 }}" / "${{ run.id }}"        変数・実行メタ情報
```

条件式（`when` / `branch` / `assert`）は `eval` を使わない専用パーサで評価します。

```
steps.risk.output.data.score >= 0.7 && input.lang == 'ja'
steps.search.output.text contains 'MCP'
steps.report.output.data.本文 != ''
```

---

## 5. 本システムを外部から呼ぶ

| 経路 | エンドポイント |
|---|---|
| A2A Agent Card | `http://127.0.0.1:4100/.well-known/agent-card.json` |
| A2A JSON-RPC | `POST http://127.0.0.1:4100/a2a`（`message/send` / `message/stream` / `tasks/get` / `tasks/cancel`） |
| MCP (Streamable HTTP) | `POST http://127.0.0.1:4100/mcp` |
| REST | `POST http://127.0.0.1:4100/api/workflows/{id}/run` |

### 例：A2A でワークフローを実行する

```bash
curl -X POST http://127.0.0.1:4100/a2a -H "content-type: application/json" -d '{
  "jsonrpc":"2.0","id":1,"method":"message/send",
  "params":{"message":{"kind":"message","role":"user","messageId":"m1",
    "parts":[{"kind":"text","text":"レポート作成"},
             {"kind":"data","data":{"topic":"在庫連携の自動化","category":"parts"}}],
    "metadata":{"skillId":"cross-protocol-report"}}}}'
```

### 例：MCP クライアント（Claude Desktop 等）から使う

```json
{
  "mcpServers": {
    "ai-orchestration-lab": { "url": "http://127.0.0.1:4100/mcp" }
  }
}
```

`run_*`（各ワークフロー）のほか、`lab_list_capabilities` / `lab_invoke_capability` /
`lab_verification_matrix` が使えます。

---

## 6. 実モデル・実サービスへの切り替え

初期状態の LLM は API キー不要の擬似モデル `llm-local`（決定論的にツールを選び、結果を要約する）です。
実モデルへ切り替えるには、連携先画面で該当コネクタを有効化します。

| コネクタ | 必要な準備 |
|---|---|
| `llm-ollama` | `ollama serve` を起動し、`config.model` を手元のモデル名に合わせる |
| `llm-openai` | 環境変数 `OPENAI_API_KEY` を設定（LM Studio / vLLM は `baseUrl` を変更して同じコネクタで利用可） |
| `llm-anthropic` | 環境変数 `ANTHROPIC_API_KEY` を設定 |

外部の MCP サーバ・A2A エージェント・REST API も連携先画面から追加できます。
例：MCP（stdio）なら `{"transport":"stdio","command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","C:/tmp"]}`。

**秘匿値は `config` に直書きせず `tokenEnv` で環境変数名を指定してください。**
直書きした場合は能力検証 `api.authRecorded` が不合格になります（記録時のマスクは直書きでも行われます）。

---

## 7. 構成

```
ai-orchestration-lab/
├─ server/src/
│  ├─ connectors/        連携先の実装（mcp / a2a / api / llm）を UnifiedCapability に正規化
│  ├─ core/              レジストリ・オーケストレーションエンジン・エージェントループ・記録
│  ├─ expose/            本システムを A2A / MCP として公開する側
│  ├─ probes/            能力検証（何が出来るかの自動判定）
│  ├─ api/               管理 REST API・Markdown レポート生成
│  ├─ db/                node:sqlite のスキーマと初期データ
│  └─ util/              JSON-RPC・SSE・テンプレート・JSON Schema・HTTP ルータ
├─ samples/              ローカル検証用のデモ連携先（MCP / A2A / REST API）
├─ web/                  React 19 + Vite の管理 UI
├─ workflows/            ワークフロー定義（JSON）
├─ tests/                テスト 116 件
├─ start-lab.bat         起動（管理者として実行にも対応）
├─ stop-lab.bat          停止
├─ status-lab.bat        稼働状況の確認
└─ tools/                lab.ps1（PowerShell 版）・verify-all.ts・gen-docs.ts
```

### データの持ち方

`data/lab.db`（SQLite）に以下を保存します。

| テーブル | 内容 |
|---|---|
| `connectors` / `capabilities` | 連携先と、そこから取得した能力 |
| `workflows` | ワークフロー定義 |
| `runs` / `run_steps` | 実行とステップの入出力・所要時間・トークン |
| **`frames`** | **JSON-RPC / HTTP の生フレーム（送受信の向き・トランスポート・所要時間つき）** |
| `probe_runs` / `probe_results` | 能力検証の結果 |
| `notes` | 人手で残す検証メモ |
| `a2a_tasks` | 外部から A2A 経由で受け付けたタスク |

---

## 8. テスト

```bash
npm test
```

| ファイル | 内容 |
|---|---|
| `tests/template.test.ts` | テンプレート・条件式（`eval` 不使用の検証を含む） |
| `tests/schema.test.ts` | JSON Schema 検証、JSON-RPC 行分割、SSE パーサ |
| `tests/connectors.test.ts` | MCP(stdio/HTTP) / A2A / REST / LLM の各コネクタをデモ連携先に対して実行 |
| `tests/engine.test.ts` | 制御構造・異常系・プロトコル横断・エージェントループ |
| `tests/integration.test.ts` | 本体を起動し、管理 API・A2A 公開・MCP 公開・能力検証・レポートを通しで確認 |

実行結果（2026-09-22 時点）: **116 件 / 全件成功**、能力検証 **47 合格 / 0 不合格 / 1 対象外**
（対象外はデモ API が認証なしのため `api.authRecorded` が該当しない、というもの）。

---

## 9. 管理 API 一覧（抜粋）

| メソッド | パス | 用途 |
|---|---|---|
| GET | `/api/overview` | ダッシュボード用の集計 |
| GET/POST | `/api/connectors` | 連携先の一覧・登録 |
| POST | `/api/connectors/{id}/health` | 疎通確認 |
| POST | `/api/connectors/{id}/discover` | 能力の再取得 |
| POST | `/api/connectors/{id}/invoke` | 能力を 1 件だけ実行 |
| GET | `/api/capabilities` | 能力カタログ |
| GET/POST | `/api/workflows` | ワークフローの一覧・保存 |
| POST | `/api/workflows/{id}/run` | 実行 |
| POST | `/api/workflows/{id}/stream` | 実行（SSE で進行状況を配信） |
| POST | `/api/workflows/run-adhoc` | 保存せずその場で実行 |
| GET | `/api/runs` / `/api/runs/{id}` | 実行記録 |
| GET | `/api/frames` | プロトコルフレームの検索 |
| POST | `/api/probes/run` / `/api/probes/stream` | 能力検証の実行 |
| GET | `/api/probes/matrix` | 能力マトリクス |
| POST | `/api/agent/run` | エージェントループの単発実行 |
| GET | `/api/report` | Markdown 形式の検証レポート |
| GET | `/api/export` | 全データの JSON エクスポート |

---

## 10. 既知の制約

- MCP のサーバ起点リクエスト（`sampling/createMessage`、`roots/list`、elicitation）は未対応で、`-32601` を返します
- A2A のプッシュ通知（`tasks/pushNotificationConfig/*`）は未対応で、`-32003` を返します
- 認証は Bearer / API キー / Basic のみ。OAuth 2.0 のフローは未実装です
- 擬似モデル `llm-local` はキーワード一致でツールを選ぶ決定論的な実装で、実モデルの判断能力とは異なります
  （オーケストレーション経路の検証用。連携の質を評価する際は実モデルへ切り替えてください）
- 認証情報のマスクは記録時（`frames` / API 応答）に行われ、`config` 自体は DB に平文で保存されます。
  秘匿値は `tokenEnv` で環境変数から読む運用を前提にしています
