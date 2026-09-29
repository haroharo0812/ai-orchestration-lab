/**
 * ローカル検証用 A2A エージェント (仕様 0.3.x)。
 *
 *   node samples/a2a-demo/agent.ts --port 4102
 *
 * 提供するもの:
 *   GET  /.well-known/agent-card.json  … Agent Card
 *   POST /                             … JSON-RPC (message/send, message/stream, tasks/get, tasks/cancel)
 *
 * スキル:
 *   translate-ja-en : 用語辞書による日英変換 (決定論的)
 *   summarize       : 先頭 N 文の要約
 *   risk-assess     : キーワードからリスクスコアを算出し DataPart で返す (分岐検証用)
 *   slow-report     : 非ブロッキングで working を返し、裏で完了する (ポーリング / ストリーム検証用)
 *   need-input      : input-required を返す (マルチターン検証用)
 */
import { randomUUID } from 'node:crypto';
import { RpcCode, fail, ok, type JsonRpcRequest } from '../../server/src/util/jsonrpc.ts';
import { Router, openSse } from '../../server/src/util/http.ts';

const AGENT_NAME = 'lab-a2a-demo';
const VERSION = '1.0.0';
const PROTOCOL_VERSION = '0.3.0';

const portIdx = process.argv.indexOf('--port');
const PORT = portIdx >= 0 ? Number(process.argv[portIdx + 1]) : 4102;
const BASE = `http://127.0.0.1:${PORT}`;

type TaskState = 'submitted' | 'working' | 'input-required' | 'completed' | 'canceled' | 'failed' | 'rejected';

interface Part { kind: 'text' | 'data' | 'file'; text?: string; data?: Record<string, unknown>; file?: Record<string, unknown> }
interface Message { kind: 'message'; role: 'user' | 'agent'; parts: Part[]; messageId: string; taskId?: string; contextId?: string; metadata?: Record<string, unknown> }
interface Artifact { artifactId: string; name?: string; parts: Part[] }
interface Task {
  kind: 'task'; id: string; contextId: string;
  status: { state: TaskState; message?: Message; timestamp: string };
  artifacts: Artifact[]; history: Message[]; metadata?: Record<string, unknown>;
}

const tasks = new Map<string, Task>();
const subscribers = new Map<string, ((ev: unknown) => void)[]>();

const AGENT_CARD = {
  protocolVersion: PROTOCOL_VERSION,
  name: AGENT_NAME,
  description: 'AI 連携検証ラボのデモエージェント。翻訳・要約・リスク評価・長時間タスクを提供する。',
  url: `${BASE}/`,
  preferredTransport: 'JSONRPC',
  version: VERSION,
  provider: { organization: 'AI Orchestration Lab', url: BASE },
  capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: true },
  defaultInputModes: ['text/plain', 'application/json'],
  defaultOutputModes: ['text/plain', 'application/json'],
  skills: [
    { id: 'translate-ja-en', name: '日英用語変換', description: 'IT 用語辞書に基づき日本語を英語へ変換する', tags: ['translate', 'ja', 'en'], examples: ['オーケストレーションを英語にして'], inputModes: ['text/plain'], outputModes: ['text/plain'] },
    { id: 'summarize', name: '要約', description: '与えられた文章を指定文数に要約する', tags: ['summarize', 'text'], examples: ['この議事録を2文で要約して'] },
    { id: 'risk-assess', name: 'リスク評価', description: '文章からリスクスコア (0-1) と要因を算出し、構造化データで返す', tags: ['risk', 'analysis'], examples: ['本番DBへ直接更新する手順のリスクを評価して'], outputModes: ['application/json'] },
    { id: 'slow-report', name: '長時間レポート生成', description: '数秒かけてレポートを生成する。working 状態を経て完了する', tags: ['async', 'long-running'] },
    { id: 'need-input', name: '追加情報要求', description: '常に input-required を返し、追加情報を求める', tags: ['multi-turn'] },
  ],
  securitySchemes: {},
  security: [],
  supportsAuthenticatedExtendedCard: false,
};

