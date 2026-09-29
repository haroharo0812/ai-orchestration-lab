import { OrchestrationEngine } from '../core/engine.ts';
import type { ConnectorRegistry } from '../core/registry.ts';
import type { WorkflowDef } from '../core/workflow-types.ts';
import type { ProbeOutcome } from './catalog.ts';

export interface EngineProbe {
  id: string;
  category: string;
  title: string;
  question: string;
  run(engine: OrchestrationEngine, registry: ConnectorRegistry): Promise<ProbeOutcome>;
}

const pass = (detail: string, evidence?: unknown): ProbeOutcome => ({ status: 'pass', detail, evidence });
const fail = (detail: string, evidence?: unknown): ProbeOutcome => ({ status: 'fail', detail, evidence });
const skip = (detail: string, evidence?: unknown): ProbeOutcome => ({ status: 'skip', detail, evidence });

function wf(name: string, steps: WorkflowDef['steps'], extra: Partial<WorkflowDef> = {}): WorkflowDef {
  return { name, steps, ...extra };
}

/**
 * オーケストレーション機能そのものの検証。
 * 外部連携に依存しないステップ (transform / branch / parallel / foreach / assert) で
 * 制御構造が意図通り動くことを確かめる。
 */
export const ENGINE_PROBES: EngineProbe[] = [
  {
    id: 'engine.sequential', category: '制御構造', title: '逐次実行と前ステップ参照',
    question: '前のステップの出力を次のステップで参照できるか',
    run: async (engine) => {
      const r = await engine.run(wf('probe-sequential', [
        { id: 'a', type: 'transform', with: { value: { n: 21 } } },
        { id: 'b', type: 'transform', with: { value: { doubled: '${{ steps.a.output.data.n }}' } } },
        { id: 'check', type: 'assert', with: { condition: "steps.b.output.data.doubled == '21'", message: '前ステップの値を参照できませんでした' } },
      ], { output: '${{ steps.b.output.data }}' }), { trigger: 'probe' });
      return r.status === 'succeeded'
        ? pass('3 ステップを順に実行し、前ステップ出力を参照できました', r.output)
        : fail(r.error ?? '失敗', r.steps);
    },
  },
  {
    id: 'engine.condition', category: '制御構造', title: 'when によるステップスキップ',
    question: '条件が偽のステップを飛ばせるか',
    run: async (engine) => {
      const r = await engine.run(wf('probe-when', [
        { id: 'a', type: 'transform', with: { value: { score: 0.2 } } },
        { id: 'skipped', type: 'transform', when: 'steps.a.output.data.score > 0.8', with: { value: 'これは実行されない' } },
        { id: 'done', type: 'transform', with: { value: 'ok' } },
      ]), { trigger: 'probe' });
      const skippedStep = r.steps.find((s) => s.id === 'skipped');
      return r.status === 'succeeded' && skippedStep?.status === 'skipped'
        ? pass('条件が偽のステップを skipped として記録しました')
        : fail(`スキップされませんでした (status=${skippedStep?.status})`, r.steps);
    },
  },
  {
    id: 'engine.branch', category: '制御構造', title: 'branch による分岐と goto',
    question: '条件によって実行経路を切り替えられるか',
    run: async (engine) => {
      const r = await engine.run(wf('probe-branch', [
        { id: 'score', type: 'transform', with: { value: { risk: 0.9 } } },
        { id: 'route', type: 'branch', with: { cases: [{ when: 'steps.score.output.data.risk >= 0.7', goto: 'high' }], default: 'low' } },
        { id: 'low', type: 'transform', with: { value: 'low-path' } },
        { id: 'endLow', type: 'branch', with: { cases: [{ when: 'true', goto: '__end__' }] } },
        { id: 'high', type: 'transform', with: { value: 'high-path' } },
      ], { output: '${{ steps.high.output.data }}' }), { trigger: 'probe' });
      const tookHigh = r.steps.some((s) => s.id === 'high' && s.status === 'succeeded');
      const skippedLow = !r.steps.some((s) => s.id === 'low');
      return r.status === 'succeeded' && tookHigh && skippedLow
        ? pass('high 経路へ分岐し、low 経路は実行されませんでした', r.output)
        : fail(`分岐が期待通りではありません (high=${tookHigh}, lowSkipped=${skippedLow})`, r.steps.map((s) => s.id));
    },
  },
  {
    id: 'engine.parallel', category: '制御構造', title: 'parallel による並列実行',
    question: '独立した処理を同時に走らせられるか',
    run: async (engine) => {
      const t0 = Date.now();
      const r = await engine.run(wf('probe-parallel', [{
        id: 'fan', type: 'parallel',
        with: {
          branches: [
            [{ id: 'w1', type: 'wait', with: { ms: 300 } }],
            [{ id: 'w2', type: 'wait', with: { ms: 300 } }],
            [{ id: 'w3', type: 'wait', with: { ms: 300 } }],
          ],
        },
      }]), { trigger: 'probe' });
      const elapsed = Date.now() - t0;
      return r.status === 'succeeded' && elapsed < 800
        ? pass(`3 ブランチ (各 300ms) を ${elapsed}ms で完了 = 並列動作`, { elapsed })
        : fail(`並列化されていない可能性があります (${elapsed}ms)`, { elapsed, status: r.status, error: r.error });
    },
  },
  {
    id: 'engine.foreach', category: '制御構造', title: 'foreach による反復と同時実行数制御',
    question: '配列の各要素に同じ処理を適用できるか',
    run: async (engine) => {
      const r = await engine.run(wf('probe-foreach', [
        { id: 'src', type: 'transform', with: { value: ['A', 'B', 'C'] } },
        {
          id: 'loop', type: 'foreach',
          with: {
            items: '${{ steps.src.output.data }}',
            as: 'item',
            maxConcurrency: 2,
            steps: [{ id: 'echo', type: 'transform', with: { value: 'item=${{ item }} index=${{ index }}' } }],
          },
        },
      ], { output: '${{ steps.loop.output.data }}' }), { trigger: 'probe' });
      const out = r.output as { status: string }[] | null;
      return r.status === 'succeeded' && Array.isArray(out) && out.length === 3 && out.every((o) => o.status === 'succeeded')
        ? pass('3 要素すべてを処理しました (同時実行数 2)', out)
        : fail(r.error ?? '反復が期待通りではありません', r.output);
    },
  },
  {
    id: 'engine.retry', category: '異常系', title: 'retry とバックオフ',
    question: '失敗ステップを自動再試行できるか',
    run: async (engine, registry) => {
      const api = registry.list('api').find((c) => (c.config.probe as { retryPath?: string } | undefined)?.retryPath);
      if (!api) return skip('リトライ検証用の API コネクタ (config.probe.retryPath) がありません');
      const retryPath = (api.config.probe as { retryPath: string }).retryPath;
      // コネクタ側にも内部リトライがあるため、ステップ側の再試行まで届く失敗回数を指定する
      const connectorRetries = Number(api.config.retries ?? 1);
      const failTimes = connectorRetries + 2;
      const r = await engine.run(wf('probe-retry', [
        { id: 'reset', type: 'api', connector: api.id, with: { operation: 'request', method: 'POST', path: `${retryPath}/reset` } },
        {
          id: 'flaky', type: 'api', connector: api.id, retry: { max: 3, delayMs: 100, backoff: 2 },
          with: { operation: 'request', method: 'GET', path: retryPath, query: { failTimes } },
        },
      ], { output: '${{ steps.flaky.output.data }}' }), { trigger: 'probe' });
      const step = r.steps.find((s) => s.id === 'flaky');
      const attempts = (r.output as { attempts?: number } | null)?.attempts ?? 0;
      return r.status === 'succeeded' && (step?.attempts ?? 0) > 1
        ? pass(`ステップ再試行 ${step?.attempts} 回 / HTTP 呼び出し ${attempts} 回で成功しました (${failTimes} 回連続の 503 から回復)`, r.output)
        : fail(r.error ?? `再試行が働きませんでした (ステップ試行=${step?.attempts}, HTTP 呼び出し=${attempts})`, r.steps);
    },
  },
  {
    id: 'engine.continueOnError', category: '異常系', title: 'continueOnError で部分失敗を許容できる',
    question: '一部の連携先が落ちても run を完走できるか',
    run: async (engine, registry) => {
      const mcp = registry.list('mcp')[0];
      if (!mcp) return skip('MCP コネクタが登録されていません');
      const failTool = registry.capabilities({ connectorId: mcp.id, kind: 'tool' }).find((c) => /fail/i.test(c.name));
      if (!failTool) return skip('失敗を返すツールが無いため検証できません');
      const r = await engine.run(wf('probe-continue', [
        { id: 'boom', type: 'mcp', connector: mcp.id, continueOnError: true, with: { tool: failTool.name, arguments: { reason: '検証用の失敗' } } },
        { id: 'after', type: 'transform', with: { value: '後続ステップは実行された' } },
      ], { output: { failed: '${{ steps.boom.status }}', after: '${{ steps.after.output.data }}' } }), { trigger: 'probe' });
      const boom = r.steps.find((s) => s.id === 'boom');
      const after = r.steps.find((s) => s.id === 'after');
      return r.status === 'succeeded' && boom?.status === 'failed' && after?.status === 'succeeded'
        ? pass('失敗ステップを記録したうえで後続を実行し、run 全体は成功しました', r.output)
        : fail(`期待と異なります (boom=${boom?.status}, after=${after?.status}, run=${r.status})`, r.steps);
    },
  },
  {
    id: 'engine.dag', category: '制御構造', title: 'DAG モードの依存解決',
    question: 'dependsOn に従って依存順で並列実行できるか',
    run: async (engine) => {
      const t0 = Date.now();
      const r = await engine.run(wf('probe-dag', [
        { id: 'a', type: 'wait', with: { ms: 200 } },
        { id: 'b', type: 'wait', with: { ms: 200 } },
        { id: 'c', type: 'transform', dependsOn: ['a', 'b'], with: { value: 'a と b の完了後' } },
      ], { mode: 'dag', concurrency: 4, output: '${{ steps.c.output.data }}' }), { trigger: 'probe' });
      const elapsed = Date.now() - t0;
      return r.status === 'succeeded' && elapsed < 600
        ? pass(`a/b を並列実行し c を後続で実行 (${elapsed}ms)`, { elapsed, output: r.output })
        : fail(r.error ?? `DAG 実行が期待通りではありません (${elapsed}ms)`, r.steps);
    },
  },
  {
    id: 'engine.crossProtocol', category: '横断', title: '1 つの run で MCP / A2A / API を横断できる',
    question: '異なるプロトコルの連携先を同じワークフローに組み込めるか',
    run: async (engine, registry) => {
      const mcp = registry.list('mcp').find((c) => c.enabled);
      const a2a = registry.list('a2a').find((c) => c.enabled);
      const api = registry.list('api').find((c) => c.enabled);
      const missing = [!mcp && 'MCP', !a2a && 'A2A', !api && 'API'].filter(Boolean);
      if (missing.length) return skip(`未登録の連携先があります: ${missing.join(', ')}`);

      const mcpTool = registry.capabilities({ connectorId: mcp!.id, kind: 'tool' }).find((c) => /search|kb/i.test(c.name))
        ?? registry.capabilities({ connectorId: mcp!.id, kind: 'tool' }).find((c) => !(c.inputSchema?.required ?? []).length);
      const apiOp = registry.capabilities({ connectorId: api!.id, kind: 'operation' })
        .find((c) => c.meta?.method === 'GET' && !(c.inputSchema?.required ?? []).length);
      const a2aSkill = registry.capabilities({ connectorId: a2a!.id, kind: 'skill' }).find((c) => c.name !== 'message');
      if (!mcpTool || !apiOp || !a2aSkill) return skip('横断検証に使える能力が揃っていません');

      const args: Record<string, unknown> = {};
      for (const k of mcpTool.inputSchema?.required ?? []) args[k] = 'MCP';

      const r = await engine.run(wf('probe-cross-protocol', [
        {
          id: 'fan', type: 'parallel',
          with: {
            branches: [
              [{ id: 'kb', type: 'mcp', connector: mcp!.id, with: { tool: mcpTool.name, arguments: args } }],
              [{ id: 'rest', type: 'api', connector: api!.id, with: { operation: apiOp.name, input: {} } }],
            ],
          },
        },
        {
          id: 'agentTask', type: 'a2a', connector: a2a!.id,
          with: { skill: a2aSkill.name, text: 'MCP と REST API から取得した情報を処理してください。${{ steps.kb.output.text }}' },
        },
        { id: 'verify', type: 'assert', with: { condition: "steps.agentTask.output.text != ''", message: 'A2A の応答が空でした' } },
      ], {
        output: {
          mcp: '${{ steps.kb.output.text }}',
          api: '${{ steps.rest.output.data }}',
          a2a: '${{ steps.agentTask.output.text }}',
        },
      }), { trigger: 'probe' });

      return r.status === 'succeeded'
        ? pass('MCP → REST API (並列) → A2A の 3 プロトコル横断を 1 run で完走しました', r.output)
        : fail(r.error ?? '横断実行に失敗しました', r.steps.map((s) => ({ id: s.id, status: s.status, error: s.error })));
    },
  },
  {
    id: 'engine.recording', category: '記録', title: 'プロトコル生フレームが記録されている',
    question: '後から監査できる粒度で通信内容が残るか',
    run: async (engine) => {
      const { getRunDetail } = await import('../core/recorder.ts');
      const r = await engine.run(wf('probe-recording', [
        { id: 'a', type: 'transform', with: { value: { ok: true } } },
      ]), { trigger: 'probe' });
      const detail = getRunDetail(r.runId);
      const frames = detail.frames.length;
      return frames > 0 && detail.steps.length > 0
        ? pass(`run ${r.runId} に ${detail.steps.length} ステップ / ${frames} フレームが保存されています`, { runId: r.runId, steps: detail.steps.length, frames })
        : fail('フレームが記録されていません', { runId: r.runId });
    },
  },
];
