import { uid } from '../../util/ids.ts';
import type { JsonSchema } from '../../util/schema.ts';
import { nullTrace, type Trace } from '../types.ts';
import { estimateTokens, lastUserText, type ChatRequest, type ChatResponse, type ChatMessage, type LlmProvider, type LlmToolDef, type ToolCall } from './types.ts';

export interface MockRule {
  /** 直近のユーザ発話に対する正規表現 */
  match: string;
  /** そのまま返す本文 */
  respond?: string;
  /** 代わりにツールを呼ぶ */
  tool?: { name: string; arguments?: Record<string, unknown> };
  /** JSON を返す */
  json?: unknown;
}

export interface MockConfig {
  rules?: MockRule[];
  defaultResponse?: string;
  /** キーワード一致でツールを選ぶ閾値 (既定 0.18) */
  toolThreshold?: number;
  /** ツール呼び出しを行う最大の巡回数 (既定 2)。超えると必ず本文で回答する */
  maxToolRounds?: number;
  /** ツール選択を無効化する */
  disableToolUse?: boolean;
  latencyMs?: number;
}

/**
 * ローカル検証用の決定論的 LLM プロバイダ。
 * API キー無し・ネットワーク無しで「ツール選択 → 実行 → 要約」のエージェントループを
 * 最後まで通せるようにするための擬似モデル。
 *
 * 判断手順:
 *   1. 設定された rules に正規表現一致すればそれを使う
 *   2. ツール結果がまだ無く、利用可能ツールと発話の関連度が閾値以上ならツール呼び出し
 *   3. それ以外は、ツール結果と発話から要約文 (または JSON) を組み立てて返す
 */
export class MockProvider implements LlmProvider {
  readonly kind = 'mock';

  readonly id: string;
  private readonly cfg: MockConfig;

  constructor(id: string, cfg: MockConfig = {}) {
    this.id = id;
    this.cfg = cfg;
  }

  async chat(req: ChatRequest, trace: Trace = nullTrace): Promise<ChatResponse> {
    const t0 = Date.now();
    trace.emit({
      connectorId: this.id, protocol: 'llm', transport: 'local', direction: 'out', method: 'chat',
      summary: `→ mock-llm chat (messages=${req.messages.length}, tools=${req.tools?.length ?? 0})`,
      payload: { model: req.model ?? 'mock-1', system: req.system, messages: req.messages, tools: (req.tools ?? []).map((t) => t.name), responseFormat: req.responseFormat },
    });

    if (this.cfg.latencyMs) await new Promise((r) => setTimeout(r, this.cfg.latencyMs));

    const userText = lastUserText(req.messages);
    const toolResults = req.messages.filter((m) => m.role === 'tool');
    let response: { text: string; toolCalls: ToolCall[]; reason: string };

    const rule = (this.cfg.rules ?? []).find((r) => new RegExp(r.match, 'i').test(userText));
    // ツール指定のルールは、そのツールが実際に渡されている場合だけ有効にする
    const ruleToolAvailable = rule?.tool ? (req.tools ?? []).some((t) => t.name === rule.tool?.name) : false;

    if (rule && toolResults.length === 0 && (!rule.tool || ruleToolAvailable)) {
      if (rule.tool) {
        response = {
          text: '',
          toolCalls: [{ id: uid('call'), name: rule.tool.name, arguments: rule.tool.arguments ?? {} }],
          reason: `ルール一致 (${rule.match}) によりツール ${rule.tool.name} を呼び出し`,
        };
      } else {
        response = { text: rule.json !== undefined ? JSON.stringify(rule.json) : (rule.respond ?? ''), toolCalls: [], reason: `ルール一致 (${rule.match})` };
      }
    } else {
      response = this.decide(req, userText, toolResults);
    }

    const inputTokens = estimateTokens(`${req.system ?? ''}${req.messages.map((m) => m.content).join('')}`);
    const outputTokens = estimateTokens(response.text) + response.toolCalls.length * 20;

    const out: ChatResponse = {
      text: response.text,
      toolCalls: response.toolCalls,
      finishReason: response.toolCalls.length ? 'tool_calls' : 'stop',
      usage: { inputTokens, outputTokens },
      model: req.model ?? 'mock-1',
      raw: { provider: 'mock', reasoning: response.reason },
    };

    trace.emit({
      connectorId: this.id, protocol: 'llm', transport: 'local', direction: 'in', method: 'chat',
      summary: `← mock-llm ${out.finishReason}: ${response.reason}`,
      payload: out, durationMs: Date.now() - t0,
    });
    return out;
  }

