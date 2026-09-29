import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** テストごとに衝突しないポートを割り当てる */
export function testPort(base: number, offset: number): number {
  return base + offset;
}

export interface Spawned {
  child: ChildProcess;
  stop: () => Promise<void>;
}

export async function spawnSample(script: string, args: string[], healthUrl: string, timeoutMs = 15_000): Promise<Spawned> {
  const child = spawn(process.execPath, [resolve(ROOT, script), ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.resume();
  child.stderr?.resume();
  await waitForHttp(healthUrl, timeoutMs);
  return {
    child,
    stop: async () => {
      await new Promise<void>((res) => {
        const t = setTimeout(() => { child.kill('SIGKILL'); res(); }, 2000);
        child.once('exit', () => { clearTimeout(t); res(); });
        child.kill();
      });
    },
  };
}

export async function waitForHttp(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) { await res.text(); return; }
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`${url} が ${timeoutMs}ms 以内に応答しませんでした: ${String(lastErr)}`);
}

export function makeRecord(over: Partial<{
  id: string; name: string; kind: 'llm' | 'mcp' | 'a2a' | 'api'; config: Record<string, unknown>;
}> = {}): {
  id: string; name: string; kind: 'llm' | 'mcp' | 'a2a' | 'api'; enabled: boolean; description: string;
  config: Record<string, unknown>; lastStatus: 'unknown'; lastError: null; lastCheckedAt: null;
  createdAt: string; updatedAt: string;
} {
  const now = new Date().toISOString();
  return {
    id: over.id ?? 'test-connector',
    name: over.name ?? 'テスト用コネクタ',
    kind: over.kind ?? 'api',
    enabled: true,
    description: '',
    config: over.config ?? {},
    lastStatus: 'unknown',
    lastError: null,
    lastCheckedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}
