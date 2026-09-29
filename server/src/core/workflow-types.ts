import type { JsonSchema } from '../util/schema.ts';
import type { ToolSelector } from './agentloop.ts';

export type StepType =
  | 'llm' | 'agent' | 'mcp' | 'a2a' | 'api' | 'capability'
  | 'transform' | 'branch' | 'parallel' | 'foreach' | 'wait' | 'workflow' | 'assert';

export interface RetryPolicy {
  max: number;
  delayMs?: number;
  backoff?: number;
}

export interface StepDef {
  id: string;
  type: StepType;
  name?: string;
  /** 連携先コネクタ ID */
  connector?: string;
  /** 実行条件。false ならスキップ */
  when?: string;
  /** dag モードでの先行ステップ */
  dependsOn?: string[];
  retry?: RetryPolicy;
  timeoutMs?: number;
  /** 失敗しても run を継続する */
  continueOnError?: boolean;
  /** ステップ種別ごとのパラメータ (テンプレート展開される) */
  with?: Record<string, unknown>;
}

export interface WorkflowDef {
  id?: string;
  name: string;
  description?: string;
  mode?: 'sequential' | 'dag';
  /** dag モードの同時実行数 */
  concurrency?: number;
  inputSchema?: JsonSchema;
  /** 初期変数 */
  vars?: Record<string, unknown>;
  steps: StepDef[];
  /** 最終出力の組み立て (テンプレート可)。省略時は最後のステップ出力 */
  output?: unknown;
  /** ワークフローを A2A スキル / MCP ツールとして公開するか */
  expose?: {
    a2a?: { skillId?: string; tags?: string[]; examples?: string[] };
    mcp?: { toolName?: string };
  };
  metadata?: Record<string, unknown>;
}

export interface StepOutput {
  text: string;
  data: unknown;
  meta?: Record<string, unknown>;
}

export interface StepResult {
  id: string;
  type: StepType;
  status: 'succeeded' | 'failed' | 'skipped';
  output: StepOutput | null;
  error?: string;
  durationMs: number;
  attempts: number;
}

export interface WorkflowRunResult {
  runId: string;
  workflowName: string;
  status: 'succeeded' | 'failed';
  output: unknown;
  steps: StepResult[];
  error?: string;
  durationMs: number;
  usage: { inputTokens: number; outputTokens: number };
}

/* ---- 各ステップ型の with パラメータ ---- */

export interface LlmStepWith {
  prompt?: string;
  system?: string;
  messages?: { role: string; content: string }[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  responseFormat?: 'text' | 'json';
}

export interface AgentStepWith extends LlmStepWith {
  tools?: ToolSelector[];
  maxIterations?: number;
  toolChoice?: 'auto' | 'none' | 'required';
  toolTimeoutMs?: number;
}

export interface McpStepWith {
  tool: string;
  arguments?: Record<string, unknown>;
}

export interface A2AStepWith {
  skill?: string;
  text: string;
  data?: Record<string, unknown>;
  taskId?: string;
  contextId?: string;
  stream?: boolean;
}

export interface ApiStepWith {
  operation: string;
  input?: Record<string, unknown>;
  /** operation = 'request' のときの直接指定 */
  method?: string;
  path?: string;
  query?: Record<string, unknown>;
  body?: unknown;
}

export interface BranchStepWith {
  cases: { when: string; goto: string }[];
  default?: string;
}

export interface ForeachStepWith {
  items: unknown;
  as?: string;
  steps: StepDef[];
  maxConcurrency?: number;
}

export interface ParallelStepWith {
  branches: StepDef[][];
}

export interface AssertStepWith {
  condition: string;
  message?: string;
}
