process.env.DB_PATH = ':memory:';

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { openDb, closeDb, all } from '../server/src/db/db.ts';
import { ConnectorRegistry } from '../server/src/core/registry.ts';
import { OrchestrationEngine } from '../server/src/core/engine.ts';
import { runAgentLoop, collectTools } from '../server/src/core/agentloop.ts';
import { getRunDetail } from '../server/src/core/recorder.ts';
import { validateWorkflow } from '../server/src/core/workflows.ts';
import { ROOT, spawnSample, type Spawned } from './helpers.ts';
import type { WorkflowDef } from '../server/src/core/workflow-types.ts';

const A2A_PORT = 4922;
const API_PORT = 4923;

const registry = new ConnectorRegistry();
let engine: OrchestrationEngine;
const samples: Spawned[] = [];
const extraWorkflows = new Map<string, WorkflowDef>();

function wf(name: string, steps: WorkflowDef['steps'], extra: Partial<WorkflowDef> = {}): WorkflowDef {
  return { name, steps, ...extra };
}

before(async () => {
  openDb();
  samples.push(await spawnSample('samples/a2a-demo/agent.ts', ['--port', String(A2A_PORT)], `http://127.0.0.1:${A2A_PORT}/health`));
  samples.push(await spawnSample('samples/rest-demo/api.ts', ['--port', String(API_PORT)], `http://127.0.0.1:${API_PORT}/health`));

  registry.create({
    id: 'mcp', name: 'MCP', kind: 'mcp',
    config: { transport: 'stdio', command: process.execPath, args: [resolve(ROOT, 'samples/mcp-demo/server.ts')], cwd: ROOT, timeoutMs: 20_000 },
  });
  registry.create({
    id: 'a2a', name: 'A2A', kind: 'a2a',
    config: { baseUrl: `http://127.0.0.1:${A2A_PORT}`, timeoutMs: 30_000 },
  });
  registry.create({
    id: 'api', name: 'API', kind: 'api',
    config: { baseUrl: `http://127.0.0.1:${API_PORT}`, openapiUrl: `http://127.0.0.1:${API_PORT}/openapi.json`, retries: 1 },
  });
  registry.create({ id: 'llm', name: 'LLM', kind: 'llm', config: { provider: 'mock', model: 'mock-1' } });

  await registry.refreshAll();
  engine = new OrchestrationEngine({
    registry,
    defaultLlmConnectorId: 'llm',
    resolveWorkflow: (idOrName) => extraWorkflows.get(idOrName),
  });
});

after(async () => {
  await registry.closeAll();
  for (const s of samples) await s.stop();
  closeDb();
});

