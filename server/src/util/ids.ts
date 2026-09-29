import { randomUUID } from 'node:crypto';

/** protocol 横断で使う ID 生成。prefix を付けると記録の視認性が上がる。 */
export function uid(prefix?: string): string {
  const id = randomUUID();
  return prefix ? `${prefix}_${id}` : id;
}

let seq = 0;
/** JSON-RPC の request id。プロセス内で単調増加。 */
export function nextRpcId(): number {
  seq += 1;
  return seq;
}

export function nowIso(): string {
  return new Date().toISOString();
}
