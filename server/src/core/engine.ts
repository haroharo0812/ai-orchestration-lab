import { createLogger } from '../util/logger.ts';
import { evalCondition, render, type Ctx } from '../util/template.ts';
import { validate, formatIssues } from '../util/schema.ts';
import { describeError } from '../util/errors.ts';
import { RunRecorder, type StepRecorder } from './recorder.ts';
import { runAgentLoop } from './agentloop.ts';
import type { ConnectorRegistry } from './registry.ts';
import type {
  A2AStepWith, AgentStepWith, ApiStepWith, AssertStepWith, BranchStepWith, ForeachStepWith,
  LlmStepWith, McpStepWith, ParallelStepWith, StepDef, StepOutput, StepResult, WorkflowDef, WorkflowRunResult,
} from './workflow-types.ts';

const log = createLogger('engine');

export interface EngineOptions {
  registry: ConnectorRegistry;
  /** workflow ステップから別ワークフローを呼ぶための解決関数 */
  resolveWorkflow?: (idOrName: string) => WorkflowDef | undefined;
  /** 既定の LLM コネクタ (step で connector 未指定のとき) */
  defaultLlmConnectorId?: string;
}

export interface RunOptions {
  input?: Record<string, unknown>;
  trigger?: string;
  workflowId?: string | null;
  signal?: AbortSignal;
  onEvent?: (e: { type: string; stepId?: string; data?: unknown }) => void;
}

interface ExecState {
  ctx: Ctx;
  results: StepResult[];
  recorder: RunRecorder;
  registry: ConnectorRegistry;
  opts: EngineOptions;
  runOpts: RunOptions;
  depth: number;
}

export class OrchestrationEngine {
  private readonly opts: EngineOptions;

  constructor(opts: EngineOptions) {
    this.opts = opts;
  }

  /** ワークフローを 1 回実行する。 */
  async run(def: WorkflowDef, runOpts: RunOptions = {}): Promise<WorkflowRunResult> {
    const startedAt = Date.now();
    let input = runOpts.input ?? {};

    if (def.inputSchema) {
      const v = validate(def.inputSchema, input);
      if (!v.valid) {
        throw new Error(`入力がワークフロー '${def.name}' のスキーマに適合しません: ${formatIssues(v.issues)}`);
      }
      // スキーマの default を適用した値で実行する
      input = (v.value ?? {}) as Record<string, unknown>;
    }

    const recorder = RunRecorder.start({
      workflowId: runOpts.workflowId ?? def.id ?? null,
      workflowName: def.name,
      input,
      trigger: runOpts.trigger ?? 'manual',
    });

    const state: ExecState = {
      ctx: {
        input,
        vars: def.vars ? render(def.vars, { input, env: process.env }) : {},
        steps: {},
        env: process.env as unknown as Record<string, unknown>,
        run: { id: recorder.id, startedAt: new Date(startedAt).toISOString(), workflow: def.name },
      },
      results: [],
      recorder,
      registry: this.opts.registry,
      opts: this.opts,
      runOpts,
      depth: 0,
    };

    recorder.trace().emit({
      protocol: 'engine', direction: 'out', method: 'workflow/start',
      summary: `ワークフロー '${def.name}' を開始 (steps=${def.steps.length}, mode=${def.mode ?? 'sequential'})`,
      payload: { workflow: def.name, mode: def.mode ?? 'sequential', input },
    });
    runOpts.onEvent?.({ type: 'run.start', data: { runId: recorder.id, workflow: def.name } });

    let status: 'succeeded' | 'failed' = 'succeeded';
    let error: string | undefined;
    let output: unknown = null;

    try {
      if ((def.mode ?? 'sequential') === 'dag') await this.execDag(def.steps, state, def.concurrency ?? 4);
      else await this.execSequential(def.steps, state);

      output = def.output !== undefined ? render(def.output, state.ctx) : lastOutput(state);
      recorder.finish('succeeded', output);
    } catch (e) {
      status = 'failed';
      error = describeError(e).message;
      output = null;
      recorder.finish('failed', null, e);
      recorder.trace().emit({
        protocol: 'engine', direction: 'in', method: 'workflow/error',
        summary: `ワークフロー '${def.name}' が失敗: ${error}`, payload: describeError(e).detail,
      });
    }

    runOpts.onEvent?.({ type: 'run.end', data: { runId: recorder.id, status } });
    const usage = { inputTokens: 0, outputTokens: 0 };
    for (const r of state.results) {
      const m = r.output?.meta as { usage?: { inputTokens?: number; outputTokens?: number } } | undefined;
      usage.inputTokens += m?.usage?.inputTokens ?? 0;
      usage.outputTokens += m?.usage?.outputTokens ?? 0;
    }

    return {
      runId: recorder.id,
      workflowName: def.name,
      status,
      output,
      steps: state.results,
      error,
      durationMs: Date.now() - startedAt,
      usage,
    };
  }

