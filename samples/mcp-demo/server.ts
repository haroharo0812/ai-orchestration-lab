/**
 * ローカル検証用 MCP サーバ (仕様 2025-06-18)。
 * stdio と Streamable HTTP の両方で起動できる。
 *
 *   stdio : node samples/mcp-demo/server.ts
 *   HTTP  : node samples/mcp-demo/server.ts --http --port 4101
 *
 * 提供するもの:
 *   tools     : calc.evaluate / kb.search / text.summarize / time.now / echo.delay / fail.always
 *   resources : kb://doc/<id>
 *   prompts   : incident-review
 */
import { randomUUID } from 'node:crypto';
import { LineFramer, RpcCode, fail, ok, type JsonRpcMessage, type JsonRpcRequest } from '../../server/src/util/jsonrpc.ts';
import { Router, openSse, sendJson } from '../../server/src/util/http.ts';

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'lab-mcp-demo', title: 'AI Orchestration Lab デモ MCP サーバ', version: '1.0.0' };

interface KbDoc { id: string; title: string; tags: string[]; body: string }

const KB: KbDoc[] = [
  {
    id: 'a2a-overview', title: 'A2A プロトコルの概要', tags: ['a2a', 'protocol', 'agent'],
    body: 'A2A (Agent2Agent) はエージェント同士が能力を公開し合い、タスクを委譲するためのプロトコル。Agent Card (/.well-known/agent-card.json) で自己紹介し、JSON-RPC の message/send・message/stream でタスクを送る。タスクは submitted → working → completed などの状態遷移を持ち、成果物は artifact として返る。',
  },
  {
    id: 'mcp-overview', title: 'MCP の概要', tags: ['mcp', 'protocol', 'tool'],
    body: 'MCP (Model Context Protocol) は LLM にツール・リソース・プロンプトを供給する仕組み。initialize で能力交渉を行い、tools/list と tools/call でツールを利用する。トランスポートは stdio と Streamable HTTP の 2 種類が標準。',
  },
  {
    id: 'orchestration-patterns', title: 'オーケストレーションの型', tags: ['orchestration', 'workflow'],
    body: '逐次 (sequential)、DAG、分岐 (branch)、並列 (parallel)、反復 (foreach) の 5 つが基本形。エージェントループはモデル自身が次の行動を選ぶため非決定的で、監査には全フレームの記録が要る。',
  },
  {
    id: 'failure-modes', title: '連携でよくある失敗', tags: ['failure', 'ops'],
    body: 'タイムアウト、スキーマ不一致、認証切れ、部分障害の 4 つが多い。リトライは冪等な操作にのみ適用し、非冪等な操作は taskId で重複実行を避ける。',
  },
  {
    id: 'api-integration', title: 'REST API 連携の勘所', tags: ['api', 'rest', 'openapi'],
    body: 'OpenAPI があれば operation を機械的に取り込める。LLM にツールとして渡す際は description と JSON Schema の質が選択精度を左右する。秘匿値は環境変数から読み、記録時はマスクする。',
  },
];

interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<{ text: string; structured?: unknown; isError?: boolean }>;
}

