process.env.DB_PATH = ':memory:';
process.env.MCP_DEMO_PORT = '4931';
process.env.A2A_DEMO_PORT = '4932';
process.env.REST_DEMO_PORT = '4933';

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../server/src/index.ts';
import { spawnSample, type Spawned } from './helpers.ts';

const PORT = 4930;
const BASE = `http://127.0.0.1:${PORT}`;

let app: { close: () => Promise<void> };
const samples: Spawned[] = [];

async function api<T = Record<string, unknown>>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

async function rpc(path: string, method: string, params?: unknown): Promise<Record<string, unknown>> {
  return api(path, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }) });
}

before(async () => {
  samples.push(await spawnSample('samples/mcp-demo/server.ts', ['--http', '--port', '4931'], 'http://127.0.0.1:4931/health'));
  samples.push(await spawnSample('samples/a2a-demo/agent.ts', ['--port', '4932'], 'http://127.0.0.1:4932/health'));
  samples.push(await spawnSample('samples/rest-demo/api.ts', ['--port', '4933'], 'http://127.0.0.1:4933/health'));
  app = await start({ port: PORT });
  await api('/api/connectors/discover-all', { method: 'POST', body: '{}' });
});

after(async () => {
  await app.close();
  for (const s of samples) await s.stop();
});

describe('管理 API', () => {
  test('概要を取得できる', async () => {
    const o = await api<{ connectors: { total: number; byKind: Record<string, number> }; workflows: number; capabilities: { total: number } }>('/api/overview');
    assert.equal(o.connectors.byKind.mcp, 2);
    assert.equal(o.connectors.byKind.a2a, 1);
    assert.equal(o.connectors.byKind.api, 1);
    assert.ok(o.workflows >= 6);
    assert.ok(o.capabilities.total >= 30);
  });

  test('能力一覧を種別で絞り込める', async () => {
    const r = await api<{ items: { connectorKind: string }[] }>('/api/capabilities?connectorKind=mcp');
    assert.ok(r.items.length >= 12);
    assert.ok(r.items.every((i) => i.connectorKind === 'mcp'));
  });

  test('コネクタ設定の秘匿値はマスクされる', async () => {
    await api('/api/connectors', {
      method: 'POST',
      body: JSON.stringify({ id: 'secret-api', name: '秘匿テスト', kind: 'api', config: { baseUrl: 'http://example.invalid', auth: { type: 'bearer', token: 'TOP-SECRET' } } }),
    });
    const list = await api<{ items: { id: string; config: Record<string, unknown> }[] }>('/api/connectors');
    const found = list.items.find((c) => c.id === 'secret-api');
    assert.equal((found?.config.auth as { token: string }).token, '***');
    assert.ok(!JSON.stringify(list).includes('TOP-SECRET'));
    await api('/api/connectors/secret-api', { method: 'DELETE' });
  });

  test('能力を単発で実行できる', async () => {
    const r = await api<{ data: { value: number } }>('/api/connectors/mcp-demo-stdio/invoke', {
      method: 'POST',
      body: JSON.stringify({ capability: 'calc.evaluate', input: { expression: '6 * 7' } }),
    });
    assert.equal(r.data.value, 42);
  });

  test('ワークフローの検証 API が誤りを返す', async () => {
    const bad = await api<{ valid: boolean; issues: string[] }>('/api/workflows/validate', {
      method: 'POST',
      body: JSON.stringify({ name: 'bad', steps: [{ id: 'a', type: 'mcp' }] }),
    });
    assert.equal(bad.valid, false);
    assert.match(bad.issues.join(' '), /connector/);
  });

  test('定義を保存せず実行できる (run-adhoc)', async () => {
    const r = await api<{ status: string; output: unknown }>('/api/workflows/run-adhoc', {
      method: 'POST',
      body: JSON.stringify({
        definition: {
          name: 'adhoc',
          steps: [{ id: 'a', type: 'mcp', connector: 'mcp-demo-stdio', with: { tool: 'calc.evaluate', arguments: { expression: '2+2' } } }],
          output: '${{ steps.a.output.data.value }}',
        },
      }),
    });
    assert.equal(r.status, 'succeeded');
    assert.equal(r.output, 4);
  });
});