  async health(): Promise<{ ok: boolean; detail: string; info?: Record<string, unknown> }> {
    return { ok: true, detail: 'ローカル擬似モデル (mock-1) は常時利用可能', info: { rules: (this.cfg.rules ?? []).length } };
  }

  async listModels(): Promise<string[]> { return ['mock-1', 'mock-json']; }

  private decide(req: ChatRequest, userText: string, toolResults: ChatMessage[]): { text: string; toolCalls: ToolCall[]; reason: string } {
    const tools = req.tools ?? [];
    const alreadyCalled = new Set(
      req.messages.flatMap((m) => (m.toolCalls ?? []).map((c) => c.name)),
    );

    // これまでに何巡ツールを呼んだか。巡を重ねるほど選択条件を厳しくし、
    // 実モデル同様「必要な分だけ呼んで最後は言葉で答える」挙動にする。
    const toolRounds = req.messages.filter((m) => m.role === 'assistant' && (m.toolCalls?.length ?? 0) > 0).length;
    const maxRounds = this.cfg.maxToolRounds ?? 2;

    if (!this.cfg.disableToolUse && tools.length > 0 && req.toolChoice !== 'none' && toolRounds < maxRounds) {
      const ranked = tools
        .map((t) => ({ tool: t, score: scoreTool(t, userText) }))
        .filter((r) => !alreadyCalled.has(r.tool.name))
        .sort((a, b) => b.score - a.score);
      const best = ranked[0];
      const baseThreshold = this.cfg.toolThreshold ?? 0.18;
      const threshold = req.toolChoice === 'required' ? -1 : baseThreshold * (toolRounds === 0 ? 1 : 3);
      if (best && best.score > threshold) {
        return {
          text: '',
          toolCalls: [{ id: uid('call'), name: best.tool.name, arguments: buildArgs(best.tool, userText) }],
          reason: `関連度 ${best.score.toFixed(2)} でツール ${best.tool.name} を選択`,
        };
      }
    }

    if (req.responseFormat === 'json') {
      const payload = {
        summary: summarize(userText, toolResults),
        toolsUsed: [...alreadyCalled],
        findings: toolResults.map((t) => safeParse(t.content)),
        generatedBy: 'mock-1',
      };
      return { text: JSON.stringify(payload, null, 2), toolCalls: [], reason: 'JSON 形式で回答' };
    }

    const calc = tryArithmetic(userText);
    if (toolResults.length === 0 && calc !== null) {
      return { text: `計算結果は ${calc} です。`, toolCalls: [], reason: 'ローカル算術評価' };
    }

    if (toolResults.length > 0) {
      const lines = toolResults.map((t, i) => `${i + 1}. ${truncate(t.content, 600)}`);
      return {
        text: `依頼「${truncate(userText, 120)}」について、${toolResults.length} 件の連携結果を確認しました。\n\n${lines.join('\n')}\n\n以上が連携先から取得できた内容です。`,
        toolCalls: [],
        reason: `ツール結果 ${toolResults.length} 件を要約`,
      };
    }

    return {
      text: this.cfg.defaultResponse ?? `了解しました。「${truncate(userText, 200)}」について回答します。(ローカル擬似モデル mock-1 による応答。実モデルへ切り替えるとこの位置に実際の生成結果が入ります)`,
      toolCalls: [],
      reason: '既定応答',
    };
  }
}

/* ------------------------------ 内部ヘルパ ------------------------------ */

const STOP = new Set(['the', 'a', 'an', 'of', 'to', 'for', 'and', 'in', 'on', 'is', 'を', 'は', 'が', 'の', 'に', 'で', 'と', 'して', 'ください', 'です', 'ます']);

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^0-9a-z　-鿿＀-￯_]+/)
    .flatMap((w) => (/[　-鿿]/.test(w) ? bigrams(w) : [w]))
    .filter((w) => w.length > 1 && !STOP.has(w));
}

function bigrams(s: string): string[] {
  if (s.length <= 2) return [s];
  const out: string[] = [];
  for (let i = 0; i < s.length - 1; i += 1) out.push(s.slice(i, i + 2));
  return out;
}

function scoreTool(tool: LlmToolDef, userText: string): number {
  const ut = new Set(tokens(userText));
  if (ut.size === 0) return 0;
  const tt = tokens(`${tool.name} ${tool.name.replace(/[_.]/g, ' ')} ${tool.description}`);
  if (tt.length === 0) return 0;
  let hit = 0;
  for (const t of new Set(tt)) if (ut.has(t)) hit += 1;
  const base = hit / Math.sqrt(new Set(tt).size);
  const nameBonus = userText.toLowerCase().includes(tool.name.toLowerCase().replace(/^[^.]*\./, '')) ? 0.5 : 0;
  return base + nameBonus;
}

