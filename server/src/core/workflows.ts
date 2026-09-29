import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { all, one, run as dbRun, toJson, fromJson } from '../db/db.ts';
import { nowIso, uid } from '../util/ids.ts';
import { createLogger } from '../util/logger.ts';
import type { StepDef, WorkflowDef } from './workflow-types.ts';

const log = createLogger('workflows');
const here = dirname(fileURLToPath(import.meta.url));
export const WORKFLOW_DIR = resolve(here, '../../../workflows');

export interface WorkflowRecord {
  id: string;
  name: string;
  description: string;
  definition: WorkflowDef;
  version: number;
  source: string;
  createdAt: string;
  updatedAt: string;
}

function rowTo(r: Record<string, unknown>): WorkflowRecord {
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description ?? ''),
    definition: fromJson<WorkflowDef>(r.definition_json, { name: String(r.name), steps: [] }),
    version: Number(r.version ?? 1),
    source: String(r.source ?? 'ui'),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function listWorkflows(): WorkflowRecord[] {
  return all<Record<string, unknown>>('SELECT * FROM workflows ORDER BY name').map(rowTo);
}

export function getWorkflow(idOrName: string): WorkflowRecord | undefined {
  const r = one<Record<string, unknown>>('SELECT * FROM workflows WHERE id = ? OR name = ?', idOrName, idOrName);
  return r ? rowTo(r) : undefined;
}

export function saveWorkflow(def: WorkflowDef, source = 'ui'): WorkflowRecord {
  validateWorkflow(def);
  const existing = def.id ? getWorkflow(def.id) : getWorkflow(def.name);
  const ts = nowIso();
  if (existing) {
    const merged: WorkflowDef = { ...def, id: existing.id };
    dbRun(
      'UPDATE workflows SET name=?, description=?, definition_json=?, version=?, source=?, updated_at=? WHERE id=?',
      def.name, def.description ?? '', toJson(merged), existing.version + 1, source, ts, existing.id,
    );
    return getWorkflow(existing.id)!;
  }
  const id = def.id ?? uid('wf');
  const merged: WorkflowDef = { ...def, id };
  dbRun(
    'INSERT INTO workflows (id, name, description, definition_json, version, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    id, def.name, def.description ?? '', toJson(merged), 1, source, ts, ts,
  );
  log.info('ワークフローを保存しました', { id, name: def.name });
  return getWorkflow(id)!;
}

export function deleteWorkflow(id: string): void {
  dbRun('DELETE FROM workflows WHERE id = ?', id);
}

/** workflows/ ディレクトリの *.json をすべて取り込む。 */
export function loadWorkflowsFromDir(dir = WORKFLOW_DIR): { name: string; ok: boolean; error?: string }[] {
  if (!existsSync(dir)) return [];
  const out: { name: string; ok: boolean; error?: string }[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    try {
      const def = JSON.parse(readFileSync(join(dir, file), 'utf8')) as WorkflowDef;
      saveWorkflow(def, 'file');
      out.push({ name: def.name ?? file, ok: true });
    } catch (e) {
      out.push({ name: file, ok: false, error: e instanceof Error ? e.message : String(e) });
      log.warn('ワークフロー読み込み失敗', { file, error: String(e) });
    }
  }
  return out;
}

const VALID_TYPES = new Set(['llm', 'agent', 'mcp', 'a2a', 'api', 'capability', 'transform', 'branch', 'parallel', 'foreach', 'wait', 'workflow', 'assert']);

/** 定義の静的検証。実行前に構造の誤りを弾く。 */
export function validateWorkflow(def: WorkflowDef): void {
  const errors: string[] = [];
  if (!def.name || typeof def.name !== 'string') errors.push('name は必須です');
  if (!Array.isArray(def.steps) || def.steps.length === 0) errors.push('steps は 1 件以上必要です');

  const seen = new Set<string>();
  const walk = (steps: StepDef[], path: string): void => {
    for (const s of steps ?? []) {
      const label = `${path}${s.id}`;
      if (!s.id) { errors.push(`${path}: ステップ id は必須です`); continue; }
      if (seen.has(label)) errors.push(`ステップ id '${label}' が重複しています`);
      seen.add(label);
      if (!VALID_TYPES.has(s.type)) errors.push(`${label}: 未対応のステップ種別 '${s.type}'`);
      if (['mcp', 'a2a', 'api'].includes(s.type) && !s.connector) errors.push(`${label}: ${s.type} ステップには connector が必要です`);
      if (s.type === 'mcp' && !(s.with as { tool?: string } | undefined)?.tool) errors.push(`${label}: mcp ステップには with.tool が必要です`);
      if (s.type === 'api' && !(s.with as { operation?: string } | undefined)?.operation) errors.push(`${label}: api ステップには with.operation が必要です`);
      if (s.type === 'branch') {
        const cases = (s.with as { cases?: unknown[] } | undefined)?.cases;
        if (!Array.isArray(cases) || cases.length === 0) errors.push(`${label}: branch ステップには with.cases が必要です`);
      }
      if (s.type === 'parallel') {
        for (const [i, b] of ((s.with as { branches?: StepDef[][] } | undefined)?.branches ?? []).entries()) walk(b, `${label}.branch${i}.`);
      }
      if (s.type === 'foreach') walk((s.with as { steps?: StepDef[] } | undefined)?.steps ?? [], `${label}.`);
    }
  };
  walk(def.steps ?? [], '');

  // branch の遷移先が存在するか (トップレベルのみ)
  const ids = new Set((def.steps ?? []).map((s) => s.id));
  for (const s of def.steps ?? []) {
    if (s.type !== 'branch') continue;
    const w = s.with as { cases?: { goto: string }[]; default?: string } | undefined;
    for (const c of w?.cases ?? []) {
      if (c.goto !== '__end__' && !ids.has(c.goto)) errors.push(`${s.id}: 遷移先 '${c.goto}' が存在しません`);
    }
    if (w?.default && w.default !== '__end__' && !ids.has(w.default)) errors.push(`${s.id}: 既定遷移先 '${w.default}' が存在しません`);
  }

  if (errors.length) throw new Error(`ワークフロー定義が不正です: ${errors.join(' / ')}`);
}
