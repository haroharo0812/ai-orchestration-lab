import { all, one, run as dbRun, toJson, fromJson } from '../db/db.ts';
import { nowIso, uid } from '../util/ids.ts';
import { describeError } from '../util/errors.ts';
import type { FrameInput, Trace } from '../connectors/types.ts';

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'canceled';
export type StepStatus = 'running' | 'succeeded' | 'failed' | 'skipped';

export interface FrameRow {
  id: string; run_id: string | null; run_step_id: string | null; connector_id: string | null;
  protocol: string; transport: string; direction: string; method: string; summary: string;
  payload_json: string; duration_ms: number | null; created_at: string;
}

/** フレーム 1 件を保存する。run に紐づかない探索・疎通確認も記録対象。 */
export function recordFrame(f: FrameInput & { runId?: string; runStepId?: string }): string {
  const id = uid('frm');
  dbRun(
    `INSERT INTO frames (id, run_id, run_step_id, connector_id, protocol, transport, direction, method, summary, payload_json, duration_ms, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, f.runId ?? null, f.runStepId ?? null, f.connectorId ?? null,
    f.protocol, f.transport ?? '', f.direction, f.method ?? '', f.summary ?? '',
    toJson(f.payload) ?? '{}', f.durationMs ?? null, nowIso(),
  );
  return id;
}

/** 特定の run / step に紐づく Trace を作る。 */
export function traceFor(runId?: string, runStepId?: string): Trace {
  return {
    runId, runStepId,
    emit: (f) => { recordFrame({ ...f, runId, runStepId }); },
  };
}

/** run に紐づかない、コネクタ単体の操作用 Trace。 */
export function standaloneTrace(): Trace {
  return { emit: (f) => { recordFrame(f); } };
}

export interface StepRecordInput {
  stepId: string;
  stepType: string;
  connectorId?: string | null;
  input?: unknown;
  attempt?: number;
}

export class StepRecorder {
  readonly id: string;
  readonly trace: Trace;
  private startedAt = Date.now();
  private finished = false;

  readonly seq: number;
  private readonly runId: string;
  private readonly info: StepRecordInput;

  constructor(runId: string, seq: number, info: StepRecordInput) {
    this.runId = runId;
    this.seq = seq;
    this.info = info;
    this.id = uid('stp');
    dbRun(
      `INSERT INTO run_steps (id, run_id, seq, step_id, step_type, connector_id, status, attempt, input_json, started_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      this.id, runId, seq, info.stepId, info.stepType, info.connectorId ?? null,
      'running', info.attempt ?? 1, toJson(info.input), nowIso(),
    );
    this.trace = traceFor(runId, this.id);
  }

  succeed(output: unknown, usage?: { inputTokens?: number; outputTokens?: number }): void {
    this.close('succeeded', output, null, usage);
  }

  fail(error: unknown): void {
    this.close('failed', null, error, undefined);
  }

  skip(reason: string): void {
    this.close('skipped', { skipped: true, reason }, null, undefined);
  }

  private close(status: StepStatus, output: unknown, error: unknown, usage?: { inputTokens?: number; outputTokens?: number }): void {
    if (this.finished) return;
    this.finished = true;
    const durationMs = Date.now() - this.startedAt;
    const err = error === null || error === undefined ? null : describeError(error);
    dbRun(
      `UPDATE run_steps SET status=?, output_json=?, error_json=?, token_in=?, token_out=?, finished_at=?, duration_ms=? WHERE id=?`,
      status, toJson(output), toJson(err), usage?.inputTokens ?? 0, usage?.outputTokens ?? 0, nowIso(), durationMs, this.id,
    );
  }
}

export class RunRecorder {
  readonly id: string;
  private seq = 0;
  private tokenIn = 0;
  private tokenOut = 0;
  private startedAt = Date.now();

  private constructor(id: string) { this.id = id; }

