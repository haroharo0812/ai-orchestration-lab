/**
 * デモ連携先 (MCP over HTTP / A2A エージェント / REST API) をまとめて起動する。
 *
 *   node samples/launch-all.ts
 *
 * MCP の stdio 版は本体が必要時に子プロセスとして起動するため、ここでは起動しない。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

const targets = [
  { name: 'mcp-demo (HTTP)', script: resolve(here, 'mcp-demo/server.ts'), args: ['--http', '--port', process.env.MCP_DEMO_PORT ?? '4101'] },
  { name: 'a2a-demo', script: resolve(here, 'a2a-demo/agent.ts'), args: ['--port', process.env.A2A_DEMO_PORT ?? '4102'] },
  { name: 'rest-demo', script: resolve(here, 'rest-demo/api.ts'), args: ['--port', process.env.REST_DEMO_PORT ?? '4103'] },
];

const children: ChildProcess[] = [];

for (const t of targets) {
  const child = spawn(process.execPath, [t.script, ...t.args], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (d: string) => process.stdout.write(`[${t.name}] ${d}`));
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (d: string) => process.stderr.write(`[${t.name}] ${d}`));
  child.on('exit', (code) => process.stdout.write(`[${t.name}] 終了しました (code=${code})\n`));
  children.push(child);
}

const shutdown = (): void => {
  for (const c of children) {
    try { c.kill(); } catch { /* noop */ }
  }
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

process.stdout.write(`デモ連携先 ${targets.length} 件を起動しました。Ctrl+C で終了します。\n`);
