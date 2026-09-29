/**
 * A2A (Agent2Agent) プロトコルの型定義。
 * 仕様バージョン 0.3.x / JSON-RPC 2.0 over HTTP(S) + SSE を対象とする。
 */

export type TaskState =
  | 'submitted' | 'working' | 'input-required' | 'completed'
  | 'canceled' | 'failed' | 'rejected' | 'auth-required' | 'unknown';

export const TERMINAL_STATES: TaskState[] = ['completed', 'canceled', 'failed', 'rejected'];

export interface TextPart { kind: 'text'; text: string; metadata?: Record<string, unknown> }
export interface FilePart {
  kind: 'file';
  file: { name?: string; mimeType?: string; bytes?: string; uri?: string };
  metadata?: Record<string, unknown>;
}
export interface DataPart { kind: 'data'; data: Record<string, unknown>; metadata?: Record<string, unknown> }
export type Part = TextPart | FilePart | DataPart;

export interface A2AMessage {
  kind: 'message';
  role: 'user' | 'agent';
  parts: Part[];
  messageId: string;
  taskId?: string;
  contextId?: string;
  referenceTaskIds?: string[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
}

export interface TaskStatus {
  state: TaskState;
  message?: A2AMessage;
  timestamp?: string;
}

export interface Artifact {
  artifactId: string;
  name?: string;
  description?: string;
  parts: Part[];
  metadata?: Record<string, unknown>;
}

export interface Task {
  kind: 'task';
  id: string;
  contextId: string;
  status: TaskStatus;
  artifacts?: Artifact[];
  history?: A2AMessage[];
  metadata?: Record<string, unknown>;
}

export interface TaskStatusUpdateEvent {
  kind: 'status-update';
  taskId: string;
  contextId: string;
  status: TaskStatus;
  final: boolean;
  metadata?: Record<string, unknown>;
}

export interface TaskArtifactUpdateEvent {
  kind: 'artifact-update';
  taskId: string;
  contextId: string;
  artifact: Artifact;
  append?: boolean;
  lastChunk?: boolean;
}

export type A2AStreamEvent = Task | A2AMessage | TaskStatusUpdateEvent | TaskArtifactUpdateEvent;

export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
}

export interface AgentCapabilities {
  streaming?: boolean;
  pushNotifications?: boolean;
  stateTransitionHistory?: boolean;
  extensions?: { uri: string; description?: string; required?: boolean }[];
}

export interface AgentInterface { url: string; transport: string }

export interface AgentCard {
  protocolVersion: string;
  name: string;
  description: string;
  url: string;
  preferredTransport?: string;
  additionalInterfaces?: AgentInterface[];
  version: string;
  documentationUrl?: string;
  provider?: { organization: string; url?: string };
  capabilities: AgentCapabilities;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkill[];
  securitySchemes?: Record<string, unknown>;
  security?: Record<string, string[]>[];
  supportsAuthenticatedExtendedCard?: boolean;
}

export function textOf(parts: Part[] | undefined): string {
  return (parts ?? [])
    .map((p) => {
      if (p.kind === 'text') return p.text;
      if (p.kind === 'data') return JSON.stringify(p.data);
      if (p.kind === 'file') return `[file ${p.file.name ?? p.file.uri ?? ''}]`;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** text パートだけを連結する (DataPart の JSON を本文に混ぜない) */
export function plainTextOf(parts: Part[] | undefined): string {
  return (parts ?? []).filter((p) => p.kind === 'text').map((p) => (p as TextPart).text).filter(Boolean).join('\n');
}

export function dataOf(parts: Part[] | undefined): Record<string, unknown> | null {
  for (const p of parts ?? []) if (p.kind === 'data') return p.data;
  return null;
}

/** Task / Message から「結果テキスト」を取り出す。artifacts 優先、無ければ status.message。 */
export function resultTextOf(v: Task | A2AMessage): string {
  if (v.kind === 'message') return plainTextOf(v.parts) || textOf(v.parts);
  const fromArtifacts = (v.artifacts ?? []).map((a) => plainTextOf(a.parts)).filter(Boolean).join('\n');
  if (fromArtifacts) return fromArtifacts;
  if (v.status?.message) return plainTextOf(v.status.message.parts) || textOf(v.status.message.parts);
  return '';
}

export function resultDataOf(v: Task | A2AMessage): unknown {
  if (v.kind === 'message') return dataOf(v.parts) ?? textOf(v.parts);
  for (const a of v.artifacts ?? []) {
    const d = dataOf(a.parts);
    if (d) return d;
  }
  if (v.status?.message) return dataOf(v.status.message.parts) ?? textOf(v.status.message.parts);
  return null;
}