  static start(info: { workflowId?: string | null; workflowName: string; input?: unknown; trigger?: string }): RunRecorder {
    const id = uid('run');
    dbRun(
      `INSERT INTO runs (id, workflow_id, workflow_name, status, trigger, input_json, started_at)
       VALUES (?,?,?,?,?,?,?)`,
      id, info.workflowId ?? null, info.workflowName, 'running', info.trigger ?? 'manual', toJson(info.input), nowIso(),
    );
    return new RunRecorder(id);
  }

  step(info: StepRecordInput): StepRecorder {
    this.seq += 1;
    return new StepRecorder(this.id, this.seq, info);
  }

  addUsage(u?: { inputTokens?: number; outputTokens?: number }): void {
    this.tokenIn += u?.inputTokens ?? 0;
    this.tokenOut += u?.outputTokens ?? 0;
  }

  trace(): Trace { return traceFor(this.id); }

  finish(status: RunStatus, output: unknown, error?: unknown): void {
    const err = error === undefined || error === null ? null : describeError(error);
    dbRun(
      `UPDATE runs SET status=?, output_json=?, error_json=?, finished_at=?, duration_ms=?, step_count=?, token_in=?, token_out=? WHERE id=?`,
      status, toJson(output), toJson(err), nowIso(), Date.now() - this.startedAt, this.seq, this.tokenIn, this.tokenOut, this.id,
    );
  }
}

/* ---------------------------- 参照系 ---------------------------- */

export interface RunSummary {
  id: string; workflowId: string | null; workflowName: string; status: string; trigger: string;
  startedAt: string; finishedAt: string | null; durationMs: number | null;
  stepCount: number; tokenIn: number; tokenOut: number;
}

export function listRuns(limit = 50, offset = 0): RunSummary[] {
  return all<Record<string, unknown>>(
    `SELECT id, workflow_id, workflow_name, status, trigger, started_at, finished_at, duration_ms, step_count, token_in, token_out
     FROM runs ORDER BY started_at DESC LIMIT ? OFFSET ?`, limit, offset,
  ).map((r) => ({
    id: String(r.id), workflowId: (r.workflow_id as string) ?? null, workflowName: String(r.workflow_name),
    status: String(r.status), trigger: String(r.trigger), startedAt: String(r.started_at),
    finishedAt: (r.finished_at as string) ?? null, durationMs: (r.duration_ms as number) ?? null,
    stepCount: Number(r.step_count ?? 0), tokenIn: Number(r.token_in ?? 0), tokenOut: Number(r.token_out ?? 0),
  }));
}

export function getRunDetail(runId: string): {
  run: Record<string, unknown> | null;
  steps: Record<string, unknown>[];
  frames: Record<string, unknown>[];
} {
  const runRow = one<Record<string, unknown>>('SELECT * FROM runs WHERE id = ?', runId) ?? null;
  if (!runRow) return { run: null, steps: [], frames: [] };
  const steps = all<Record<string, unknown>>('SELECT * FROM run_steps WHERE run_id = ? ORDER BY seq', runId)
    .map((s) => ({
      ...s,
      input: fromJson(s.input_json, null),
      output: fromJson(s.output_json, null),
      error: fromJson(s.error_json, null),
    }));
  const frames = all<FrameRow>('SELECT * FROM frames WHERE run_id = ? ORDER BY created_at, rowid', runId)
    .map((f) => ({ ...f, payload: fromJson(f.payload_json, null) }));
  return {
    run: {
      ...runRow,
      input: fromJson(runRow.input_json, null),
      output: fromJson(runRow.output_json, null),
      error: fromJson(runRow.error_json, null),
    },
    steps,
    frames,
  };
}

export function listFrames(opts: { connectorId?: string; protocol?: string; limit?: number } = {}): Record<string, unknown>[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.connectorId) { where.push('connector_id = ?'); params.push(opts.connectorId); }
  if (opts.protocol) { where.push('protocol = ?'); params.push(opts.protocol); }
  const sql = `SELECT * FROM frames ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`;
  params.push(opts.limit ?? 100);
  return all<FrameRow>(sql, ...params).map((f) => ({ ...f, payload: fromJson(f.payload_json, null) }));
}
