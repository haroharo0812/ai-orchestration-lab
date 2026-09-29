/**
 * JSON Schema のサブセット検証器（依存ライブラリ無し）。
 * MCP の tools/list が返す inputSchema、A2A の入力、ワークフロー定義の検証に使う。
 * サポート: type / properties / required / items / enum / const /
 *           minimum / maximum / minLength / maxLength / pattern /
 *           additionalProperties / default / anyOf / oneOf / nullable
 */

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  additionalProperties?: boolean | JsonSchema;
  default?: unknown;
  description?: string;
  title?: string;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  [k: string]: unknown;
}

export interface ValidationIssue { path: string; message: string }

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  /** default が適用された値（valid のときのみ意味を持つ） */
  value: unknown;
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

function typeMatches(expected: string, actual: string): boolean {
  if (expected === actual) return true;
  if (expected === 'number' && actual === 'integer') return true;
  return false;
}

function walk(schema: JsonSchema, value: unknown, path: string, issues: ValidationIssue[]): unknown {
  if (schema === undefined || schema === null) return value;

  if (value === undefined && 'default' in schema) value = structuredClone(schema.default);

  if (schema.anyOf || schema.oneOf) {
    const branches = schema.anyOf ?? schema.oneOf ?? [];
    const results = branches.map((b) => {
      const local: ValidationIssue[] = [];
      const v = walk(b, value, path, local);
      return { local, v };
    });
    const ok = results.find((r) => r.local.length === 0);
    if (ok) return ok.v;
    issues.push({ path, message: `どの候補スキーマにも一致しません (${branches.length} 候補)` });
    return value;
  }

  if (value === undefined) return value;

  if (schema.type) {
    const expected = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = typeOf(value);
    if (!expected.some((e) => typeMatches(e, actual))) {
      issues.push({ path, message: `型が不正です: 期待=${expected.join('|')} 実際=${actual}` });
      return value;
    }
  }

  if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    issues.push({ path, message: `許可されない値です: ${JSON.stringify(value)} (候補 ${JSON.stringify(schema.enum)})` });
  }
  if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) {
    issues.push({ path, message: `固定値と一致しません: 期待=${JSON.stringify(schema.const)}` });
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) issues.push({ path, message: `最小値 ${schema.minimum} 未満です` });
    if (schema.maximum !== undefined && value > schema.maximum) issues.push({ path, message: `最大値 ${schema.maximum} 超過です` });
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) issues.push({ path, message: `文字数が ${schema.minLength} 未満です` });
    if (schema.maxLength !== undefined && value.length > schema.maxLength) issues.push({ path, message: `文字数が ${schema.maxLength} を超えています` });
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) issues.push({ path, message: `pattern ${schema.pattern} に一致しません` });
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) issues.push({ path, message: `要素数が ${schema.minItems} 未満です` });
    if (schema.maxItems !== undefined && value.length > schema.maxItems) issues.push({ path, message: `要素数が ${schema.maxItems} を超えています` });
    if (schema.items) return value.map((v, i) => walk(schema.items as JsonSchema, v, `${path}[${i}]`, issues));
    return value;
  }

  if (value && typeof value === 'object') {
    const obj = { ...(value as Record<string, unknown>) };
    for (const req of schema.required ?? []) {
      const hasDefault = schema.properties?.[req] && 'default' in (schema.properties[req] as JsonSchema);
      if (obj[req] === undefined && !hasDefault) issues.push({ path: path ? `${path}.${req}` : req, message: '必須項目がありません' });
    }
    for (const [k, sub] of Object.entries(schema.properties ?? {})) {
      const childPath = path ? `${path}.${k}` : k;
      const next = walk(sub, obj[k], childPath, issues);
      if (next !== undefined) obj[k] = next;
    }
    if (schema.additionalProperties === false && schema.properties) {
      for (const k of Object.keys(obj)) {
        if (!(k in schema.properties)) issues.push({ path: path ? `${path}.${k}` : k, message: '未定義のプロパティです' });
      }
    }
    return obj;
  }

  return value;
}

export function validate(schema: JsonSchema | undefined, value: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (!schema) return { valid: true, issues, value };
  const out = walk(schema, value, '', issues);
  return { valid: issues.length === 0, issues, value: out };
}

export function formatIssues(issues: ValidationIssue[]): string {
  return issues.map((i) => `${i.path || '(root)'}: ${i.message}`).join(' / ');
}
