-- ai-orchestration-lab データストア (node:sqlite)
-- 「何が出来るか」を記録するため、実行結果だけでなくプロトコルの生フレームまで保存する。

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- 連携先 (LLM / MCP サーバ / A2A エージェント / REST API)
CREATE TABLE IF NOT EXISTS connectors (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('llm','mcp','a2a','api')),
  enabled         INTEGER NOT NULL DEFAULT 1,
  config_json     TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  last_status     TEXT NOT NULL DEFAULT 'unknown',
  last_error      TEXT,
  last_checked_at TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

-- 連携先から発見した能力 (MCP tool / A2A skill / API operation / LLM model)
CREATE TABLE IF NOT EXISTS capabilities (
  id            TEXT PRIMARY KEY,
  connector_id  TEXT NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,          -- tool | resource | prompt | skill | operation | model
  name          TEXT NOT NULL,
  title         TEXT NOT NULL DEFAULT '',
  description   TEXT NOT NULL DEFAULT '',
  input_schema  TEXT,
  output_schema TEXT,
  meta_json     TEXT,
  discovered_at TEXT NOT NULL,
  UNIQUE (connector_id, kind, name)
);
CREATE INDEX IF NOT EXISTS ix_cap_connector ON capabilities(connector_id);

-- ワークフロー定義
CREATE TABLE IF NOT EXISTS workflows (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  definition_json TEXT NOT NULL,
  version         INTEGER NOT NULL DEFAULT 1,
  source          TEXT NOT NULL DEFAULT 'ui',   -- ui | file | api
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

-- 実行 (run)
CREATE TABLE IF NOT EXISTS runs (
  id            TEXT PRIMARY KEY,
  workflow_id   TEXT,
  workflow_name TEXT NOT NULL,
  status        TEXT NOT NULL,          -- running | succeeded | failed | canceled
  trigger       TEXT NOT NULL DEFAULT 'manual', -- manual | api | a2a | mcp | schedule
  input_json    TEXT,
  output_json   TEXT,
  error_json    TEXT,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  duration_ms   INTEGER,
  step_count    INTEGER NOT NULL DEFAULT 0,
  token_in      INTEGER NOT NULL DEFAULT 0,
  token_out     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_runs_started ON runs(started_at DESC);

-- 実行の 1 ステップ
CREATE TABLE IF NOT EXISTS run_steps (
  id           TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq          INTEGER NOT NULL,
  step_id      TEXT NOT NULL,
  step_type    TEXT NOT NULL,
  connector_id TEXT,
  status       TEXT NOT NULL,           -- running | succeeded | failed | skipped
  attempt      INTEGER NOT NULL DEFAULT 1,
  input_json   TEXT,
  output_json  TEXT,
  error_json   TEXT,
  token_in     INTEGER NOT NULL DEFAULT 0,
  token_out    INTEGER NOT NULL DEFAULT 0,
  started_at   TEXT NOT NULL,
  finished_at  TEXT,
  duration_ms  INTEGER
);
CREATE INDEX IF NOT EXISTS ix_steps_run ON run_steps(run_id, seq);

-- プロトコル生フレーム (検証の中核)
CREATE TABLE IF NOT EXISTS frames (
  id           TEXT PRIMARY KEY,
  run_id       TEXT,
  run_step_id  TEXT,
  connector_id TEXT,
  protocol     TEXT NOT NULL,           -- mcp | a2a | http | llm
  transport    TEXT NOT NULL DEFAULT '',-- stdio | streamable-http | http | sse
  direction    TEXT NOT NULL,           -- out | in
  method       TEXT NOT NULL DEFAULT '',
  summary      TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  duration_ms  INTEGER,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_frames_run ON frames(run_id, created_at);
CREATE INDEX IF NOT EXISTS ix_frames_conn ON frames(connector_id, created_at DESC);

-- 能力検証 (プローブ) の実行
CREATE TABLE IF NOT EXISTS probe_runs (
  id           TEXT PRIMARY KEY,
  target       TEXT NOT NULL DEFAULT 'all',
  started_at   TEXT NOT NULL,
  finished_at  TEXT,
  passed       INTEGER NOT NULL DEFAULT 0,
  failed       INTEGER NOT NULL DEFAULT 0,
  skipped      INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT
);

CREATE TABLE IF NOT EXISTS probe_results (
  id           TEXT PRIMARY KEY,
  probe_run_id TEXT NOT NULL REFERENCES probe_runs(id) ON DELETE CASCADE,
  connector_id TEXT,
  connector_kind TEXT NOT NULL DEFAULT '',
  probe_id     TEXT NOT NULL,
  category     TEXT NOT NULL,
  title        TEXT NOT NULL,
  status       TEXT NOT NULL,           -- pass | fail | skip
  detail       TEXT NOT NULL DEFAULT '',
  evidence_json TEXT,
  duration_ms  INTEGER,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_probe_results_run ON probe_results(probe_run_id);

-- 検証メモ (「どのような事が出来るのか」の知見を人手で残す)
CREATE TABLE IF NOT EXISTS notes (
  id           TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL DEFAULT 'general', -- general | connector | run | workflow | probe
  subject_id   TEXT,
  title        TEXT NOT NULL,
  body         TEXT NOT NULL DEFAULT '',
  tags         TEXT NOT NULL DEFAULT '',
  verdict      TEXT NOT NULL DEFAULT 'info',    -- info | works | limited | unsupported
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_notes_subject ON notes(subject_type, subject_id);

-- A2A サーバとして受け付けたタスク (本システムを外部からエージェントとして呼ぶ場合)
CREATE TABLE IF NOT EXISTS a2a_tasks (
  id            TEXT PRIMARY KEY,
  context_id    TEXT NOT NULL,
  state         TEXT NOT NULL,
  run_id        TEXT,
  skill_id      TEXT,
  history_json  TEXT NOT NULL DEFAULT '[]',
  artifacts_json TEXT NOT NULL DEFAULT '[]',
  status_json   TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