  /* -------------------- 実行モード -------------------- */

  private async execSequential(steps: StepDef[], state: ExecState): Promise<void> {
    let i = 0;
    const guard = steps.length * 20 + 50; // goto による無限ループ防止
    let executed = 0;
    while (i < steps.length) {
      if (executed > guard) throw new Error('ステップ実行回数が上限を超えました (goto ループの可能性)');
      executed += 1;
      const step = steps[i];
      const res = await this.execStep(step, state);
      if (res.type === 'branch' && res.status === 'succeeded') {
        const target = (res.output?.data as { goto?: string } | null)?.goto;
        if (target === '__end__') return;
        if (target) {
          const idx = steps.findIndex((s) => s.id === target);
          if (idx < 0) throw new Error(`branch ステップ '${step.id}' の遷移先 '${target}' が見つかりません`);
          i = idx;
          continue;
        }
      }
      i += 1;
    }
  }

  private async execDag(steps: StepDef[], state: ExecState, concurrency: number): Promise<void> {
    const byId = new Map(steps.map((s) => [s.id, s]));
    const done = new Set<string>();
    const running = new Map<string, Promise<void>>();
    const failed: string[] = [];

    for (const s of steps) {
      for (const d of s.dependsOn ?? []) {
        if (!byId.has(d)) throw new Error(`ステップ '${s.id}' の dependsOn '${d}' が定義されていません`);
      }
    }

    while (done.size + failed.length < steps.length) {
      const ready = steps.filter((s) =>
        !done.has(s.id) && !failed.includes(s.id) && !running.has(s.id)
        && (s.dependsOn ?? []).every((d) => done.has(d)));

      if (ready.length === 0 && running.size === 0) {
        const pending = steps.filter((s) => !done.has(s.id) && !failed.includes(s.id)).map((s) => s.id);
        throw new Error(`DAG に循環依存または解決不能な依存があります: ${pending.join(', ')}`);
      }

      for (const s of ready.slice(0, Math.max(0, concurrency - running.size))) {
        const p = (async () => {
          const res = await this.execStep(s, state);
          if (res.status === 'failed' && !s.continueOnError) failed.push(s.id);
          else done.add(s.id);
        })().finally(() => running.delete(s.id));
        running.set(s.id, p);
      }

      if (running.size > 0) await Promise.race(running.values());
      if (failed.length) {
        await Promise.allSettled(running.values());
        const r = state.results.find((x) => x.id === failed[0]);
        throw new Error(`ステップ '${failed[0]}' が失敗しました: ${r?.error ?? '詳細不明'}`);
      }
    }
  }

  /* -------------------- ステップ実行 -------------------- */