function buildArgs(tool: LlmToolDef, userText: string): Record<string, unknown> {
  const schema = tool.inputSchema ?? {};
  const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
  const required = schema.required ?? Object.keys(props).slice(0, 1);
  const args: Record<string, unknown> = {};
  const numbers = (userText.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
  let numIdx = 0;

  for (const key of Object.keys(props)) {
    const p = props[key];
    const isRequired = required.includes(key);
    if (!isRequired && p.default === undefined) {
      // 必須でなければ、明示的に値が読み取れる場合のみ設定する
      const explicit = explicitValue(userText, key);
      if (explicit !== undefined) args[key] = coerce(explicit, p);
      continue;
    }
    const explicit = explicitValue(userText, key);
    if (explicit !== undefined) { args[key] = coerce(explicit, p); continue; }
    const type = Array.isArray(p.type) ? p.type[0] : p.type;
    if (type === 'number' || type === 'integer') {
      args[key] = numbers[numIdx] ?? p.default ?? 0;
      numIdx += 1;
    } else if (type === 'boolean') {
      args[key] = p.default ?? false;
    } else if (type === 'array') {
      args[key] = p.default ?? [];
    } else if (type === 'object') {
      args[key] = p.default ?? {};
    } else if (p.enum && p.enum.length) {
      const found = p.enum.find((e) => userText.toLowerCase().includes(String(e).toLowerCase()));
      args[key] = found ?? p.default ?? p.enum[0];
    } else {
      args[key] = p.default ?? userText;
    }
  }
  return args;
}

function explicitValue(text: string, key: string): string | undefined {
  const re = new RegExp(`${key}\\s*[=:：]\\s*("[^"]*"|'[^']*'|[^\\s,、。]+)`, 'i');
  const m = re.exec(text);
  if (!m) return undefined;
  return m[1].replace(/^['"]|['"]$/g, '');
}

function coerce(v: string, p: JsonSchema): unknown {
  const type = Array.isArray(p.type) ? p.type[0] : p.type;
  if (type === 'number' || type === 'integer') { const n = Number(v); return Number.isNaN(n) ? v : n; }
  if (type === 'boolean') return v === 'true' || v === '1' || v === 'yes';
  return v;
}

function summarize(userText: string, toolResults: ChatMessage[]): string {
  if (toolResults.length === 0) return truncate(userText, 200);
  return `${truncate(userText, 100)} に対し ${toolResults.length} 件の連携結果を取得`;
}

function safeParse(s: string): unknown {
  try { return JSON.parse(s); } catch { return s; }
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** 数式らしき文字列だけを安全に評価する (eval 不使用の簡易パーサ) */
export function tryArithmetic(text: string): number | null {
  const m = /(-?\d+(?:\.\d+)?(?:\s*[-+*/]\s*-?\d+(?:\.\d+)?)+)/.exec(text.replace(/[×✕]/g, '*').replace(/[÷]/g, '/').replace(/[＋]/g, '+').replace(/[－ー]/g, '-'));
  if (!m) return null;
  const expr = m[1].replace(/\s+/g, '');
  const nums: number[] = [];
  const ops: string[] = [];
  const re = /(-?\d+(?:\.\d+)?)|([-+*/])/g;
  let t: RegExpExecArray | null;
  let expectNum = true;
  while ((t = re.exec(expr)) !== null) {
    if (t[1] !== undefined && expectNum) { nums.push(Number(t[1])); expectNum = false; }
    else if (t[2] !== undefined && !expectNum) { ops.push(t[2]); expectNum = true; }
    else if (t[1] !== undefined) { nums.push(Number(t[1])); }
    else return null;
  }
  if (nums.length !== ops.length + 1) return null;
  // 乗除を先に処理
  for (let i = 0; i < ops.length;) {
    if (ops[i] === '*' || ops[i] === '/') {
      const v = ops[i] === '*' ? nums[i] * nums[i + 1] : nums[i] / nums[i + 1];
      nums.splice(i, 2, v);
      ops.splice(i, 1);
    } else i += 1;
  }
  let acc = nums[0];
  for (let i = 0; i < ops.length; i += 1) acc = ops[i] === '+' ? acc + nums[i + 1] : acc - nums[i + 1];
  return Number.isFinite(acc) ? Math.round(acc * 1e10) / 1e10 : null;
}