const TOOLS: ToolDef[] = [
  {
    name: 'calc.evaluate',
    title: '四則演算',
    description: '四則演算の式を評価して数値を返す。例: "12 * (3 + 4) - 5"',
    inputSchema: {
      type: 'object',
      properties: { expression: { type: 'string', description: '評価する数式 (+ - * / と括弧のみ)' } },
      required: ['expression'],
    },
    handler: async (args) => {
      const expr = String(args.expression ?? '');
      try {
        const value = evaluateExpression(expr);
        return { text: String(value), structured: { expression: expr, value } };
      } catch (e) {
        return { text: `式を評価できません: ${e instanceof Error ? e.message : String(e)}`, isError: true };
      }
    },
  },
  {
    name: 'kb.search',
    title: 'ナレッジ検索',
    description: 'AI 連携・オーケストレーションに関する社内ナレッジを全文検索する',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '検索語 (例: A2A, MCP, リトライ)' },
        limit: { type: 'integer', description: '最大件数', default: 3, minimum: 1, maximum: 10 },
      },
      required: ['query'],
    },
    handler: async (args) => {
      const q = String(args.query ?? '').toLowerCase();
      const limit = Number(args.limit ?? 3);
      const hits = KB
        .map((d) => ({ doc: d, score: score(d, q) }))
        .filter((h) => h.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
      const text = hits.length
        ? hits.map((h) => `# ${h.doc.title} (${h.doc.id})\n${h.doc.body}`).join('\n\n')
        : `「${args.query}」に一致するナレッジはありません`;
      return { text, structured: { query: args.query, count: hits.length, results: hits.map((h) => ({ id: h.doc.id, title: h.doc.title, tags: h.doc.tags, score: h.score, body: h.doc.body })) } };
    },
  },
  {
    name: 'text.summarize',
    title: 'テキスト要約',
    description: '長文を先頭 N 文に切り詰めた要約を返す (決定論的な簡易要約)',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要約対象' },
        maxSentences: { type: 'integer', default: 2, minimum: 1, maximum: 10 },
      },
      required: ['text'],
    },
    handler: async (args) => {
      const text = String(args.text ?? '');
      const n = Number(args.maxSentences ?? 2);
      const sentences = text.split(/(?<=[。.!?！？])\s*/).filter(Boolean);
      const summary = sentences.slice(0, n).join('');
      return { text: summary || text.slice(0, 120), structured: { originalLength: text.length, sentences: sentences.length, summary } };
    },
  },
  {
    name: 'time.now',
    title: '現在時刻',
    description: '現在時刻を ISO 8601 と指定タイムゾーンの表記で返す',
    inputSchema: {
      type: 'object',
      properties: { timeZone: { type: 'string', default: 'Asia/Tokyo', description: 'IANA タイムゾーン名' } },
    },
    handler: async (args) => {
      const tz = String(args.timeZone ?? 'Asia/Tokyo');
      const now = new Date();
      let local: string;
      try { local = now.toLocaleString('ja-JP', { timeZone: tz }); } catch { local = now.toLocaleString('ja-JP'); }
      return { text: `${now.toISOString()} (${tz}: ${local})`, structured: { iso: now.toISOString(), timeZone: tz, local } };
    },
  },
  {
    name: 'echo.delay',
    title: '遅延エコー',
    description: '指定ミリ秒待ってから同じ文字列を返す。タイムアウト検証用',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        delayMs: { type: 'integer', default: 200, minimum: 0, maximum: 60000 },
      },
      required: ['message'],
    },
    handler: async (args) => {
      const ms = Number(args.delayMs ?? 200);
      await new Promise((r) => setTimeout(r, ms));
      return { text: String(args.message ?? ''), structured: { message: args.message, delayedMs: ms } };
    },
  },
  {
    name: 'fail.always',
    title: '常に失敗',
    description: '必ずツールエラーを返す。エラー経路の検証用',
    inputSchema: { type: 'object', properties: { reason: { type: 'string', default: '検証用の意図的な失敗' } } },
    handler: async (args) => ({ text: String(args.reason ?? '検証用の意図的な失敗'), isError: true }),
  },
];

function score(d: KbDoc, q: string): number {
  if (!q) return 0;
  const hay = `${d.title} ${d.tags.join(' ')} ${d.body}`.toLowerCase();
  const terms = q.split(/\s+/).filter(Boolean);
  let s = 0;
  for (const t of terms) {
    if (d.tags.some((tag) => tag.toLowerCase() === t)) s += 3;
    if (d.title.toLowerCase().includes(t)) s += 2;
    if (hay.includes(t)) s += 1;
  }
  return s;
}

/** 括弧付き四則演算の安全な評価 (eval 不使用) */
export function evaluateExpression(src: string): number {
  const matched = src.replace(/\s+/g, '').match(/\d+\.?\d*|[-+*/()]/g);
  if (!matched) throw new Error('数式が空です');
  const tokens: string[] = matched;
  let pos = 0;
  const peek = (): string | undefined => tokens[pos];

  function parseExpr(): number {
    let v = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const op = tokens[pos]; pos += 1;
      const r = parseTerm();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  }
  function parseTerm(): number {
    let v = parseFactor();
    while (peek() === '*' || peek() === '/') {
      const op = tokens[pos]; pos += 1;
      const r = parseFactor();
      if (op === '/' && r === 0) throw new Error('0 除算');
      v = op === '*' ? v * r : v / r;
    }
    return v;
  }
  function parseFactor(): number {
    if (peek() === '-') { pos += 1; return -parseFactor(); }
    if (peek() === '+') { pos += 1; return parseFactor(); }
    if (peek() === '(') {
      pos += 1;
      const v = parseExpr();
      if (peek() !== ')') throw new Error('閉じ括弧がありません');
      pos += 1;
      return v;
    }
    const t = tokens[pos];
    if (t === undefined || !/^\d/.test(t)) throw new Error(`数値が必要です (${t ?? 'EOF'})`);
    pos += 1;
    return Number(t);
  }

  const value = parseExpr();
  if (pos !== tokens.length) throw new Error('余分なトークンがあります');
  if (!Number.isFinite(value)) throw new Error('計算結果が有限ではありません');
  return Math.round(value * 1e10) / 1e10;
}

/* ------------------------- JSON-RPC ハンドラ ------------------------- */

const sessions = new Set<string>();