  private async execStep(step: StepDef, state: ExecState): Promise<StepResult> {
    const t0 = Date.now();

    if (step.when !== undefined) {
      let pass: boolean;
      try {
        pass = evalCondition(String(step.when), state.ctx);
      } catch (e) {
        throw new Error(`ステップ '${step.id}' の when 条件を評価できません: ${String(e)}`);
      }
      if (!pass) {
        const rec = state.recorder.step({ stepId: step.id, stepType: step.type, connectorId: step.connector, input: { when: step.when } });
        rec.skip(`条件 '${step.when}' が false`);
        const result: StepResult = { id: step.id, type: step.type, status: 'skipped', output: null, durationMs: Date.now() - t0, attempts: 0 };
        state.results.push(result);
        (state.ctx.steps as Record<string, unknown>)[step.id] = { status: 'skipped', output: null };
        state.runOpts.onEvent?.({ type: 'step.skip', stepId: step.id });
        return result;
      }
    }

    const retry = step.retry ?? { max: 0 };
    let attempt = 0;
    let lastError: unknown = null;

    while (attempt <= (retry.max ?? 0)) {
      attempt += 1;
      const rec = state.recorder.step({
        stepId: step.id, stepType: step.type, connectorId: step.connector,
        input: step.with ? safeRender(step.with, state.ctx) : null, attempt,
      });
      state.runOpts.onEvent?.({ type: 'step.start', stepId: step.id, data: { attempt, type: step.type } });
      try {
        const output = await this.dispatch(step, state, rec);
        rec.succeed(output, (output.meta?.usage as { inputTokens?: number; outputTokens?: number } | undefined));
        state.recorder.addUsage(output.meta?.usage as { inputTokens?: number; outputTokens?: number } | undefined);
        const result: StepResult = { id: step.id, type: step.type, status: 'succeeded', output, durationMs: Date.now() - t0, attempts: attempt };
        state.results.push(result);
        (state.ctx.steps as Record<string, unknown>)[step.id] = { status: 'succeeded', output };
        state.runOpts.onEvent?.({ type: 'step.end', stepId: step.id, data: { status: 'succeeded' } });
        return result;
      } catch (e) {
        lastError = e;
        rec.fail(e);
        log.warn(`ステップ '${step.id}' が失敗 (${attempt}/${(retry.max ?? 0) + 1})`, describeError(e).message);
        if (attempt <= (retry.max ?? 0)) {
          const delay = (retry.delayMs ?? 300) * Math.pow(retry.backoff ?? 1, attempt - 1);
          await sleep(delay);
          continue;
        }
      }
    }

    const message = describeError(lastError).message;
    const result: StepResult = { id: step.id, type: step.type, status: 'failed', output: null, error: message, durationMs: Date.now() - t0, attempts: attempt };
    state.results.push(result);
    (state.ctx.steps as Record<string, unknown>)[step.id] = { status: 'failed', output: null, error: message };
    state.runOpts.onEvent?.({ type: 'step.end', stepId: step.id, data: { status: 'failed', error: message } });

    if (step.continueOnError) return result;
    throw new Error(`ステップ '${step.id}' (${step.type}) が失敗しました: ${message}`);
  }

