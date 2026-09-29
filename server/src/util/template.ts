/**
 * ワークフロー定義の中で使う極小テンプレート / 式エンジン。
 * eval を使わず、パス参照・リテラル・比較・論理演算だけを解釈する。
 *
 *   文字列埋め込み : "こんにちは ${{ input.name }} さん"
 *   値そのまま     : "${{ steps.fetch.output.items }}"   → 配列をそのまま返す
 *   パイプ         : "${{ steps.a.output | json }}"
 *   条件式         : "steps.judge.output.score >= 0.7 && input.lang == 'ja'"
 */

export type Ctx = Record<string, unknown>;

const PLACEHOLDER = /\$\{\{([\s\S]*?)\}\}/g;

export function getPath(ctx: Ctx, path: string): unknown {
  const parts = path.split('.').flatMap((p) => {
    const idx = [...p.matchAll(/\[(\d+)\]/g)].map((x) => x[1]);
    const base = p.replace(/\[\d+\]/g, '');
    return base ? [base, ...idx] : idx;
  });
  let cur: unknown = ctx;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function applyPipe(value: unknown, pipe: string): unknown {
  const [name, ...rest] = pipe.trim().split(':');
  const arg = rest.join(':').trim().replace(/^['"]|['"]$/g, '');
  switch (name.trim()) {
    case 'json':
      return JSON.stringify(value);
    case 'pretty':
      return JSON.stringify(value, null, 2);
    case 'upper':
      return String(value ?? '').toUpperCase();
    case 'lower':
      return String(value ?? '').toLowerCase();
    case 'trim':
      return String(value ?? '').trim();
    case 'length':
      return Array.isArray(value) ? value.length : String(value ?? '').length;
    case 'first':
      return Array.isArray(value) ? value[0] : value;
    case 'last':
      return Array.isArray(value) ? value[value.length - 1] : value;
    case 'join':
      return Array.isArray(value) ? value.join(arg || ', ') : String(value ?? '');
    case 'default':
      return value === undefined || value === null || value === '' ? arg : value;
    case 'number': {
      const n = Number(value);
      return Number.isNaN(n) ? null : n;
    }
    default:
      throw new Error(`未知のパイプ: ${name}`);
  }
}

function resolveExpr(raw: string, ctx: Ctx): unknown {
  const [pathPart, ...pipes] = raw.split('|');
  const path = pathPart.trim();
  let value: unknown;
  if (/^(['"])[\s\S]*\1$/.test(path)) value = path.slice(1, -1);
  else if (/^-?\d+(\.\d+)?$/.test(path)) value = Number(path);
  else if (path === 'true') value = true;
  else if (path === 'false') value = false;
  else if (path === 'null') value = null;
  else value = getPath(ctx, path);
  for (const p of pipes) value = applyPipe(value, p);
  return value;
}

/**
 * 文字列 1 件を解決する。文字列全体が「ちょうど 1 個」のプレースホルダなら生の値を返す。
 * 内側に }} を含まないよう否定先読みを使う ("${{a}}-${{b}}" を 1 個と誤認しないため)。
 */
const WHOLE_PLACEHOLDER = /^\s*\$\{\{((?:(?!\}\})[\s\S])*)\}\}\s*$/;

export function renderValue(input: string, ctx: Ctx): unknown {
  const whole = input.match(WHOLE_PLACEHOLDER);
  if (whole) return resolveExpr(whole[1], ctx);
  return input.replace(PLACEHOLDER, (_m, expr: string) => {
    const v = resolveExpr(expr, ctx);
    if (v === undefined || v === null) return '';
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

/** オブジェクト / 配列を再帰的に解決する。 */
export function render<T>(node: T, ctx: Ctx): T {
  if (typeof node === 'string') return renderValue(node, ctx) as T;
  if (Array.isArray(node)) return node.map((n) => render(n, ctx)) as unknown as T;
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = render(v, ctx);
    return out as T;
  }
  return node;
}

/* ------------------------------------------------------------------ */
/* 条件式 (branch / when で使用)                                       */
/* ------------------------------------------------------------------ */

interface Token { t: 'op' | 'val'; v: string }

const COMPARE_OPS = ['>=', '<=', '==', '!=', '>', '<', 'contains', 'startsWith', 'endsWith', 'matches', 'in'];

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const ops = ['&&', '||', '>=', '<=', '==', '!=', '(', ')', '>', '<', '!'];
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i += 1; continue; }
    if (c === '"' || c === "'") {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw new Error(`条件式: 閉じられていない文字列 (${src})`);
      tokens.push({ t: 'val', v: src.slice(i, end + 1) });
      i = end + 1;
      continue;
    }
    const op = ops.find((o) => src.startsWith(o, i));
    if (op) { tokens.push({ t: 'op', v: op }); i += op.length; continue; }
    // 日本語のプロパティ名 (例: steps.a.output.data.本文) も識別子として扱う
    const word = /^[A-Za-z0-9_.[\]$\-　-鿿＀-￯]+/.exec(src.slice(i));
    if (word) {
      const w = word[0];
      if (COMPARE_OPS.includes(w)) tokens.push({ t: 'op', v: w });
      else tokens.push({ t: 'val', v: w });
      i += w.length;
      continue;
    }
    throw new Error(`条件式: 解釈できない文字 '${c}' (${src})`);
  }
  return tokens;
}

function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'string') return v.length > 0 && v !== 'false';
  return Boolean(v);
}

function looseEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const aNil = a === null || a === undefined;
  const bNil = b === null || b === undefined;
  // 未設定の値は空文字と同一視する ("出力がある" の判定を x != '' で書けるようにするため)
  if (aNil || bNil) return String(a ?? '') === String(b ?? '');
  if (typeof a === 'object' || typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return String(a) === String(b);
}

function num(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isNaN(n) ? Number.NEGATIVE_INFINITY : n;
}

function compare(op: string, a: unknown, b: unknown): boolean {
  switch (op) {
    case '==': return looseEq(a, b);
    case '!=': return !looseEq(a, b);
    case '>': return num(a) > num(b);
    case '>=': return num(a) >= num(b);
    case '<': return num(a) < num(b);
    case '<=': return num(a) <= num(b);
    case 'contains':
      if (Array.isArray(a)) return a.some((x) => looseEq(x, b));
      return String(a ?? '').includes(String(b ?? ''));
    case 'startsWith': return String(a ?? '').startsWith(String(b ?? ''));
    case 'endsWith': return String(a ?? '').endsWith(String(b ?? ''));
    case 'matches': return new RegExp(String(b ?? '')).test(String(a ?? ''));
    case 'in':
      if (Array.isArray(b)) return b.some((x) => looseEq(x, a));
      return String(b ?? '').includes(String(a ?? ''));
    default: throw new Error(`未知の比較演算子: ${op}`);
  }
}

/** 条件式を評価する。eval は使わない。 */
export function evalCondition(expr: string, ctx: Ctx): boolean {
  const tokens = tokenize(expr);
  let pos = 0;
  const peek = (): Token | undefined => tokens[pos];
  const eat = (v: string): boolean => {
    if (peek()?.v === v) { pos += 1; return true; }
    return false;
  };

  function parsePrimary(): unknown {
    if (eat('!')) return !truthy(parsePrimary());
    if (eat('(')) {
      const v = parseOr();
      if (!eat(')')) throw new Error('条件式: 閉じ括弧が足りません');
      return v;
    }
    const tok = tokens[pos];
    if (!tok || tok.t !== 'val') throw new Error(`条件式: 値が必要です (${expr})`);
    pos += 1;
    return resolveExpr(tok.v, ctx);
  }

  function parseCompare(): unknown {
    let left = parsePrimary();
    for (;;) {
      const op = peek();
      if (!op || op.t !== 'op' || !COMPARE_OPS.includes(op.v)) return left;
      pos += 1;
      const right = parsePrimary();
      left = compare(op.v, left, right);
    }
  }

  function parseAnd(): unknown {
    let left = parseCompare();
    while (eat('&&')) {
      const right = parseCompare();
      left = truthy(left) && truthy(right);
    }
    return left;
  }

  function parseOr(): unknown {
    let left = parseAnd();
    while (eat('||')) {
      const right = parseAnd();
      left = truthy(left) || truthy(right);
    }
    return left;
  }

  const result = parseOr();
  if (pos !== tokens.length) throw new Error(`条件式: 余分なトークン (${expr})`);
  return truthy(result);
}