const DICT: Record<string, string> = {
  オーケストレーション: 'orchestration', エージェント: 'agent', 連携: 'integration', 検証: 'verification',
  ツール: 'tool', ワークフロー: 'workflow', 実行: 'execution', 記録: 'record', 監査: 'audit',
  タスク: 'task', 認証: 'authentication', 障害: 'failure', 再試行: 'retry', 要約: 'summary',
  リスク: 'risk', 在庫: 'inventory', 注文: 'order', 手順: 'procedure', 本番: 'production',
};

const RISK_TERMS: { term: string; weight: number; reason: string }[] = [
  { term: '本番', weight: 0.3, reason: '本番環境への操作' },
  { term: '削除', weight: 0.3, reason: '破壊的操作' },
  { term: '直接更新', weight: 0.25, reason: 'アプリを経由しないデータ更新' },
  { term: 'production', weight: 0.3, reason: '本番環境への操作' },
  { term: 'drop', weight: 0.35, reason: 'スキーマ破壊の恐れ' },
  { term: '無停止', weight: 0.1, reason: '停止不可の制約' },
  { term: 'バックアップ無', weight: 0.4, reason: '復旧手段なし' },
  { term: '個人情報', weight: 0.2, reason: '機微情報の取り扱い' },
  { term: '一括', weight: 0.15, reason: '影響範囲が広い' },
];

/** スキルへの入力本文。DataPart は別引数で渡すため text パートのみを連結する。 */
function textOf(parts: Part[]): string {
  return parts.filter((p) => p.kind === 'text').map((p) => p.text ?? '').filter(Boolean).join('\n');
}

function nowIso(): string { return new Date().toISOString(); }

function emit(taskId: string, ev: unknown): void {
  for (const cb of subscribers.get(taskId) ?? []) cb(ev);
}

function setState(task: Task, state: TaskState, message?: Message, final = false): void {
  task.status = { state, ...(message ? { message } : {}), timestamp: nowIso() };
  emit(task.id, { kind: 'status-update', taskId: task.id, contextId: task.contextId, status: task.status, final });
}

function agentMessage(task: Task, text: string, data?: Record<string, unknown>): Message {
  const parts: Part[] = [{ kind: 'text', text }];
  if (data) parts.push({ kind: 'data', data });
  return { kind: 'message', role: 'agent', parts, messageId: randomUUID(), taskId: task.id, contextId: task.contextId };
}

function addArtifact(task: Task, name: string, text: string, data?: Record<string, unknown>): Artifact {
  const parts: Part[] = [{ kind: 'text', text }];
  if (data) parts.push({ kind: 'data', data });
  const artifact: Artifact = { artifactId: randomUUID(), name, parts };
  task.artifacts.push(artifact);
  emit(task.id, { kind: 'artifact-update', taskId: task.id, contextId: task.contextId, artifact, append: false, lastChunk: true });
  return artifact;
}

/* --------------------------- スキル実装 --------------------------- */

