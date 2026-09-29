export interface Connector {
  id: string;
  name: string;
  kind: 'llm' | 'mcp' | 'a2a' | 'api';
  enabled: boolean;
  description: string;
  config: Record<string, unknown>;
  lastStatus: 'unknown' | 'up' | 'down';
  lastError: string | null;
  lastCheckedAt: string | null;
}

export interface Capability {
  id: string;
  connectorId: string;
  connectorName: string;
  connectorKind: string;
  kind: string;
  name: string;
  title: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

export interface WorkflowRecord {
  id: string;
  name: string;
  description: string;
  version: number;
  source: string;
  updatedAt: string;
  definition: {
    name: string;
    description?: string;
    mode?: string;
    steps: { id: string; type: string; connector?: string; name?: string }[];
    inputSchema?: { properties?: Record<string, { type?: string; description?: string; default?: unknown }> };
    output?: unknown;
  };
}

export interface RunSummary {
  id: string;
  workflowName: string;
  status: string;
  trigger: string;
  startedAt: string;
  durationMs: number | null;
  stepCount: number;
  tokenIn: number;
  tokenOut: number;
}

export interface RunStep {
  id: string;
  step_id: string;
  step_type: string;
  connector_id: string | null;
  status: string;
  attempt: number;
  duration_ms: number | null;
  started_at: string;
  input: unknown;
  output: unknown;
  error: unknown;
}

export interface Frame {
  id: string;
  run_step_id: string | null;
  connector_id: string | null;
  protocol: string;
  transport: string;
  direction: 'out' | 'in';
  method: string;
  summary: string;
  duration_ms: number | null;
  created_at: string;
  payload: unknown;
}

export interface ProbeResult {
  probeId?: string;
  probe_id?: string;
  connectorId?: string | null;
  connector_id?: string | null;
  connectorKind?: string;
  connector_kind?: string;
  category: string;
  title: string;
  status: 'pass' | 'fail' | 'skip';
  detail: string;
  evidence?: unknown;
  durationMs?: number;
  duration_ms?: number;
}

export interface Overview {
  connectors: { total: number; enabled: number; byKind: Record<string, number>; up: number; down: number };
  capabilities: { total: number; byKind: Record<string, number>; byConnectorKind: Record<string, number> };
  workflows: number;
  recentRuns: RunSummary[];
  totals: { runs: number; frames: number; steps: number; notes: number };
  lastProbeRun: Record<string, unknown> | null;
  endpoints: { a2aAgentCard: string; a2aRpc: string; mcp: string };
}

export interface Note {
  id: string;
  subject_type: string;
  subject_id: string | null;
  title: string;
  body: string;
  tags: string;
  verdict: string;
  created_at: string;
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!res.ok) {
    const msg = (body as { error?: string })?.error ?? `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return body as T;
}

export const api = {
  overview: () => req<Overview>('/api/overview'),

  connectors: () => req<{ items: Connector[] }>('/api/connectors').then((r) => r.items),
  connector: (id: string) => req<Connector & { capabilities: Capability[] }>(`/api/connectors/${id}`),
  createConnector: (body: unknown) => req<Connector>('/api/connectors', { method: 'POST', body: JSON.stringify(body) }),
  updateConnector: (id: string, body: unknown) => req<Connector>(`/api/connectors/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteConnector: (id: string) => req<{ ok: boolean }>(`/api/connectors/${id}`, { method: 'DELETE' }),
  health: (id: string) => req<{ ok: boolean; detail: string; latencyMs: number; info?: Record<string, unknown> }>(`/api/connectors/${id}/health`, { method: 'POST', body: '{}' }),
  healthAll: () => req<{ results: Record<string, { ok: boolean; detail: string }> }>('/api/connectors/health-all', { method: 'POST', body: '{}' }),
  discover: (id: string) => req<{ items: Capability[] }>(`/api/connectors/${id}/discover`, { method: 'POST', body: '{}' }),
  discoverAll: () => req<{ results: { connectorId: string; count: number; error?: string }[] }>('/api/connectors/discover-all', { method: 'POST', body: '{}' }),
  invoke: (id: string, capability: string, input: unknown) =>
    req<{ text: string; data: unknown; raw: unknown; isError?: boolean; meta?: unknown; durationMs: number }>(
      `/api/connectors/${id}/invoke`, { method: 'POST', body: JSON.stringify({ capability, input }) },
    ),

  capabilities: (q: Record<string, string> = {}) =>
    req<{ items: Capability[] }>(`/api/capabilities?${new URLSearchParams(q)}`).then((r) => r.items),

  workflows: () => req<{ items: WorkflowRecord[] }>('/api/workflows').then((r) => r.items),
  saveWorkflow: (def: unknown) => req<WorkflowRecord>('/api/workflows', { method: 'POST', body: JSON.stringify(def) }),
  deleteWorkflow: (id: string) => req<{ ok: boolean }>(`/api/workflows/${id}`, { method: 'DELETE' }),
  reloadWorkflows: () => req<{ results: { name: string; ok: boolean }[] }>('/api/workflows/reload', { method: 'POST', body: '{}' }),
  runWorkflow: (id: string, input: unknown) =>
    req<{ runId: string; status: string; output: unknown; error?: string; durationMs: number; steps: { id: string; type: string; status: string; durationMs: number }[] }>(
      `/api/workflows/${id}/run`, { method: 'POST', body: JSON.stringify({ input }) },
    ),

  runs: (limit = 50) => req<{ items: RunSummary[] }>(`/api/runs?limit=${limit}`).then((r) => r.items),
  run: (id: string) => req<{ run: Record<string, unknown>; steps: RunStep[]; frames: Frame[] }>(`/api/runs/${id}`),
  frames: (q: Record<string, string> = {}) => req<{ items: Frame[] }>(`/api/frames?${new URLSearchParams(q)}`).then((r) => r.items),

  probeCatalog: () => req<{ connectorProbes: { id: string; kind: string; category: string; title: string; question: string }[]; engineProbes: { id: string; kind: string; category: string; title: string; question: string }[] }>('/api/probes/catalog'),
  probeMatrix: () => req<{ probes: { id: string; category: string; title: string; question: string; kind: string }[]; rows: ProbeResult[] }>('/api/probes/matrix'),
  probeRuns: () => req<{ items: Record<string, unknown>[] }>('/api/probes/runs').then((r) => r.items),

  agentTools: (connectorKind?: string) =>
    req<{ items: { name: string; description: string; connectorId: string; connectorKind: string; capability: string }[] }>(
      `/api/agent/tools${connectorKind ? `?connectorKind=${connectorKind}` : ''}`,
    ).then((r) => r.items),
  agentRun: (body: unknown) =>
    req<{
      text: string; iterations: number; finishReason: string; model: string; durationMs: number;
      availableTools: string[];
      usage: { inputTokens: number; outputTokens: number };
      toolInvocations: { iteration: number; toolName: string; connectorId: string; connectorKind: string; capability: string; input: unknown; output: unknown; ok: boolean; error?: string; durationMs: number }[];
    }>('/api/agent/run', { method: 'POST', body: JSON.stringify(body) }),

  notes: () => req<{ items: Note[] }>('/api/notes').then((r) => r.items),
  addNote: (body: unknown) => req<Note>('/api/notes', { method: 'POST', body: JSON.stringify(body) }),
  deleteNote: (id: string) => req<{ ok: boolean }>(`/api/notes/${id}`, { method: 'DELETE' }),
};

/** SSE を購読する。onEvent(eventName, data) で逐次受信。 */
export async function streamPost(
  path: string,
  body: unknown,
  onEvent: (event: string, data: unknown) => void,
): Promise<void> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(body),
  });
  if (!res.body) throw new Error('ストリームを開けませんでした');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep = buf.indexOf('\n\n');
    while (sep >= 0) {
      const block = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7).trim();
        else if (line.startsWith('data: ')) data.push(line.slice(6));
      }
      if (data.length) {
        try { onEvent(event, JSON.parse(data.join('\n'))); } catch { onEvent(event, data.join('\n')); }
      }
      sep = buf.indexOf('\n\n');
    }
  }
}