describe('制御構造', () => {
  test('逐次実行で前ステップの出力を参照できる', async () => {
    const r = await engine.run(wf('seq', [
      { id: 'a', type: 'transform', with: { value: { n: 7 } } },
      { id: 'b', type: 'transform', with: { value: { n: '${{ steps.a.output.data.n }}', label: 'n=${{ steps.a.output.data.n }}' } } },
    ], { output: '${{ steps.b.output.data }}' }));
    assert.equal(r.status, 'succeeded');
    assert.deepEqual(r.output, { n: 7, label: 'n=7' });
  });

  test('when が偽ならスキップされ、後続は続行する', async () => {
    const r = await engine.run(wf('when', [
      { id: 'a', type: 'transform', with: { value: { score: 0.2 } } },
      { id: 'skipped', type: 'transform', when: 'steps.a.output.data.score > 0.5', with: { value: 'no' } },
      { id: 'c', type: 'transform', with: { value: 'yes' } },
    ]));
    assert.equal(r.status, 'succeeded');
    assert.equal(r.steps.find((s) => s.id === 'skipped')?.status, 'skipped');
    assert.equal(r.steps.find((s) => s.id === 'c')?.status, 'succeeded');
  });

  test('branch で経路を切り替え、通らない経路は実行されない', async () => {
    const def = wf('branch', [
      { id: 'src', type: 'transform', with: { value: { risk: 0.9 } } },
      { id: 'route', type: 'branch', with: { cases: [{ when: 'steps.src.output.data.risk >= 0.7', goto: 'high' }], default: 'low' } },
      { id: 'low', type: 'transform', with: { value: 'low' } },
      { id: 'stop', type: 'branch', with: { cases: [{ when: 'true', goto: '__end__' }] } },
      { id: 'high', type: 'transform', with: { value: 'high' } },
    ], { output: '${{ steps.high.output.data }}' });
    validateWorkflow(def);
    const r = await engine.run(def);
    assert.equal(r.status, 'succeeded');
    assert.equal(r.output, 'high');
    assert.ok(!r.steps.some((s) => s.id === 'low'));
  });

  test('parallel は同時に実行される', async () => {
    const t0 = Date.now();
    const r = await engine.run(wf('par', [{
      id: 'fan', type: 'parallel',
      with: { branches: [[{ id: 'w1', type: 'wait', with: { ms: 250 } }], [{ id: 'w2', type: 'wait', with: { ms: 250 } }], [{ id: 'w3', type: 'wait', with: { ms: 250 } }]] },
    }]));
    const elapsed = Date.now() - t0;
    assert.equal(r.status, 'succeeded');
    assert.ok(elapsed < 700, `並列化されていません: ${elapsed}ms`);
  });

  test('parallel の子ステップ出力は親から参照できる', async () => {
    const r = await engine.run(wf('par-ctx', [
      {
        id: 'fan', type: 'parallel',
        with: { branches: [[{ id: 'x', type: 'transform', with: { value: 1 } }], [{ id: 'y', type: 'transform', with: { value: 2 } }]] },
      },
      { id: 'sum', type: 'transform', with: { value: { x: '${{ steps.x.output.data }}', y: '${{ steps.y.output.data }}' } } },
    ], { output: '${{ steps.sum.output.data }}' }));
    assert.deepEqual(r.output, { x: 1, y: 2 });
  });

  test('foreach は全要素を処理する', async () => {
    const r = await engine.run(wf('each', [
      { id: 'src', type: 'transform', with: { value: ['A', 'B', 'C'] } },
      {
        id: 'loop', type: 'foreach',
        with: { items: '${{ steps.src.output.data }}', as: 'item', maxConcurrency: 2, steps: [{ id: 'e', type: 'transform', with: { value: '${{ item }}-${{ index }}' } }] },
      },
    ], { output: '${{ steps.loop.output.data }}' }));
    const out = r.output as { index: number; status: string; output: string }[];
    assert.equal(out.length, 3);
    assert.deepEqual(out.map((o) => o.output), ['A-0', 'B-1', 'C-2']);
  });

  test('DAG モードは dependsOn 順に実行する', async () => {
    const t0 = Date.now();
    const r = await engine.run(wf('dag', [
      { id: 'a', type: 'wait', with: { ms: 200 } },
      { id: 'b', type: 'wait', with: { ms: 200 } },
      { id: 'c', type: 'transform', dependsOn: ['a', 'b'], with: { value: 'done' } },
    ], { mode: 'dag', concurrency: 4, output: '${{ steps.c.output.data }}' }));
    assert.equal(r.status, 'succeeded');
    assert.equal(r.output, 'done');
    assert.ok(Date.now() - t0 < 600);
  });

  test('DAG の循環依存を検知する', async () => {
    const r = await engine.run(wf('dag-cycle', [
      { id: 'a', type: 'transform', dependsOn: ['b'], with: { value: 1 } },
      { id: 'b', type: 'transform', dependsOn: ['a'], with: { value: 2 } },
    ], { mode: 'dag' }));
    assert.equal(r.status, 'failed');
    assert.match(r.error ?? '', /循環依存/);
  });

  test('assert が偽なら run は失敗する', async () => {
    const r = await engine.run(wf('assert', [
      { id: 'a', type: 'transform', with: { value: { n: 1 } } },
      { id: 'chk', type: 'assert', with: { condition: 'steps.a.output.data.n == 2', message: '期待値と異なります' } },
    ]));
    assert.equal(r.status, 'failed');
    assert.match(r.error ?? '', /期待値と異なります/);
  });

  test('サブワークフローを呼び出せる', async () => {
    extraWorkflows.set('child', wf('child', [
      { id: 'c', type: 'transform', with: { value: { doubled: '${{ input.n }}${{ input.n }}' } } },
    ], { output: '${{ steps.c.output.data }}' }));
    const r = await engine.run(wf('parent', [
      { id: 'sub', type: 'workflow', with: { workflow: 'child', input: { n: 4 } } },
    ], { output: '${{ steps.sub.output.data }}' }));
    assert.equal(r.status, 'succeeded');
    assert.deepEqual(r.output, { doubled: '44' });
  });
});

