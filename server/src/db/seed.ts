import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../util/logger.ts';
import type { ConnectorRegistry, CreateConnectorInput } from '../core/registry.ts';

const log = createLogger('seed');
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '../../..');

export const PORTS = {
  app: Number(process.env.PORT ?? 4100),
  mcpDemoHttp: Number(process.env.MCP_DEMO_PORT ?? 4101),
  a2aDemo: Number(process.env.A2A_DEMO_PORT ?? 4102),
  restDemo: Number(process.env.REST_DEMO_PORT ?? 4103),
};

/** 既定の連携先定義。初回起動時に登録される (既存があれば触らない)。 */
export function defaultConnectors(): CreateConnectorInput[] {
  return [
    {
      id: 'llm-local',
      name: 'ローカル擬似モデル (mock)',
      kind: 'llm',
      description: 'API キー不要の決定論的モデル。ツール選択 → 実行 → 要約のループをオフラインで検証できる。',
      config: {
        provider: 'mock',
        model: 'mock-1',
        toolThreshold: 0.15,
        rules: [
          { match: '在庫|inventory|商品', tool: { name: 'api-demo__listProducts', arguments: {} } },
        ],
      },
    },
    {
      id: 'llm-ollama',
      name: 'Ollama (ローカル実モデル)',
      kind: 'llm',
      enabled: false,
      description: 'ローカルで動く実モデル。ollama serve 起動後に有効化する。',
      config: { provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'llama3.1' },
    },
    {
      id: 'llm-openai',
      name: 'OpenAI 互換エンドポイント',
      kind: 'llm',
      enabled: false,
      description: 'OpenAI / LM Studio / vLLM など Chat Completions 互換。OPENAI_API_KEY を設定して有効化する。',
      config: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', model: 'gpt-4o-mini' },
    },
    {
      id: 'llm-anthropic',
      name: 'Anthropic Messages API',
      kind: 'llm',
      enabled: false,
      description: 'Claude モデル。ANTHROPIC_API_KEY を設定して有効化する。',
      config: { provider: 'anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY', model: 'claude-sonnet-5', maxTokens: 2048 },
    },
    {
      id: 'mcp-demo-stdio',
      name: 'デモ MCP サーバ (stdio)',
      kind: 'mcp',
      description: '子プロセスとして起動する MCP サーバ。計算・ナレッジ検索・要約などのツールを提供。',
      config: {
        transport: 'stdio',
        command: process.execPath,
        args: [resolve(ROOT, 'samples/mcp-demo/server.ts')],
        cwd: ROOT,
        timeoutMs: 30_000,
        probe: { tool: 'time.now', arguments: { timeZone: 'Asia/Tokyo' } },
      },
    },
    {
      id: 'mcp-demo-http',
      name: 'デモ MCP サーバ (Streamable HTTP)',
      kind: 'mcp',
      description: '同じ MCP サーバを HTTP トランスポートで利用する。トランスポート差異の比較用。',
      config: {
        transport: 'streamable-http',
        url: `http://127.0.0.1:${PORTS.mcpDemoHttp}/mcp`,
        timeoutMs: 30_000,
        probe: { tool: 'time.now', arguments: { timeZone: 'Asia/Tokyo' } },
      },
    },
    {
      id: 'a2a-demo',
      name: 'デモ A2A エージェント',
      kind: 'a2a',
      description: '翻訳・要約・リスク評価・長時間タスクを提供する A2A エージェント。',
      config: {
        baseUrl: `http://127.0.0.1:${PORTS.a2aDemo}`,
        timeoutMs: 40_000,
        auth: { type: 'none' },
        probe: { skill: 'risk-assess', text: '本番環境で一括削除を行う手順のリスクを評価してください' },
      },
    },
    {
      id: 'api-demo',
      name: 'デモ REST API (在庫・受注)',
      kind: 'api',
      description: 'OpenAPI 定義付きの在庫・受注 API。operation 自動取り込みとリトライの検証に使う。',
      config: {
        baseUrl: `http://127.0.0.1:${PORTS.restDemo}`,
        openapiUrl: `http://127.0.0.1:${PORTS.restDemo}/openapi.json`,
        healthPath: '/health',
        retries: 3,
        timeoutMs: 20_000,
        auth: { type: 'none' },
        probe: { operation: 'getStats', input: {}, retryPath: '/flaky' },
      },
    },
  ];
}

export function seedConnectors(registry: ConnectorRegistry): { created: string[]; existing: string[] } {
  const created: string[] = [];
  const existing: string[] = [];
  for (const def of defaultConnectors()) {
    if (registry.get(def.id!)) { existing.push(def.id!); continue; }
    registry.create(def);
    created.push(def.id!);
  }
  if (created.length) log.info('既定の連携先を登録しました', created);
  return { created, existing };
}
