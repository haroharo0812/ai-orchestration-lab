process.env.DB_PATH = ':memory:';

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { McpConnector } from '../server/src/connectors/mcp/connector.ts';
import { A2AConnector } from '../server/src/connectors/a2a/connector.ts';
import { ApiConnector } from '../server/src/connectors/api/connector.ts';
import { LlmConnector } from '../server/src/connectors/llm/connector.ts';
import { ROOT, makeRecord, spawnSample, type Spawned } from './helpers.ts';
import type { Trace, FrameInput } from '../server/src/connectors/types.ts';

const A2A_PORT = 4912;
const API_PORT = 4913;
const MCP_HTTP_PORT = 4911;

function recordingTrace(): Trace & { frames: FrameInput[] } {
  const frames: FrameInput[] = [];
  return { frames, emit: (f) => { frames.push(f); } };
}

/* ------------------------------------------------------------------ */
/* MCP (stdio)                                                         */
/* ------------------------------------------------------------------ */

describe('MCP コネクタ (stdio)', () => {
  const connector = new McpConnector(makeRecord({
    id: 'mcp-test', kind: 'mcp',
    config: {
      transport: 'stdio',
      command: process.execPath,
      args: [resolve(ROOT, 'samples/mcp-demo/server.ts')],
      cwd: ROOT,
      timeoutMs: 20_000,
    },
  }) as never);

  after(async () => { await connector.close(); });

  test('initialize で能力交渉できる', async () => {
    const trace = recordingTrace();
    const h = await connector.healthCheck(trace);
    assert.equal(h.ok, true, h.detail);
    assert.match(h.detail, /lab-mcp-demo/);
    assert.equal(h.info?.transport, 'stdio');
    // 送受信フレームが記録されている
    assert.ok(trace.frames.some((f) => f.method === 'initialize' && f.direction === 'out'));
    assert.ok(trace.frames.some((f) => f.method === 'initialize' && f.direction === 'in'));
  });

  test('tools / resources / prompts を能力として取得できる', async () => {
    const caps = await connector.discover();
    const tools = caps.filter((c) => c.kind === 'tool');
    assert.ok(tools.length >= 6, `ツールが少なすぎます: ${tools.length}`);
    assert.ok(tools.every((t) => t.inputSchema?.type === 'object'));
    assert.ok(caps.some((c) => c.kind === 'resource'));
    assert.ok(caps.some((c) => c.kind === 'prompt'));
  });

  test('tools/call でツールを実行できる', async () => {
    const r = await connector.invoke('calc.evaluate', { expression: '12 * (3 + 4) - 5' });
    assert.ok(!r.isError, `予期しないエラー応答: ${r.text}`);
    assert.equal((r.data as { value: number }).value, 79);
  });

  test('structuredContent が data として取り出される', async () => {
    const r = await connector.invoke('kb.search', { query: 'MCP', limit: 2 });
    const data = r.data as { count: number; results: { id: string }[] };
    assert.ok(data.count >= 1);
    assert.ok(data.results[0].id.length > 0);
  });

  test('ツールのエラーは isError で返る (例外にしない)', async () => {
    const r = await connector.invoke('fail.always', { reason: 'テスト' });
    assert.equal(r.isError, true);
    assert.match(r.text, /テスト/);
  });

  test('必須引数の欠落を検知する', async () => {
    const r = await connector.invoke('calc.evaluate', {});
    assert.equal(r.isError, true);
    assert.match(r.text, /expression/);
  });

  test('リソースを読み取れる', async () => {
    const r = await connector.invoke('resource:kb://doc/mcp-overview', {});
    assert.match(r.text, /Model Context Protocol/);
  });

  test('プロンプトを展開できる', async () => {
    const r = await connector.invoke('prompt:incident-review', { symptom: 'タイムアウト多発', protocol: 'mcp' });
    assert.match(r.text, /タイムアウト多発/);
  });

  test('タイムアウトが働く', async () => {
    await assert.rejects(
      () => connector.invoke('echo.delay', { message: 'x', delayMs: 3000 }, { timeoutMs: 300 }),
      /タイムアウト/,
    );
  });
});

/* ------------------------------------------------------------------ */
/* MCP (Streamable HTTP)                                               */
/* ------------------------------------------------------------------ */