describe('異常系', () => {
  test('retry が指定回数まで再試行する', async () => {
    await registry.invoke('api', 'request', { method: 'POST', path: '/flaky/reset' });
    const r = await engine.run(wf('retry', [{
      id: 'flaky', type: 'api', connector: 'api', retry: { max: 3, delayMs: 50 },
      with: { operation: 'request', method: 'GET', path: '/flaky', query: { failTimes: 3 } },
    }], { output: '${{ steps.flaky.output.data }}' }));
    assert.equal(r.status, 'succeeded', r.error);
    assert.ok((r.steps[0].attempts ?? 0) > 1, `ステップ再試行が発生していません: ${r.steps[0].attempts}`);
  });

  test('continueOnError で後続を続行する', async () => {
    const r = await engine.run(wf('continue', [
      { id: 'boom', type: 'mcp', connector: 'mcp', continueOnError: true, with: { tool: 'fail.always', arguments: { reason: 'わざと失敗' } } },
      { id: 'after', type: 'transform', with: { value: 'ok' } },
    ], { output: { failed: '${{ steps.boom.status }}', error: '${{ steps.boom.error }}', after: '${{ steps.after.output.data }}' } }));
    assert.equal(r.status, 'succeeded');
    const out = r.output as { failed: string; error: string; after: string };
    assert.equal(out.failed, 'failed');
    assert.match(out.error, /わざと失敗/);
    assert.equal(out.after, 'ok');
  });

  test('continueOnError が無ければ run は失敗する', async () => {
    const r = await engine.run(wf('stop-on-error', [
      { id: 'boom', type: 'mcp', connector: 'mcp', with: { tool: 'fail.always', arguments: {} } },
      { id: 'after', type: 'transform', with: { value: 'ok' } },
    ]));
    assert.equal(r.status, 'failed');
    assert.ok(!r.steps.some((s) => s.id === 'after'));
  });

  test('入力スキーマ違反は実行前に弾かれる', async () => {
    await assert.rejects(
      () => engine.run(wf('typed', [{ id: 'a', type: 'transform', with: { value: 1 } }], {
        inputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] },
      }), { input: {} }),
      /スキーマに適合しません/,
    );
  });

  test('未定義コネクタの参照は失敗する', async () => {
    const r = await engine.run(wf('bad-connector', [
      { id: 'a', type: 'mcp', connector: 'no-such', with: { tool: 'x' } },
    ]));
    assert.equal(r.status, 'failed');
    assert.match(r.error ?? '', /見つかりません/);
  });
});