async function executeSkill(task: Task, skillId: string, input: string, data: Record<string, unknown> | null): Promise<void> {
  switch (skillId) {
    case 'translate-ja-en': {
      let out = input;
      for (const [ja, en] of Object.entries(DICT)) out = out.split(ja).join(en);
      addArtifact(task, 'translation', out, { source: input, translated: out, dictionaryHits: Object.keys(DICT).filter((k) => input.includes(k)) });
      setState(task, 'completed', agentMessage(task, out), true);
      return;
    }
    case 'summarize': {
      const n = Number(data?.maxSentences ?? 2);
      const sentences = input.split(/(?<=[。.!?！？])\s*/).filter(Boolean);
      const summary = sentences.slice(0, n).join('') || input.slice(0, 120);
      addArtifact(task, 'summary', summary, { originalLength: input.length, sentences: sentences.length, summary });
      setState(task, 'completed', agentMessage(task, summary), true);
      return;
    }
    case 'risk-assess': {
      const factors = RISK_TERMS.filter((t) => input.toLowerCase().includes(t.term.toLowerCase()));
      const score = Math.min(1, Number(factors.reduce((a, f) => a + f.weight, 0.1).toFixed(2)));
      const level = score >= 0.7 ? 'high' : score >= 0.4 ? 'medium' : 'low';
      const payload = { score, level, factors: factors.map((f) => ({ term: f.term, weight: f.weight, reason: f.reason })), assessedAt: nowIso() };
      const text = `リスクスコア ${score} (${level})。要因: ${factors.length ? factors.map((f) => f.reason).join('、') : '特筆すべき要因なし'}`;
      addArtifact(task, 'risk-assessment', text, payload);
      setState(task, 'completed', agentMessage(task, text, payload), true);
      return;
    }
    case 'slow-report': {
      setState(task, 'working', agentMessage(task, 'レポート生成を開始しました'));
      const steps = ['データ収集', '分析', '文章生成'];
      void (async () => {
        for (const [i, s] of steps.entries()) {
          await new Promise((r) => setTimeout(r, 400));
          if (task.status.state === 'canceled') return;
          setState(task, 'working', agentMessage(task, `${s} 完了 (${i + 1}/${steps.length})`));
        }
        const body = `レポート: ${input.slice(0, 80)}\n- 収集件数 ${steps.length}\n- 生成時刻 ${nowIso()}`;
        addArtifact(task, 'report', body, { steps, subject: input });
        setState(task, 'completed', agentMessage(task, body), true);
      })();
      return;
    }
    case 'need-input': {
      setState(task, 'input-required', agentMessage(task, '対象期間 (YYYY-MM) を指定してください。taskId を添えて再送してください。', { required: ['period'] }));
      return;
    }
    default: {
      const echo = `スキル '${skillId}' は未定義のため、受領内容をそのまま返します: ${input}`;
      addArtifact(task, 'echo', echo);
      setState(task, 'completed', agentMessage(task, echo), true);
    }
  }
}

function resolveSkill(message: Message): string {
  const explicit = message.metadata?.skillId;
  if (typeof explicit === 'string' && explicit) return explicit;
  const t = textOf(message.parts);
  if (/翻訳|英語|translate/i.test(t)) return 'translate-ja-en';
  if (/要約|summar/i.test(t)) return 'summarize';
  if (/リスク|risk/i.test(t)) return 'risk-assess';
  if (/レポート|report/i.test(t)) return 'slow-report';
  return 'summarize';
}

function getOrCreateTask(message: Message): Task {
  if (message.taskId) {
    const existing = tasks.get(message.taskId);
    if (existing) {
      existing.history.push(message);
      return existing;
    }
  }
  const task: Task = {
    kind: 'task',
    id: randomUUID(),
    contextId: message.contextId ?? randomUUID(),
    status: { state: 'submitted', timestamp: nowIso() },
    artifacts: [],
    history: [message],
  };
  tasks.set(task.id, task);
  return task;
}

/* --------------------------- JSON-RPC --------------------------- */