describe('MCP コネクタ (Streamable HTTP)', () => {
  let sample: Spawned;
  const connector = new McpConnector(makeRecord({
    id: 'mcp-http-test', kind: 'mcp',
    config: { transport: 'streamable-http', url: `http://127.0.0.1:${MCP_HTTP_PORT}/mcp`, timeoutMs: 20_000 },
  }) as never);

  before(async () => {
    sample = await spawnSample('samples/mcp-demo/server.ts', ['--http', '--port', String(MCP_HTTP_PORT)], `http://127.0.0.1:${MCP_HTTP_PORT}/health`);
  });
  after(async () => { await connector.close(); await sample.stop(); });

  test('HTTP トランスポートでも同じ能力が得られる', async () => {
    const h = await connector.healthCheck();
    assert.equal(h.ok, true, h.detail);
    assert.equal(h.info?.transport, 'streamable-http');
    const caps = await connector.discover();
    assert.ok(caps.filter((c) => c.kind === 'tool').length >= 6);
  });

  test('セッション ID が払い出される', async () => {
    await connector.connect();
    const h = await connector.healthCheck();
    assert.ok(String(h.info?.sessionId ?? '').length > 0, 'Mcp-Session-Id が返っていません');
  });

  test('stdio と同じ計算結果になる', async () => {
    const r = await connector.invoke('calc.evaluate', { expression: '100 / 4 + 1' });
    assert.equal((r.data as { value: number }).value, 26);
  });
});

/* ------------------------------------------------------------------ */
/* A2A                                                                 */
/* ------------------------------------------------------------------ */

describe('A2A コネクタ', () => {
  let sample: Spawned;
  const connector = new A2AConnector(makeRecord({
    id: 'a2a-test', kind: 'a2a',
    config: { baseUrl: `http://127.0.0.1:${A2A_PORT}`, timeoutMs: 30_000, auth: { type: 'none' } },
  }) as never);

  before(async () => {
    sample = await spawnSample('samples/a2a-demo/agent.ts', ['--port', String(A2A_PORT)], `http://127.0.0.1:${A2A_PORT}/health`);
  });
  after(async () => { await sample.stop(); });

  test('Agent Card を取得して skills を能力化できる', async () => {
    const trace = recordingTrace();
    const h = await connector.healthCheck(trace);
    assert.equal(h.ok, true, h.detail);
    const caps = await connector.discover();
    const skills = caps.filter((c) => c.name !== 'message');
    assert.ok(skills.length >= 5);
    assert.ok(skills.some((s) => s.name === 'risk-assess'));
    assert.ok(trace.frames.some((f) => f.method === 'GET agent-card'));
  });

  test('message/send でタスクが completed になる', async () => {
    const r = await connector.invoke('summarize', { text: '一文目です。二文目です。三文目です。', data: { maxSentences: 2 } });
    assert.ok(!r.isError, `予期しないエラー応答: ${r.text}`);
    assert.equal((r.meta as { state: string }).state, 'completed');
    assert.equal(r.text, '一文目です。二文目です。');
  });

  test('DataPart で構造化結果を受け取れる', async () => {
    const r = await connector.invoke('risk-assess', { text: '本番環境で一括削除を行う' });
    const data = r.data as { score: number; level: string; factors: unknown[] };
    assert.ok(data.score > 0.5);
    assert.equal(data.level, 'high');
    assert.ok(data.factors.length >= 2);
  });

  test('message/stream で逐次イベントを受け取れる', async () => {
    const events: string[] = [];
    const r = await connector.invoke('slow-report', { text: '月次レポート', stream: true }, {
      onEvent: (ev) => { events.push(ev.type); },
    });
    assert.ok(events.length >= 3, `イベントが少なすぎます: ${events.join(',')}`);
    assert.ok(events.includes('status-update'));
    assert.ok(events.includes('artifact-update'));
    assert.match(r.text, /レポート/);
  });

  test('tasks/get で状態を照会できる', async () => {
    const r = await connector.invoke('summarize', { text: '照会テスト。' });
    const taskId = (r.meta as { taskId: string }).taskId;
    const task = await connector.raw().getTask(taskId, 10);
    assert.equal(task.id, taskId);
    assert.equal(task.status.state, 'completed');
  });

  test('input-required で対話を継続できる', async () => {
    const first = await connector.invoke('need-input', { text: '集計して' });
    const meta = first.meta as { state: string; taskId: string };
    assert.equal(meta.state, 'input-required');
    const second = await connector.invoke('need-input', { text: '2026-09', taskId: meta.taskId });
    assert.equal((second.meta as { taskId: string }).taskId, meta.taskId);
  });

  test('存在しないタスク ID は TaskNotFound (-32001)', async () => {
    await assert.rejects(
      () => connector.raw().getTask('no-such-task'),
      (e: { code?: number }) => e.code === -32001,
    );
  });

  test('完了済みタスクの取消は拒否される', async () => {
    const r = await connector.invoke('summarize', { text: '取消テスト。' });
    const taskId = (r.meta as { taskId: string }).taskId;
    await assert.rejects(() => connector.cancel(taskId), (e: { code?: number }) => e.code === -32002);
  });
});

/* ------------------------------------------------------------------ */
/* REST API                                                            */
/* ------------------------------------------------------------------ */