async function handleRpc(msg: JsonRpcRequest): Promise<unknown | null> {
  const { method, params, id } = msg;
  const p = (params ?? {}) as Record<string, unknown>;

  switch (method) {
    case 'initialize':
      return ok(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false }, prompts: { listChanged: false }, logging: {} },
        serverInfo: SERVER_INFO,
        instructions: 'AI 連携検証用のデモサーバです。calc.evaluate / kb.search / text.summarize / time.now / echo.delay / fail.always を提供します。',
      });

    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;

    case 'ping':
      return ok(id, {});

    case 'tools/list':
      return ok(id, { tools: TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema })) });

    case 'tools/call': {
      const name = String(p.name ?? '');
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) return fail(id, { code: RpcCode.InvalidParams, message: `未知のツール: ${name}` });
      const args = (p.arguments ?? {}) as Record<string, unknown>;
      for (const req of (tool.inputSchema.required as string[] | undefined) ?? []) {
        if (args[req] === undefined) {
          return ok(id, { content: [{ type: 'text', text: `必須引数 '${req}' がありません` }], isError: true });
        }
      }
      const r = await tool.handler(args);
      return ok(id, {
        content: [{ type: 'text', text: r.text }],
        ...(r.structured !== undefined ? { structuredContent: r.structured } : {}),
        ...(r.isError ? { isError: true } : {}),
      });
    }

    case 'resources/list':
      return ok(id, {
        resources: KB.map((d) => ({ uri: `kb://doc/${d.id}`, name: d.id, title: d.title, description: d.tags.join(', '), mimeType: 'text/markdown' })),
      });

    case 'resources/read': {
      const uri = String(p.uri ?? '');
      const doc = KB.find((d) => `kb://doc/${d.id}` === uri);
      if (!doc) return fail(id, { code: -32002, message: `リソースが見つかりません: ${uri}` });
      return ok(id, { contents: [{ uri, mimeType: 'text/markdown', text: `# ${doc.title}\n\n${doc.body}` }] });
    }

    case 'prompts/list':
      return ok(id, {
        prompts: [{
          name: 'incident-review',
          title: '連携障害レビュー',
          description: '連携障害の切り分け手順を組み立てるプロンプト',
          arguments: [
            { name: 'symptom', description: '観測された症状', required: true },
            { name: 'protocol', description: 'mcp / a2a / api のいずれか', required: false },
          ],
        }],
      });

    case 'prompts/get': {
      if (String(p.name) !== 'incident-review') return fail(id, { code: RpcCode.InvalidParams, message: `未知のプロンプト: ${String(p.name)}` });
      const a = (p.arguments ?? {}) as Record<string, unknown>;
      return ok(id, {
        description: '連携障害レビュー',
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text: `次の連携障害を切り分けてください。\n症状: ${String(a.symptom ?? '(未記入)')}\n対象プロトコル: ${String(a.protocol ?? '不明')}\n\n手順: 1) 疎通 2) 認証 3) スキーマ 4) タイムアウト の順に確認し、各段階で見るべきログを述べること。`,
          },
        }],
      });
    }

    default:
      return fail(id, { code: RpcCode.MethodNotFound, message: `未対応のメソッド: ${method}` });
  }
}

/* ------------------------------ 起動 ------------------------------ */

async function startStdio(): Promise<void> {
  const framer = new LineFramer();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    for (const m of framer.push(chunk)) {
      void (async () => {
        const res = await handleRpc(m as JsonRpcRequest);
        if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
      })();
    }
  });
  process.stderr.write(`${SERVER_INFO.name} stdio モードで待機中\n`);
}

async function startHttp(port: number): Promise<void> {
  const router = new Router();
  router.get('/health', () => ({ status: 'ok', server: SERVER_INFO, transport: 'streamable-http' }));

  router.post('/mcp', async (ctx) => {
    const body = ctx.body as JsonRpcMessage | JsonRpcMessage[];
    const messages = Array.isArray(body) ? body : [body];
    const responses: unknown[] = [];
    for (const m of messages) {
      const r = await handleRpc(m as JsonRpcRequest);
      if (r) responses.push(r);
      if ((m as JsonRpcRequest).method === 'initialize') {
        const sid = randomUUID();
        sessions.add(sid);
        ctx.res.setHeader('mcp-session-id', sid);
      }
    }
    if (responses.length === 0) { ctx.res.writeHead(202).end(); return; }
    // Accept に text/event-stream が含まれる場合は SSE で返す (Streamable HTTP の検証用)
    const accept = String(ctx.req.headers.accept ?? '');
    if (accept.includes('text/event-stream') && ctx.query.get('sse') === '1') {
      const sse = openSse(ctx.res);
      for (const r of responses) sse.send(r);
      sse.close();
      return;
    }
    sendJson(ctx.res, 200, responses.length === 1 ? responses[0] : responses);
    return;
  });

  router.delete('/mcp', (ctx) => {
    const sid = String(ctx.req.headers['mcp-session-id'] ?? '');
    sessions.delete(sid);
    return { ok: true };
  });

  await router.listen(port);
  process.stdout.write(`${SERVER_INFO.name} が http://127.0.0.1:${port}/mcp で待機中 (Streamable HTTP)\n`);
}

const argv = process.argv.slice(2);
if (argv.includes('--http')) {
  const portIdx = argv.indexOf('--port');
  const port = portIdx >= 0 ? Number(argv[portIdx + 1]) : 4101;
  void startHttp(port);
} else {
  void startStdio();
}