async function handleRpc(msg: JsonRpcRequest, sse?: { send: (d: unknown) => void; close: () => void }): Promise<unknown | null> {
  const { method, id } = msg;
  const p = (msg.params ?? {}) as Record<string, unknown>;

  switch (method) {
    case 'message/send': {
      const message = p.message as Message;
      if (!message?.parts) return fail(id, { code: RpcCode.InvalidParams, message: 'message.parts が必要です' });
      const task = getOrCreateTask(message);
      const skill = resolveSkill(message);
      task.metadata = { ...(task.metadata ?? {}), skillId: skill };
      setState(task, 'working');
      const dataPart = message.parts.find((x) => x.kind === 'data');
      await executeSkill(task, skill, textOf(message.parts), (dataPart?.data as Record<string, unknown>) ?? null);
      return ok(id, snapshot(task));
    }

    case 'message/stream': {
      const message = p.message as Message;
      if (!message?.parts) return fail(id, { code: RpcCode.InvalidParams, message: 'message.parts が必要です' });
      if (!sse) return fail(id, { code: RpcCode.UnsupportedOperation, message: 'message/stream は SSE でのみ利用できます' });
      const task = getOrCreateTask(message);
      const skill = resolveSkill(message);
      task.metadata = { ...(task.metadata ?? {}), skillId: skill };

      const listeners = subscribers.get(task.id) ?? [];
      const push = (ev: unknown): void => { sse.send({ jsonrpc: '2.0', id, result: ev }); };
      listeners.push(push);
      subscribers.set(task.id, listeners);

      sse.send({ jsonrpc: '2.0', id, result: snapshot(task) });
      setState(task, 'working');
      const dataPart = message.parts.find((x) => x.kind === 'data');
      await executeSkill(task, skill, textOf(message.parts), (dataPart?.data as Record<string, unknown>) ?? null);

      // 終了状態になるまで待ってから SSE を閉じる (slow-report 対応)
      const deadline = Date.now() + 15_000;
      while (!['completed', 'failed', 'canceled', 'rejected', 'input-required'].includes(task.status.state) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      sse.send({ jsonrpc: '2.0', id, result: snapshot(task) });
      subscribers.set(task.id, (subscribers.get(task.id) ?? []).filter((c) => c !== push));
      sse.close();
      return null;
    }

    case 'tasks/get': {
      const task = tasks.get(String(p.id ?? ''));
      if (!task) return fail(id, { code: RpcCode.TaskNotFound, message: `タスクが見つかりません: ${String(p.id)}` });
      return ok(id, snapshot(task, p.historyLength === undefined ? undefined : Number(p.historyLength)));
    }

    case 'tasks/cancel': {
      const task = tasks.get(String(p.id ?? ''));
      if (!task) return fail(id, { code: RpcCode.TaskNotFound, message: `タスクが見つかりません: ${String(p.id)}` });
      if (['completed', 'failed', 'rejected'].includes(task.status.state)) {
        return fail(id, { code: RpcCode.TaskNotCancelable, message: `状態 ${task.status.state} のタスクは取消できません` });
      }
      setState(task, 'canceled', agentMessage(task, '利用者の要求によりタスクを取り消しました'), true);
      return ok(id, snapshot(task));
    }

    case 'tasks/pushNotificationConfig/set':
      return fail(id, { code: RpcCode.PushNotificationNotSupported, message: 'このエージェントは push 通知に対応していません' });

    default:
      return fail(id, { code: RpcCode.MethodNotFound, message: `未対応のメソッド: ${method}` });
  }
}

function snapshot(task: Task, historyLength?: number): Task {
  return {
    ...task,
    history: historyLength === undefined ? task.history : task.history.slice(-historyLength),
    artifacts: [...task.artifacts],
  };
}

/* ------------------------------ 起動 ------------------------------ */

const router = new Router();
router.get('/health', () => ({ status: 'ok', agent: AGENT_NAME, version: VERSION, tasks: tasks.size }));
router.get('/.well-known/agent-card.json', () => AGENT_CARD);
router.get('/.well-known/agent.json', () => AGENT_CARD);
router.get('/tasks', () => ({ count: tasks.size, tasks: [...tasks.values()].map((t) => ({ id: t.id, state: t.status.state, skill: t.metadata?.skillId })) }));

const rpcHandler = async (ctx: { body: unknown; req: { headers: Record<string, unknown> }; res: never }): Promise<unknown> => {
  const msg = ctx.body as JsonRpcRequest;
  const accept = String((ctx.req.headers as Record<string, string>).accept ?? '');
  if (msg?.method === 'message/stream' || accept.includes('text/event-stream')) {
    const sse = openSse(ctx.res as never);
    const r = await handleRpc(msg, sse);
    if (r) { sse.send(r); sse.close(); }
    return undefined;
  }
  return handleRpc(msg);
};

router.post('/', rpcHandler as never);
router.post('/rpc', rpcHandler as never);

await router.listen(PORT);
process.stdout.write(`${AGENT_NAME} が ${BASE} で待機中 (Agent Card: ${BASE}/.well-known/agent-card.json)\n`);