  private async dispatch(step: StepDef, state: ExecState, rec: StepRecorder): Promise<StepOutput> {
    const w = (step.with ?? {}) as Record<string, unknown>;
    const r = <T>(v: T): T => render(v, state.ctx);

    switch (step.type) {
      case 'llm': {
        const p = r(w as unknown as LlmStepWith);
        const connectorId = step.connector ?? state.opts.defaultLlmConnectorId;
        if (!connectorId) throw new Error(`llm ステップ '${step.id}' に connector が指定されていません`);
        const res = await state.registry.invoke(connectorId, 'chat', {
          prompt: p.prompt, system: p.system, messages: p.messages,
          model: p.model, temperature: p.temperature, maxTokens: p.maxTokens,
          responseFormat: p.responseFormat,
        }, { trace: rec.trace, timeoutMs: step.timeoutMs });
        return { text: res.text, data: res.data, meta: { ...(res.meta ?? {}), usage: res.usage } };
      }

      case 'agent': {
        const p = r(w as unknown as AgentStepWith);
        const connectorId = step.connector ?? state.opts.defaultLlmConnectorId;
        if (!connectorId) throw new Error(`agent ステップ '${step.id}' に connector が指定されていません`);
        const res = await runAgentLoop({
          llmConnectorId: connectorId,
          prompt: String(p.prompt ?? ''),
          system: p.system,
          tools: p.tools,
          maxIterations: p.maxIterations,
          model: p.model,
          temperature: p.temperature,
          maxTokens: p.maxTokens,
          responseFormat: p.responseFormat,
          toolChoice: p.toolChoice,
          toolTimeoutMs: p.toolTimeoutMs,
        }, { registry: state.registry, trace: rec.trace, recorder: state.recorder, parentStepId: step.id });
        return {
          text: res.text,
          data: res.data,
          meta: {
            usage: res.usage, iterations: res.iterations, finishReason: res.finishReason, model: res.model,
            availableTools: res.availableTools,
            toolInvocations: res.toolInvocations.map((t) => ({
              tool: t.toolName, connectorId: t.connectorId, connectorKind: t.connectorKind,
              capability: t.capability, ok: t.ok, durationMs: t.durationMs, input: t.input,
              output: t.output, error: t.error,
            })),
          },
        };
      }

      case 'mcp': {
        const p = r(w as unknown as McpStepWith);
        if (!step.connector) throw new Error(`mcp ステップ '${step.id}' に connector が必要です`);
        const res = await state.registry.invoke(step.connector, p.tool, p.arguments ?? {}, { trace: rec.trace, timeoutMs: step.timeoutMs });
        if (res.isError) throw new Error(`MCP ツール '${p.tool}' がエラーを返しました: ${res.text}`);
        return { text: res.text, data: res.data, meta: res.meta };
      }

      case 'a2a': {
        const p = r(w as unknown as A2AStepWith);
        if (!step.connector) throw new Error(`a2a ステップ '${step.id}' に connector が必要です`);
        const res = await state.registry.invoke(step.connector, p.skill ?? 'message', {
          text: p.text, data: p.data, taskId: p.taskId, contextId: p.contextId, stream: p.stream,
        }, { trace: rec.trace, timeoutMs: step.timeoutMs, onEvent: (ev) => state.runOpts.onEvent?.({ type: `a2a.${ev.type}`, stepId: step.id, data: ev.data }) });
        if (res.isError) throw new Error(`A2A エージェントがタスクを失敗させました: ${res.text}`);
        return { text: res.text, data: res.data, meta: res.meta };
      }

      case 'api': {
        const p = r(w as unknown as ApiStepWith);
        if (!step.connector) throw new Error(`api ステップ '${step.id}' に connector が必要です`);
        const opName = p.operation ?? 'request';
        const payload = opName === 'request'
          ? { method: p.method, path: p.path, query: p.query, body: p.body, ...(p.input ?? {}) }
          : (p.input ?? {});
        const res = await state.registry.invoke(step.connector, opName, payload, { trace: rec.trace, timeoutMs: step.timeoutMs });
        if (res.isError) throw new Error(`API 呼び出しが失敗しました (${JSON.stringify(res.meta ?? {})}): ${res.text.slice(0, 300)}`);
        return { text: res.text, data: res.data, meta: res.meta };
      }

      case 'capability': {
        const p = r(w as unknown as { capability: string; input?: unknown });
        const cap = state.registry.capabilities().find((c) => c.id === p.capability || `${c.connectorId}:${c.name}` === p.capability);
        if (!cap) throw new Error(`能力 '${p.capability}' が見つかりません`);
        const res = await state.registry.invoke(cap.connectorId, cap.name, p.input ?? {}, { trace: rec.trace, timeoutMs: step.timeoutMs });
        return { text: res.text, data: res.data, meta: { ...(res.meta ?? {}), capability: cap.id } };
      }

      case 'transform': {
        const value = r(w.value ?? w);
        return { text: typeof value === 'string' ? value : JSON.stringify(value), data: value };
      }

      case 'wait': {
        const ms = Number(r(w.ms ?? 100));
        await sleep(ms);
        return { text: `${ms}ms 待機しました`, data: { waitedMs: ms } };
      }

      case 'assert': {
        const p = r(w as unknown as AssertStepWith);
        const ok = evalCondition(String(p.condition), state.ctx);
        if (!ok) throw new Error(p.message ?? `検証条件が成立しませんでした: ${p.condition}`);
        return { text: 'OK', data: { condition: p.condition, passed: true } };
      }

      case 'branch': {
        const p = w as unknown as BranchStepWith;
        for (const c of p.cases ?? []) {
          if (evalCondition(String(c.when), state.ctx)) {
            return { text: `条件成立: ${c.when} → ${c.goto}`, data: { goto: c.goto, matched: c.when } };
          }
        }
        const fallback = p.default ?? null;
        return { text: fallback ? `既定分岐 → ${fallback}` : '分岐なし (次のステップへ)', data: { goto: fallback, matched: null } };
      }

      case 'parallel': {
        const p = w as unknown as ParallelStepWith;
        const branches = p.branches ?? [];
        const outcomes = await Promise.all(branches.map(async (branchSteps, idx) => {
          const sub: ExecState = { ...state, results: [], ctx: { ...state.ctx, steps: { ...(state.ctx.steps as object) } }, depth: state.depth + 1 };
          try {
            await this.execSequential(branchSteps, sub);
            // 子ステップの出力を親コンテキストへ戻す
            Object.assign(state.ctx.steps as Record<string, unknown>, sub.ctx.steps as Record<string, unknown>);
            return { branch: idx, status: 'succeeded', steps: sub.results, output: lastOutput(sub) };
          } catch (e) {
            Object.assign(state.ctx.steps as Record<string, unknown>, sub.ctx.steps as Record<string, unknown>);
            return { branch: idx, status: 'failed', steps: sub.results, error: describeError(e).message };
          }
        }));
        const failedBranches = outcomes.filter((o) => o.status === 'failed');
        if (failedBranches.length && !step.continueOnError) {
          throw new Error(`並列ブランチ ${failedBranches.map((f) => f.branch).join(', ')} が失敗しました: ${failedBranches[0].error}`);
        }
        return {
          text: `${branches.length} ブランチを並列実行 (成功 ${outcomes.length - failedBranches.length} / 失敗 ${failedBranches.length})`,
          data: outcomes.map((o) => ({ branch: o.branch, status: o.status, output: o.output ?? null, error: o.error ?? null })),
          meta: { branches: branches.length },
        };
      }

      case 'foreach': {
        const p = w as unknown as ForeachStepWith;
        const itemsRaw = render(p.items, state.ctx);
        const items = Array.isArray(itemsRaw) ? itemsRaw : (itemsRaw === null || itemsRaw === undefined ? [] : [itemsRaw]);
        const alias = p.as ?? 'item';
        const limit = Math.max(1, p.maxConcurrency ?? 1);
        const results: unknown[] = new Array(items.length);
        let cursor = 0;

        const worker = async (): Promise<void> => {
          for (;;) {
            const idx = cursor;
            cursor += 1;
            if (idx >= items.length) return;
            const sub: ExecState = {
              ...state,
              results: [],
              ctx: { ...state.ctx, steps: { ...(state.ctx.steps as object) }, [alias]: items[idx], index: idx },
              depth: state.depth + 1,
            };
            const scoped = (p.steps ?? []).map((s) => ({ ...s, id: `${step.id}[${idx}].${s.id}` }));
            try {
              await this.execSequential(scoped, sub);
              results[idx] = { index: idx, status: 'succeeded', output: lastOutput(sub) };
            } catch (e) {
              results[idx] = { index: idx, status: 'failed', error: describeError(e).message };
              if (!step.continueOnError) throw e;
            }
          }
        };

        await Promise.all(Array.from({ length: Math.min(limit, Math.max(items.length, 1)) }, () => worker()));
        const failedCount = results.filter((x) => (x as { status?: string })?.status === 'failed').length;
        return {
          text: `${items.length} 件を処理しました (失敗 ${failedCount} 件)`,
          data: results,
          meta: { count: items.length, failed: failedCount, concurrency: limit },
        };
      }

      case 'workflow': {
        if (state.depth > 3) throw new Error('サブワークフローのネストが深すぎます (上限 3)');
        const p = r(w as unknown as { workflow: string; input?: Record<string, unknown> });
        const sub = state.opts.resolveWorkflow?.(p.workflow);
        if (!sub) throw new Error(`サブワークフロー '${p.workflow}' が見つかりません`);
        const res = await this.run(sub, { input: p.input ?? {}, trigger: 'workflow', workflowId: sub.id ?? null });
        if (res.status === 'failed') throw new Error(`サブワークフロー '${p.workflow}' が失敗しました: ${res.error}`);
        return {
          text: typeof res.output === 'string' ? res.output : JSON.stringify(res.output),
          data: res.output,
          meta: { subRunId: res.runId, usage: res.usage },
        };
      }

      default:
        throw new Error(`未対応のステップ種別: ${String(step.type)}`);
    }
  }
}

function lastOutput(state: ExecState): unknown {
  for (let i = state.results.length - 1; i >= 0; i -= 1) {
    const r = state.results[i];
    if (r.status === 'succeeded' && r.output) return r.output.data ?? r.output.text;
  }
  return null;
}

function safeRender(v: unknown, ctx: Ctx): unknown {
  try { return render(v, ctx); } catch { return v; }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