describe('REST API コネクタ', () => {
  let sample: Spawned;
  const connector = new ApiConnector(makeRecord({
    id: 'api-test', kind: 'api',
    config: {
      baseUrl: `http://127.0.0.1:${API_PORT}`,
      openapiUrl: `http://127.0.0.1:${API_PORT}/openapi.json`,
      healthPath: '/health',
      retries: 2,
      timeoutMs: 15_000,
    },
  }) as never);

  before(async () => {
    sample = await spawnSample('samples/rest-demo/api.ts', ['--port', String(API_PORT)], `http://127.0.0.1:${API_PORT}/health`);
  });
  after(async () => { await sample.stop(); });

  test('OpenAPI から operation を取り込める', async () => {
    const caps = await connector.discover();
    const ops = caps.filter((c) => c.name !== 'request');
    assert.ok(ops.length >= 6, `operation が少なすぎます: ${ops.length}`);
    assert.ok(ops.some((o) => o.name === 'listProducts'));
    const create = ops.find((o) => o.name === 'createOrder');
    assert.deepEqual(create?.inputSchema?.required?.sort(), ['customer', 'quantity', 'sku']);
  });

  test('クエリ付き GET を実行できる', async () => {
    const r = await connector.invoke('listProducts', { category: 'sensor', limit: 10 });
    const data = r.data as { count: number; items: { sku: string }[] };
    assert.equal(data.count, 2);
    assert.ok(data.items.every((i) => i.sku.startsWith('SN-')));
  });

  test('パスパラメータを埋め込める', async () => {
    const r = await connector.invoke('getInventory', { sku: 'FL-100' });
    assert.equal((r.data as { sku: string }).sku, 'FL-100');
  });

  test('入力スキーマ違反を実行前に弾く', async () => {
    await assert.rejects(() => connector.invoke('createOrder', { sku: 'FL-100' }), /スキーマに適合しません/);
  });

  test('POST でリソースを作成できる', async () => {
    const r = await connector.invoke('createOrder', { sku: 'FL-100', quantity: 2, customer: 'テスト' });
    const order = r.data as { id: string; amount: number };
    assert.match(order.id, /^ORD-/);
    assert.equal(order.amount, 6400);
  });

  test('業務エラー (409) は isError として返る', async () => {
    const r = await connector.invoke('createOrder', { sku: 'SN-010', quantity: 1, customer: 'テスト' });
    assert.equal(r.isError, true);
    assert.equal((r.meta as { status: number }).status, 409);
  });

  test('404 を検知できる', async () => {
    const r = await connector.invoke('request', { method: 'GET', path: '/__none__' });
    assert.equal(r.isError, true);
    assert.equal((r.meta as { status: number }).status, 404);
  });

  test('5xx をリトライで吸収する', async () => {
    await connector.invoke('request', { method: 'POST', path: '/flaky/reset' });
    const r = await connector.invoke('request', { method: 'GET', path: '/flaky', query: { failTimes: 2 } });
    assert.ok(!r.isError, `予期しないエラー応答: ${r.text}`);
    assert.equal((r.data as { attempts: number }).attempts, 3);
  });

  test('認証ヘッダは記録時にマスクされる', async () => {
    const authConnector = new ApiConnector(makeRecord({
      id: 'api-auth-test', kind: 'api',
      config: { baseUrl: `http://127.0.0.1:${API_PORT}`, auth: { type: 'bearer', token: 'super-secret-value' } },
    }) as never);
    const trace = recordingTrace();
    await authConnector.invoke('request', { method: 'GET', path: '/health' }, { trace });
    const outFrame = trace.frames.find((f) => f.direction === 'out');
    const headers = (outFrame?.payload as { headers: Record<string, string> }).headers;
    assert.equal(headers.authorization, '***');
    assert.ok(!JSON.stringify(trace.frames).includes('super-secret-value'));
  });
});

/* ------------------------------------------------------------------ */
/* LLM (mock)                                                          */
/* ------------------------------------------------------------------ */

describe('LLM コネクタ (mock プロバイダ)', () => {
  const connector = new LlmConnector(makeRecord({
    id: 'llm-test', kind: 'llm',
    config: { provider: 'mock', model: 'mock-1' },
  }) as never);

  test('チャットに応答しトークン数を返す', async () => {
    const r = await connector.invoke('chat', { prompt: '自己紹介してください' });
    assert.ok(r.text.length > 0);
    assert.ok((r.usage?.inputTokens ?? 0) > 0);
  });

  test('JSON 形式を指定すると解析可能な出力になる', async () => {
    const r = await connector.invoke('chat', { prompt: '要約してください', responseFormat: 'json' });
    assert.equal(typeof r.data, 'object');
    assert.ok(r.data !== null);
  });

  test('数式はローカル評価で答える', async () => {
    const r = await connector.invoke('chat', { prompt: '3 + 4 * 2 はいくつ?' });
    assert.match(r.text, /11/);
  });

  test('モデル一覧を能力として列挙する', async () => {
    const caps = await connector.discover();
    assert.ok(caps.some((c) => c.name === 'chat'));
    assert.ok(caps.some((c) => c.name.startsWith('model:')));
  });
});
