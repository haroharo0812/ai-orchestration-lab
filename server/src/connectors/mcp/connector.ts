import { McpClient, flattenMcpContent } from './client.ts';
import { ConnectorError } from '../../util/errors.ts';
import { nullTrace, type Connector, type ConnectorRecord, type HealthResult, type InvokeOptions, type InvokeResult, type Trace, type UnifiedCapability } from '../types.ts';
import type { JsonSchema } from '../../util/schema.ts';

/**
 * MCP サーバ連携コネクタ。
 * tools / resources / prompts を UnifiedCapability に正規化する。
 *   tool     → name = ツール名
 *   resource → name = "resource:<uri>"
 *   prompt   → name = "prompt:<名前>"
 */
export class McpConnector implements Connector {
  private client: McpClient;
  private connecting: Promise<void> | null = null;

  readonly record: ConnectorRecord;

  constructor(record: ConnectorRecord) {
    this.record = record;
    this.client = new McpClient(record.config, record.id);
  }

  async connect(trace: Trace = nullTrace): Promise<void> {
    if (this.client.isInitialized) return;
    if (!this.connecting) {
      this.connecting = this.client.connect(trace)
        .then(() => undefined)
        .catch((e) => {
          this.connecting = null;
          throw new ConnectorError({
            kind: 'mcp.connect', connectorId: this.record.id,
            message: `MCP サーバへの接続に失敗しました: ${e instanceof Error ? e.message : String(e)}`,
            detail: this.client.transportInfo(), cause: e,
          });
        });
    }
    await this.connecting;
  }

  async close(): Promise<void> {
    await this.client.close();
    this.connecting = null;
  }

  async healthCheck(trace: Trace = nullTrace): Promise<HealthResult> {
    const t0 = Date.now();
    try {
      await this.connect(trace);
      await this.client.ping(trace);
      const info = this.client.info;
      return {
        ok: true,
        detail: `${info?.serverInfo?.name ?? 'unknown'} v${info?.serverInfo?.version ?? '?'} / protocol ${info?.protocolVersion ?? '?'}`,
        latencyMs: Date.now() - t0,
        info: {
          transport: this.client.transportKind,
          capabilities: info?.capabilities ?? {},
          instructions: info?.instructions ?? null,
          ...this.client.transportInfo(),
        },
      };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e), latencyMs: Date.now() - t0 };
    }
  }

  async discover(trace: Trace = nullTrace): Promise<UnifiedCapability[]> {
    await this.connect(trace);
    const out: UnifiedCapability[] = [];
    const base = { connectorId: this.record.id, connectorName: this.record.name, connectorKind: 'mcp' as const };

    for (const t of await this.client.listTools(trace)) {
      out.push({
        ...base,
        id: `${this.record.id}:tool:${t.name}`,
        kind: 'tool',
        name: t.name,
        title: t.title ?? t.name,
        description: t.description ?? '',
        inputSchema: (t.inputSchema ?? undefined) as JsonSchema | undefined,
        outputSchema: (t.outputSchema ?? undefined) as JsonSchema | undefined,
        meta: { annotations: t.annotations ?? {} },
      });
    }

    for (const r of await this.client.listResources(trace).catch(() => [])) {
      out.push({
        ...base,
        id: `${this.record.id}:resource:${r.uri}`,
        kind: 'resource',
        name: `resource:${r.uri}`,
        title: r.title ?? r.name ?? r.uri,
        description: r.description ?? '',
        meta: { uri: r.uri, mimeType: r.mimeType ?? null },
      });
    }

    for (const p of await this.client.listPrompts(trace).catch(() => [])) {
      out.push({
        ...base,
        id: `${this.record.id}:prompt:${p.name}`,
        kind: 'prompt',
        name: `prompt:${p.name}`,
        title: p.title ?? p.name,
        description: p.description ?? '',
        inputSchema: promptArgsToSchema(p.arguments),
        meta: { arguments: p.arguments ?? [] },
      });
    }

    return out;
  }

  async invoke(capabilityName: string, input: unknown, opts: InvokeOptions = {}): Promise<InvokeResult> {
    const trace = opts.trace ?? nullTrace;
    await this.connect(trace);

    if (capabilityName.startsWith('resource:')) {
      const uri = capabilityName.slice('resource:'.length);
      const raw = await this.client.readResource(uri, trace);
      const text = (raw.contents ?? []).map((c) => String((c as { text?: string }).text ?? '')).join('\n');
      return { text, data: raw.contents, raw };
    }

    if (capabilityName.startsWith('prompt:')) {
      const name = capabilityName.slice('prompt:'.length);
      const raw = (await this.client.getPrompt(name, (input as Record<string, unknown>) ?? {}, trace)) as {
        description?: string; messages?: { role: string; content: { type: string; text?: string } }[];
      };
      const text = (raw.messages ?? []).map((m) => `${m.role}: ${m.content?.text ?? ''}`).join('\n');
      return { text, data: raw.messages ?? [], raw };
    }

    const res = await this.client.callTool(capabilityName, input, trace, opts.timeoutMs);
    const text = flattenMcpContent(res.content);
    if (res.isError) {
      return { text, data: res.structuredContent ?? { error: text }, raw: res, isError: true };
    }
    return { text, data: res.structuredContent ?? text, raw: res };
  }
}

function promptArgsToSchema(args?: { name: string; description?: string; required?: boolean }[]): JsonSchema | undefined {
  if (!args || args.length === 0) return undefined;
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const a of args) {
    properties[a.name] = { type: 'string', description: a.description ?? '' };
    if (a.required) required.push(a.name);
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
}