describe('ワークフロー実行と記録', () => {
  test('同梱ワークフローがすべて成功する', async () => {
    const list = await api<{ items: { id: string; name: string }[] }>('/api/workflows');
    assert.ok(list.items.length >= 6);
    for (const w of list.items) {
      const r = await api<{ status: string; error?: string }>(`/api/workflows/${w.id}/run`, { method: 'POST', body: '{"input":{}}' });
      assert.equal(r.status, 'succeeded', `${w.name}: ${r.error ?? ''}`);
    }
  });

  test('run 詳細にステップとプロトコルフレームが残る', async () => {
    const runs = await api<{ items: { id: string }[] }>('/api/runs?limit=1');
    const detail = await api<{ run: Record<string, unknown>; steps: unknown[]; frames: { protocol: string }[] }>(`/api/runs/${runs.items[0].id}`);
    assert.ok(detail.steps.length > 0);
    assert.ok(detail.frames.length > 0);
  });

  test('プロトコル別にフレームを検索できる', async () => {
    for (const p of ['mcp', 'a2a', 'http', 'llm']) {
      const r = await api<{ items: unknown[] }>(`/api/frames?protocol=${p}&limit=5`);
      assert.ok(r.items.length > 0, `${p} のフレームが記録されていません`);
    }
  });

  test('SSE でステップ進行を受け取れる', async () => {
    const res = await fetch(`${BASE}/api/workflows/wf-dag-parallel/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: '{"input":{}}',
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    const events = text.split('\n').filter((l) => l.startsWith('event: ')).map((l) => l.slice(7));
    assert.ok(events.includes('step.start'));
    assert.ok(events.includes('step.end'));
    assert.ok(events.includes('result'));
  });
});

describe('A2A サーバとしての公開', () => {
  test('Agent Card がワークフローをスキルとして列挙する', async () => {
    const card = await api<{ protocolVersion: string; url: string; capabilities: { streaming: boolean }; skills: { id: string }[] }>('/.well-known/agent-card.json');
    assert.equal(card.protocolVersion, '0.3.0');
    assert.equal(card.url, `${BASE}/a2a`);
    assert.equal(card.capabilities.streaming, true);
    assert.ok(card.skills.length >= 6);
    assert.ok(card.skills.some((s) => s.id === 'cross-protocol-report'));
  });

  test('message/send でワークフローが実行される', async () => {
    const r = await rpc('/a2a', 'message/send', {
      message: {
        kind: 'message', role: 'user', messageId: 'm1',
        parts: [{ kind: 'text', text: 'レポート作成' }, { kind: 'data', data: { topic: 'テスト主題', category: 'parts' } }],
        metadata: { skillId: 'cross-protocol-report' },
      },
    });
    const task = r.result as { status: { state: string }; artifacts: { parts: { kind: string; data?: Record<string, unknown> }[]; metadata: { runId: string } }[] };
    assert.equal(task.status.state, 'completed');
    assert.equal(task.artifacts.length, 1);
    const dataPart = task.artifacts[0].parts.find((p) => p.kind === 'data');
    assert.equal(dataPart?.data?.主題, 'テスト主題');
    assert.match(task.artifacts[0].metadata.runId, /^run_/);
  });

  test('tasks/get でタスクを再取得できる', async () => {
    const sent = await rpc('/a2a', 'message/send', {
      message: { kind: 'message', role: 'user', messageId: 'm2', parts: [{ kind: 'text', text: '実行' }], metadata: { skillId: 'wf-dag-parallel' } },
    });
    const taskId = (sent.result as { id: string }).id;
    const got = await rpc('/a2a', 'tasks/get', { id: taskId });
    assert.equal((got.result as { id: string }).id, taskId);
  });

  test('未知のスキルは rejected になる', async () => {
    const r = await rpc('/a2a', 'message/send', {
      message: { kind: 'message', role: 'user', messageId: 'm3', parts: [{ kind: 'text', text: 'x' }], metadata: { skillId: 'no-such-skill' } },
    });
    assert.equal((r.result as { status: { state: string } }).status.state, 'rejected');
  });

  test('未知のタスク ID は -32001', async () => {
    const r = await rpc('/a2a', 'tasks/get', { id: 'nope' });
    assert.equal((r.error as { code: number }).code, -32001);
  });

  test('message/stream が状態遷移を配信する', async () => {
    const res = await fetch(`${BASE}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'message/stream',
        params: { message: { kind: 'message', role: 'user', messageId: 'm4', parts: [{ kind: 'text', text: '実行' }], metadata: { skillId: 'wf-dag-parallel' } } },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const body = await res.text();
    const frames = body.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)) as { result: { kind: string; status?: { state: string } } });
    const kinds = frames.map((f) => f.result.kind);
    assert.ok(kinds.includes('status-update'));
    assert.ok(kinds.includes('artifact-update'));
    assert.equal(frames.at(-1)?.result.status?.state, 'completed');
  });
});

