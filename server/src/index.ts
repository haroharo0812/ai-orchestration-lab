import { dirname, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Router } from './util/http.ts';
import { createLogger } from './util/logger.ts';
import { nowIso } from './util/ids.ts';
import { openDb, closeDb, dbPath } from './db/db.ts';
import { seedConnectors, PORTS } from './db/seed.ts';
import { registry } from './core/registry.ts';
import { OrchestrationEngine } from './core/engine.ts';
import { getWorkflow, loadWorkflowsFromDir } from './core/workflows.ts';
import { registerApiRoutes } from './api/routes.ts';
import { registerA2AServer } from './expose/a2a-server.ts';
import { registerMcpServer } from './expose/mcp-server.ts';

const log = createLogger('server');
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '../..');

export interface StartOptions {
  port?: number;
  host?: string;
  seed?: boolean;
  loadWorkflows?: boolean;
}

export async function start(opts: StartOptions = {}): Promise<{ port: number; baseUrl: string; close: () => Promise<void> }> {
  const port = opts.port ?? PORTS.app;
  const host = opts.host ?? '127.0.0.1';
  const baseUrl = `http://${host}:${port}`;
  const startedAt = nowIso();

  openDb();
  if (opts.seed !== false) seedConnectors(registry);
  if (opts.loadWorkflows !== false) {
    const loaded = loadWorkflowsFromDir();
    log.info('ワークフロー定義を読み込みました', loaded.map((l) => `${l.name}${l.ok ? '' : ' (失敗)'}`));
  }

  const engine = new OrchestrationEngine({
    registry,
    defaultLlmConnectorId: 'llm-local',
    resolveWorkflow: (idOrName) => getWorkflow(idOrName)?.definition,
  });

  const router = new Router();
  registerApiRoutes(router, { engine, startedAt, baseUrl });
  registerA2AServer(router, { engine, baseUrl, rpcPath: '/a2a' });
  registerMcpServer(router, { engine, registry, path: '/mcp' });

  const webDist = resolve(ROOT, 'web/dist');
  if (existsSync(webDist)) {
    router.serveStatic('/', webDist, true);
    log.info('Web UI を配信します', webDist);
  } else {
    router.get('/', () => ({
      name: 'ai-orchestration-lab',
      message: 'Web UI は未ビルドです。npm run web:build を実行するか、npm run web:dev で開発サーバを起動してください。',
      api: `${baseUrl}/api/overview`,
      agentCard: `${baseUrl}/.well-known/agent-card.json`,
      mcp: `${baseUrl}/mcp`,
    }));
  }

  const server = await router.listen(port, host);
  log.info(`起動しました ${baseUrl}`, { db: dbPath() });
  log.info('外部公開エンドポイント', {
    a2aAgentCard: `${baseUrl}/.well-known/agent-card.json`,
    a2aRpc: `${baseUrl}/a2a`,
    mcp: `${baseUrl}/mcp`,
  });

  const close = async (): Promise<void> => {
    await new Promise<void>((r) => server.close(() => r()));
    await registry.closeAll();
    closeDb();
  };

  return { port, baseUrl, close };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const started = await start();
  const shutdown = async (): Promise<void> => {
    log.info('終了処理を実行します');
    await started.close();
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
}