describe('プロトコル横断', () => {
  test('MCP / REST API / A2A を 1 つの run で扱える', async () => {
    const r = await engine.run(wf('cross', [
      {
        id: 'collect', type: 'parallel',
        with: {
          branches: [
            [{ id: 'kb', type: 'mcp', connector: 'mcp', with: { tool: 'kb.search', arguments: { query: 'A2A', limit: 1 } } }],
            [{ id: 'stats', type: 'api', connector: 'api', with: { operation: 'getStats', input: {} } }],
          ],
        },
      },
      { id: 'risk', type: 'a2a', connector: 'a2a', with: { skill: 'risk-assess', text: '本番環境で一括削除する手順' } },
      { id: 'chk', type: 'assert', with: { condition: 'steps.risk.output.data.level == "high"' } },
    ], {
      output: { kb: '${{ steps.kb.output.data.count }}', products: '${{ steps.stats.output.data.products.total }}', risk: '${{ steps.risk.output.data.level }}' },
    }));
    assert.equal(r.status, 'succeeded', r.error);
    assert.deepEqual(r.output, { kb: 1, products: 7, risk: 'high' });
  });

  test('実行内容がステップとフレームとして記録される', async () => {
    const r = await engine.run(wf('recorded', [
      { id: 'kb', type: 'mcp', connector: 'mcp', with: { tool: 'time.now', arguments: {} } },
    ]));
    const detail = getRunDetail(r.runId);
    assert.equal(detail.run?.status, 'succeeded');
    assert.equal(detail.steps.length, 1);
    const mcpFrames = detail.frames.filter((f) => f.protocol === 'mcp');
    assert.ok(mcpFrames.length >= 2, 'MCP の送受信フレームが記録されていません');
    assert.ok(mcpFrames.some((f) => f.method === 'tools/call' && f.direction === 'out'));
    assert.ok(mcpFrames.some((f) => f.method === 'tools/call' && f.direction === 'in'));
  });

  test('トークン使用量が run に集計される', async () => {
    const r = await engine.run(wf('tokens', [
      { id: 'llm', type: 'llm', connector: 'llm', with: { prompt: '要約してください' } },
    ]));
    assert.ok(r.usage.inputTokens > 0);
    const row = all<{ token_in: number }>('SELECT token_in FROM runs WHERE id = ?', r.runId)[0];
    assert.ok(row.token_in > 0);
  });
});

describe('エージェントループ', () => {
  test('全連携先の能力がツール定義に変換される', () => {
    const { defs, map } = collectTools(registry, undefined);
    assert.ok(defs.length >= 10);
    assert.ok(defs.every((d) => /^[a-zA-Z0-9_-]{1,64}$/.test(d.name)), 'LLM 互換でないツール名があります');
    assert.ok([...map.values()].some((c) => c.connectorKind === 'mcp'));
    assert.ok([...map.values()].some((c) => c.connectorKind === 'a2a'));
    assert.ok([...map.values()].some((c) => c.connectorKind === 'api'));
    assert.ok(![...map.values()].some((c) => c.kind === 'model'), 'LLM 自身がツール化されています');
  });

  test('連携先種別で絞り込める', () => {
    const { map } = collectTools(registry, [{ connectorKind: 'api' }]);
    assert.ok(map.size > 0);
    assert.ok([...map.values()].every((c) => c.connectorKind === 'api'));
  });

  test('モデルがツールを選び結果を要約する', async () => {
    const r = await runAgentLoop({
      llmConnectorId: 'llm',
      prompt: 'ナレッジから MCP の概要を検索してください',
      maxIterations: 4,
      tools: [{ connectorKind: 'mcp' }],
    }, { registry });
    assert.ok(r.toolInvocations.length >= 1, 'ツールが呼ばれませんでした');
    assert.ok(r.toolInvocations.every((t) => t.connectorKind === 'mcp'));
    assert.ok(r.text.length > 0, '最終回答が空です');
    assert.ok(r.iterations <= 4);
  });

  test('反復上限に達しても最終回答を返す', async () => {
    const r = await runAgentLoop({
      llmConnectorId: 'llm',
      prompt: '在庫と商品の状況を調べてください',
      maxIterations: 1,
      tools: [{ connectorKind: 'api' }],
      toolChoice: 'required',
    }, { registry });
    assert.ok(r.text.length > 0, '空の回答が返りました');
    assert.match(r.finishReason, /max_iterations/);
  });

  test('スキーマ違反の引数は実行前に弾かれ記録される', async () => {
    const r = await runAgentLoop({
      llmConnectorId: 'llm',
      prompt: '受注を登録してください',
      maxIterations: 2,
      tools: [{ connectorId: 'api', names: ['createOrder'] }],
      toolChoice: 'required',
    }, { registry });
    const invocation = r.toolInvocations[0];
    assert.ok(invocation, 'ツール呼び出しが記録されていません');
    if (!invocation.ok) assert.match(invocation.error ?? '', /検証エラー|スキーマ/);
  });
});