describe('MCP サーバとしての公開', () => {
  test('initialize と tools/list', async () => {
    const init = await rpc('/mcp', 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, 'ai-orchestration-lab');
    const list = await rpc('/mcp', 'tools/list');
    const tools = (list.result as { tools: { name: string; inputSchema: { type: string } }[] }).tools;
    assert.ok(tools.some((t) => t.name === 'cross_protocol_report'));
    assert.ok(tools.some((t) => t.name === 'lab_list_capabilities'));
    assert.ok(tools.every((t) => /^[a-zA-Z0-9_-]{1,64}$/.test(t.name)));
  });

  test('tools/call でワークフローを実行できる', async () => {
    const r = await rpc('/mcp', 'tools/call', { name: 'run_wf-dag-parallel', arguments: {} });
    const res = r.result as { isError?: boolean; structuredContent: { status: string } };
    assert.ok(!res.isError);
    assert.equal(res.structuredContent.status, 'succeeded');
  });

  test('lab_invoke_capability で任意の連携先を叩ける', async () => {
    const r = await rpc('/mcp', 'tools/call', {
      name: 'lab_invoke_capability',
      arguments: { connectorId: 'api-demo', capability: 'getInventory', input: { sku: 'FL-200' } },
    });
    const res = r.result as { structuredContent: { sku: string } };
    assert.equal(res.structuredContent.sku, 'FL-200');
  });

  test('resources から実行記録を読める', async () => {
    const list = await rpc('/mcp', 'resources/list');
    const resources = (list.result as { resources: { uri: string }[] }).resources;
    assert.ok(resources.some((r) => r.uri === 'lab://capabilities'));
    const runUri = resources.find((r) => r.uri.startsWith('lab://runs/'))?.uri;
    assert.ok(runUri, 'run リソースがありません');
    const read = await rpc('/mcp', 'resources/read', { uri: runUri });
    const contents = (read.result as { contents: { text: string }[] }).contents;
    assert.ok(JSON.parse(contents[0].text).steps.length > 0);
  });

  test('未知のメソッドは -32601', async () => {
    const r = await rpc('/mcp', 'no/such/method');
    assert.equal((r.error as { code: number }).code, -32601);
  });
});

describe('能力検証とレポート', () => {
  test('プローブ一式が合格する', async () => {
    const summary = await api<{ passed: number; failed: number; skipped: number; results: { probeId: string; status: string; detail: string }[] }>(
      '/api/probes/run', { method: 'POST', body: JSON.stringify({ target: 'all' }) },
    );
    const failures = summary.results.filter((r) => r.status === 'fail');
    assert.equal(failures.length, 0, `不合格: ${failures.map((f) => `${f.probeId}(${f.detail})`).join(' / ')}`);
    assert.ok(summary.passed >= 40, `合格数が少なすぎます: ${summary.passed}`);
  });

  test('能力マトリクスを取得できる', async () => {
    const m = await api<{ probes: unknown[]; rows: { status: string }[] }>('/api/probes/matrix');
    assert.ok(m.probes.length >= 20);
    assert.ok(m.rows.length >= 40);
  });

  test('Markdown レポートを生成できる', async () => {
    const md = await api<string>('/api/report');
    assert.match(md, /# AI連携オーケストレーション検証レポート/);
    assert.match(md, /## 3. 能力検証マトリクス/);
    assert.match(md, /MCP サーバ連携/);
    assert.match(md, /A2A エージェント連携/);
    assert.match(md, /REST API 連携/);
  });

  test('検証メモを登録して取得できる', async () => {
    const created = await api<{ id: string }>('/api/notes', {
      method: 'POST',
      body: JSON.stringify({ title: 'A2A ストリーミングは実用可能', body: '9 イベント受信を確認', verdict: 'works', subjectType: 'connector', subjectId: 'a2a-demo' }),
    });
    assert.ok(created.id);
    const list = await api<{ items: { id: string; verdict: string }[] }>('/api/notes');
    assert.ok(list.items.some((n) => n.id === created.id && n.verdict === 'works'));
  });
});
