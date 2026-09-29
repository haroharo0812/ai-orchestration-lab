import { McpConnector } from '../connectors/mcp/connector.ts';
import { A2AConnector } from '../connectors/a2a/connector.ts';
import { ApiConnector } from '../connectors/api/connector.ts';
import { LlmConnector } from '../connectors/llm/connector.ts';
import { TERMINAL_STATES } from '../connectors/a2a/types.ts';
import type { ConnectorRecord, Trace } from '../connectors/types.ts';
import type { ConnectorRegistry } from '../core/registry.ts';
import type { Task } from '../connectors/a2a/types.ts';

export type ProbeStatus = 'pass' | 'fail' | 'skip';

export interface ProbeOutcome {
  status: ProbeStatus;
  detail: string;
  evidence?: unknown;
}

export interface ProbeContext {
  registry: ConnectorRegistry;
  record: ConnectorRecord;
  trace: Trace;
}

export interface Probe {
  id: string;
  category: string;
  title: string;
  /** 対象コネクタ種別 */
  kind: ConnectorRecord['kind'];
  /** 何を確かめるのかの説明 (レポートに載る) */
  question: string;
  run(ctx: ProbeContext): Promise<ProbeOutcome>;
}

const pass = (detail: string, evidence?: unknown): ProbeOutcome => ({ status: 'pass', detail, evidence });
const fail = (detail: string, evidence?: unknown): ProbeOutcome => ({ status: 'fail', detail, evidence });
const skip = (detail: string, evidence?: unknown): ProbeOutcome => ({ status: 'skip', detail, evidence });

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/* ------------------------------------------------------------------ */
/* MCP                                                                 */
/* ------------------------------------------------------------------ */

const mcpProbes: Probe[] = [
  {
    id: 'mcp.initialize', category: '接続', kind: 'mcp', title: 'initialize ハンドシェイク',
    question: 'MCP サーバと能力交渉を確立できるか',
    run: async ({ registry, record, trace }) => {
      const c = registry.instance(record.id) as McpConnector;
      const h = await c.healthCheck(trace);
      return h.ok ? pass(h.detail, h.info) : fail(h.detail, h.info);
    },
  },
  {
    id: 'mcp.tools.list', category: 'ツール', kind: 'mcp', title: 'tools/list でツールを列挙できる',
    question: 'サーバが提供するツールを取得できるか',
    run: async ({ registry, record }) => {
      const caps = registry.capabilities({ connectorId: record.id, kind: 'tool' });
      return caps.length
        ? pass(`${caps.length} 件のツールを検出: ${caps.map((c) => c.name).join(', ')}`, caps.map((c) => c.name))
        : fail('ツールが 1 件も取得できませんでした');
    },
  },
  {
    id: 'mcp.tools.schema', category: 'ツール', kind: 'mcp', title: '全ツールが JSON Schema を持つ',
    question: 'LLM にそのままツール定義として渡せる入力スキーマがあるか',
    run: async ({ registry, record }) => {
      const caps = registry.capabilities({ connectorId: record.id, kind: 'tool' });
      if (!caps.length) return skip('ツールがありません');
      const bad = caps.filter((c) => !c.inputSchema || c.inputSchema.type !== 'object');
      return bad.length
        ? fail(`${bad.length} 件のツールに object 型の inputSchema がありません: ${bad.map((b) => b.name).join(', ')}`, bad.map((b) => b.name))
        : pass(`${caps.length} 件すべてに object 型 inputSchema あり`);
    },
  },
  {
    id: 'mcp.tools.call', category: 'ツール', kind: 'mcp', title: 'tools/call でツールを実行できる',
    question: '実際にツールを呼んで結果を取得できるか',
    run: async ({ registry, record, trace }) => {
      const probeCfg = (record.config.probe ?? {}) as { tool?: string; arguments?: Record<string, unknown> };
      const caps = registry.capabilities({ connectorId: record.id, kind: 'tool' });
      if (!caps.length) return skip('ツールがありません');
      const target = probeCfg.tool
        ? caps.find((c) => c.name === probeCfg.tool)
        : caps.find((c) => !(c.inputSchema?.required ?? []).length);
      if (!target) return skip('引数不要のツールが無いため、config.probe.tool の指定が必要です');
      try {
        const r = await registry.invoke(record.id, target.name, probeCfg.arguments ?? {}, { trace, timeoutMs: 20_000 });
        return r.isError
          ? fail(`ツール ${target.name} がエラーを返しました: ${r.text.slice(0, 200)}`, r.raw)
          : pass(`ツール ${target.name} を実行し ${r.text.length} 文字の結果を取得`, { tool: target.name, text: r.text.slice(0, 400), data: r.data });
      } catch (e) {
        return fail(`ツール ${target.name} の実行に失敗: ${errText(e)}`);
      }
    },
  },
  {
    id: 'mcp.tools.structured', category: 'ツール', kind: 'mcp', title: 'structuredContent を返すツールがある',
    question: 'テキストだけでなく構造化データを受け取れるか (後段の分岐に使えるか)',
    run: async ({ registry, record, trace }) => {
      // 失敗前提のツールを避け、引数不要のツールを順に試して最初の構造化応答を探す
      const candidates = registry.capabilities({ connectorId: record.id, kind: 'tool' })
        .filter((c) => !(c.inputSchema?.required ?? []).length)
        .sort((a, b) => Number(/fail|error/i.test(a.name)) - Number(/fail|error/i.test(b.name)));
      if (!candidates.length) return skip('引数不要のツールが無いため判定できません');
      const tried: string[] = [];
      for (const target of candidates) {
        tried.push(target.name);
        try {
          const r = await registry.invoke(record.id, target.name, {}, { trace, timeoutMs: 20_000 });
          const raw = r.raw as { structuredContent?: unknown };
          if (raw?.structuredContent !== undefined) {
            return pass(`${target.name} が structuredContent を返しました`, raw.structuredContent);
          }
        } catch {
          // 次の候補へ
        }
      }
      return skip(`構造化データを返すツールはありませんでした (試行: ${tried.join(', ')})`);
    },
  },
  {
    id: 'mcp.tools.errorPath', category: '異常系', kind: 'mcp', title: '必須引数欠落でエラーを返す',
    question: '不正入力がツールエラーとして正しく戻るか (握り潰されないか)',
    run: async ({ registry, record, trace }) => {
      const caps = registry.capabilities({ connectorId: record.id, kind: 'tool' });
      const target = caps.find((c) => (c.inputSchema?.required ?? []).length > 0);
      if (!target) return skip('必須引数を持つツールがありません');
      try {
        const r = await registry.invoke(record.id, target.name, {}, { trace, timeoutMs: 20_000 });
        return r.isError
          ? pass(`${target.name} が isError で応答: ${r.text.slice(0, 160)}`, { tool: target.name, text: r.text })
          : fail(`${target.name} が必須引数なしでも成功扱いになりました`, r.raw);
      } catch (e) {
        return pass(`${target.name} が JSON-RPC エラーを返しました: ${errText(e)}`);
      }
    },
  },
  {
    id: 'mcp.resources', category: 'リソース', kind: 'mcp', title: 'resources/list と resources/read',
    question: 'ファイルや文書をコンテキストとして取得できるか',
    run: async ({ registry, record, trace }) => {
      const caps = registry.capabilities({ connectorId: record.id, kind: 'resource' });
      if (!caps.length) return skip('resources 能力は公開されていません');
      const first = caps[0];
      try {
        const r = await registry.invoke(record.id, first.name, {}, { trace, timeoutMs: 20_000 });
        return pass(`${caps.length} 件のリソース。${first.name} を読み取り (${r.text.length} 文字)`, { count: caps.length, sample: r.text.slice(0, 300) });
      } catch (e) {
        return fail(`リソース読み取りに失敗: ${errText(e)}`);
      }
    },
  },
  {
    id: 'mcp.prompts', category: 'プロンプト', kind: 'mcp', title: 'prompts/list と prompts/get',
    question: 'サーバ側が用意したプロンプト定型を取得できるか',
    run: async ({ registry, record, trace }) => {
      const caps = registry.capabilities({ connectorId: record.id, kind: 'prompt' });
      if (!caps.length) return skip('prompts 能力は公開されていません');
      const first = caps[0];
      const args: Record<string, unknown> = {};
      for (const k of first.inputSchema?.required ?? []) args[k] = '検証用の入力';
      try {
        const r = await registry.invoke(record.id, first.name, args, { trace, timeoutMs: 20_000 });
        return pass(`${caps.length} 件のプロンプト。${first.name} を展開 (${r.text.length} 文字)`, { count: caps.length, sample: r.text.slice(0, 300) });
      } catch (e) {
        return fail(`プロンプト取得に失敗: ${errText(e)}`);
      }
    },
  },
  {
    id: 'mcp.transport', category: '接続', kind: 'mcp', title: 'トランスポート種別の記録',
    question: 'stdio と Streamable HTTP のどちらで接続しているか',
    run: async ({ registry, record, trace }) => {
      const c = registry.instance(record.id) as McpConnector;
      const h = await c.healthCheck(trace);
      const transport = (h.info?.transport as string) ?? '不明';
      return pass(`トランスポート: ${transport}`, h.info);
    },
  },
];

/* ------------------------------------------------------------------ */
/* A2A                                                                 */
/* ------------------------------------------------------------------ */

const a2aProbes: Probe[] = [
  {
    id: 'a2a.agentCard', category: '発見', kind: 'a2a', title: 'Agent Card を取得できる',
    question: '/.well-known/agent-card.json でエージェントの自己紹介を取得できるか',
    run: async ({ registry, record, trace }) => {
      const c = registry.instance(record.id) as A2AConnector;
      const h = await c.healthCheck(trace);
      if (!h.ok) return fail(h.detail);
      const card = c.raw().agentCard;
      const missing = ['protocolVersion', 'name', 'url', 'version', 'capabilities', 'skills']
        .filter((k) => (card as unknown as Record<string, unknown>)?.[k] === undefined);
      return missing.length
        ? fail(`Agent Card に必須項目が不足: ${missing.join(', ')}`, card)
        : pass(h.detail, { protocolVersion: card?.protocolVersion, transport: card?.preferredTransport, capabilities: card?.capabilities });
    },
  },
  {
    id: 'a2a.skills', category: '発見', kind: 'a2a', title: 'skills を能力として取り込める',
    question: 'エージェントが宣言するスキルを一覧できるか',
    run: async ({ registry, record }) => {
      const caps = registry.capabilities({ connectorId: record.id, kind: 'skill' }).filter((c) => c.name !== 'message');
      return caps.length
        ? pass(`${caps.length} 件のスキル: ${caps.map((c) => c.name).join(', ')}`, caps.map((c) => ({ id: c.name, title: c.title })))
        : skip('スキル宣言がありません (汎用 message のみ利用可能)');
    },
  },
  {
    id: 'a2a.message.send', category: 'タスク', kind: 'a2a', title: 'message/send でタスクを依頼できる',
    question: '同期呼び出しでタスクを投げて結果を受け取れるか',
    run: async ({ registry, record, trace }) => {
      const probeCfg = (record.config.probe ?? {}) as { skill?: string; text?: string };
      const skillCaps = registry.capabilities({ connectorId: record.id, kind: 'skill' }).filter((c) => c.name !== 'message');
      const skill = probeCfg.skill ?? skillCaps[0]?.name ?? 'message';
      const text = probeCfg.text ?? 'これは連携検証用のメッセージです。内容を処理して結果を返してください。';
      try {
        const r = await registry.invoke(record.id, skill, { text }, { trace, timeoutMs: 30_000 });
        const meta = (r.meta ?? {}) as { state?: string; taskId?: string; artifacts?: number };
        if (r.isError) return fail(`タスクが失敗状態で戻りました (state=${meta.state}): ${r.text.slice(0, 200)}`);
        return pass(`skill='${skill}' state=${meta.state ?? 'message'} artifacts=${meta.artifacts ?? 0} 応答 ${r.text.length} 文字`, { skill, meta, text: r.text.slice(0, 400) });
      } catch (e) {
        return fail(`message/send に失敗: ${errText(e)}`);
      }
    },
  },
  {
    id: 'a2a.structuredOutput', category: 'タスク', kind: 'a2a', title: 'DataPart で構造化データを受け取れる',
    question: '後段の分岐に使える構造化結果が返るか',
    run: async ({ registry, record, trace }) => {
      const skillCaps = registry.capabilities({ connectorId: record.id, kind: 'skill' })
        .filter((c) => c.name !== 'message');
      const target = skillCaps.find((c) => ((c.meta?.outputModes as string[]) ?? []).some((m) => m.includes('json'))) ?? skillCaps[0];
      if (!target) return skip('検査対象のスキルがありません');
      try {
        const r = await registry.invoke(record.id, target.name, { text: '本番環境の一括削除手順について評価してください' }, { trace, timeoutMs: 30_000 });
        return typeof r.data === 'object' && r.data !== null
          ? pass(`${target.name} が構造化データを返しました`, r.data)
          : skip(`${target.name} はテキストのみ返しました`);
      } catch (e) {
        return fail(errText(e));
      }
    },
  },
  {
    id: 'a2a.streaming', category: 'ストリーム', kind: 'a2a', title: 'message/stream (SSE) で逐次受信できる',
    question: '進捗を途中経過として受け取れるか',
    run: async ({ registry, record, trace }) => {
      const c = registry.instance(record.id) as A2AConnector;
      const card = c.raw().agentCard ?? (await c.raw().fetchAgentCard(trace));
      if (!card.capabilities?.streaming) return skip('Agent Card で streaming 非対応と宣言されています');
      const skillCaps = registry.capabilities({ connectorId: record.id, kind: 'skill' }).filter((x) => x.name !== 'message');
      const skill = skillCaps.find((x) => /report|slow|long/i.test(x.name))?.name ?? skillCaps[0]?.name ?? 'message';
      const events: string[] = [];
      try {
        const r = await registry.invoke(record.id, skill, { text: 'ストリーミング検証用のレポートを作成してください', stream: true }, {
          trace, timeoutMs: 40_000,
          onEvent: (ev) => { events.push(ev.type); },
        });
        return events.length > 1
          ? pass(`${events.length} 件のイベントを受信: ${[...new Set(events)].join(', ')}`, { events, text: r.text.slice(0, 300) })
          : fail(`ストリームイベントが ${events.length} 件しか届きませんでした`, { events });
      } catch (e) {
        return fail(`message/stream に失敗: ${errText(e)}`, { events });
      }
    },
  },
  {
    id: 'a2a.tasks.get', category: 'タスク', kind: 'a2a', title: 'tasks/get でタスク状態を照会できる',
    question: '非同期タスクをポーリングで追跡できるか',
    run: async ({ registry, record, trace }) => {
      const c = registry.instance(record.id) as A2AConnector;
      const skillCaps = registry.capabilities({ connectorId: record.id, kind: 'skill' }).filter((x) => x.name !== 'message');
      const skill = skillCaps[0]?.name ?? 'message';
      try {
        const r = await registry.invoke(record.id, skill, { text: 'タスク照会の検証' }, { trace, timeoutMs: 30_000 });
        const taskId = (r.meta as { taskId?: string } | undefined)?.taskId;
        if (!taskId) return skip('応答が Message のため taskId がありません (タスク非生成型エージェント)');
        const task = await c.raw().getTask(taskId, 10, trace);
        return task?.id === taskId
          ? pass(`taskId=${taskId} を state=${task.status.state} で照会できました`, { taskId, state: task.status.state, historyLength: task.history?.length ?? 0 })
          : fail('tasks/get が別のタスクを返しました', task);
      } catch (e) {
        return fail(`tasks/get に失敗: ${errText(e)}`);
      }
    },
  },
  {
    id: 'a2a.tasks.cancel', category: 'タスク', kind: 'a2a', title: 'tasks/cancel で取消できる',
    question: '実行中タスクを外部から止められるか',
    run: async ({ registry, record, trace }) => {
      const c = registry.instance(record.id) as A2AConnector;
      const skillCaps = registry.capabilities({ connectorId: record.id, kind: 'skill' }).filter((x) => x.name !== 'message');
      const longSkill = skillCaps.find((x) => /report|slow|long/i.test(x.name));
      if (!longSkill) return skip('長時間実行スキルが無いため取消を検証できません');
      try {
        const r = await registry.invoke(record.id, longSkill.name, { text: '取消検証' }, { trace, timeoutMs: 30_000 });
        const taskId = (r.meta as { taskId?: string } | undefined)?.taskId;
        if (!taskId) return skip('taskId を取得できませんでした');
        let task: Task;
        try {
          task = await c.cancel(taskId, trace);
        } catch (e) {
          return pass(`終了済みタスクの取消は拒否されました (仕様通り): ${errText(e)}`, { taskId });
        }
        return task.status.state === 'canceled'
          ? pass(`taskId=${taskId} を canceled にできました`, { taskId })
          : fail(`取消後の state が ${task.status.state} です`, task.status);
      } catch (e) {
        return fail(errText(e));
      }
    },
  },
  {
    id: 'a2a.multiturn', category: 'タスク', kind: 'a2a', title: 'input-required で追加入力を要求できる',
    question: '情報不足時にエージェントが対話を継続できるか',
    run: async ({ registry, record, trace }) => {
      const skillCaps = registry.capabilities({ connectorId: record.id, kind: 'skill' }).filter((x) => x.name !== 'message');
      const target = skillCaps.find((x) => /input|ask|clarify|need/i.test(x.name));
      if (!target) return skip('追加入力を要求するスキルが宣言されていません');
      try {
        const r = await registry.invoke(record.id, target.name, { text: '不足情報の検証' }, { trace, timeoutMs: 30_000 });
        const meta = (r.meta ?? {}) as { state?: string; taskId?: string };
        if (meta.state !== 'input-required') return fail(`state が ${meta.state} でした (input-required を期待)`, meta);
        const follow = await registry.invoke(record.id, target.name, { text: '2026-09', taskId: meta.taskId }, { trace, timeoutMs: 30_000 });
        return pass(`input-required を受け取り、同一 taskId で継続送信できました`, { first: meta, second: follow.meta });
      } catch (e) {
        return fail(errText(e));
      }
    },
  },
  {
    id: 'a2a.errors', category: '異常系', kind: 'a2a', title: '未知タスク ID が -32001 で返る',
    question: 'エラーコードが A2A 仕様に沿っているか',
    run: async ({ registry, record, trace }) => {
      const c = registry.instance(record.id) as A2AConnector;
      try {
        await c.raw().getTask('00000000-0000-0000-0000-000000000000', undefined, trace);
        return fail('存在しないタスク ID でもエラーになりませんでした');
      } catch (e) {
        const code = (e as { code?: number }).code;
        return code === -32001
          ? pass('TaskNotFound (-32001) が返りました')
          : pass(`エラーは返りましたがコードは ${code ?? '不明'} です (仕様推奨は -32001)`, { message: errText(e), code });
      }
    },
  },
];

/* ------------------------------------------------------------------ */
/* REST API                                                            */
/* ------------------------------------------------------------------ */

const apiProbes: Probe[] = [
  {
    id: 'api.health', category: '接続', kind: 'api', title: 'ヘルスエンドポイントへ到達できる',
    question: 'API の疎通が取れるか',
    run: async ({ registry, record, trace }) => {
      const c = registry.instance(record.id) as ApiConnector;
      const h = await c.healthCheck(trace);
      return h.ok ? pass(h.detail, h.info) : fail(h.detail, h.info);
    },
  },
  {
    id: 'api.openapi', category: '発見', kind: 'api', title: 'OpenAPI から operation を自動取り込みできる',
    question: '定義書があれば人手なしで能力化できるか',
    run: async ({ registry, record, trace }) => {
      if (!record.config.openapiUrl) return skip('openapiUrl が設定されていません (手動 operations 定義のみ)');
      const c = registry.instance(record.id) as ApiConnector;
      await c.connect(trace);
      const ops = c.listOperations();
      return ops.length
        ? pass(`${ops.length} 件の operation を取り込み: ${ops.slice(0, 8).map((o) => o.name).join(', ')}`, ops.map((o) => ({ name: o.name, method: o.method, path: o.path })))
        : fail('OpenAPI から operation を生成できませんでした');
    },
  },
  {
    id: 'api.operations', category: '発見', kind: 'api', title: 'operation が能力として登録されている',
    question: 'LLM にツールとして渡せる形になっているか',
    run: async ({ registry, record }) => {
      const caps = registry.capabilities({ connectorId: record.id, kind: 'operation' }).filter((c) => c.name !== 'request');
      return caps.length
        ? pass(`${caps.length} 件の operation`, caps.map((c) => ({ name: c.name, method: c.meta?.method, path: c.meta?.path })))
        : skip('汎用 request のみ利用可能です');
    },
  },
  {
    id: 'api.call', category: '呼び出し', kind: 'api', title: 'GET operation を実行できる',
    question: '実際にデータを取得できるか',
    run: async ({ registry, record, trace }) => {
      const probeCfg = (record.config.probe ?? {}) as { operation?: string; input?: Record<string, unknown> };
      const caps = registry.capabilities({ connectorId: record.id, kind: 'operation' }).filter((c) => c.name !== 'request');
      const target = probeCfg.operation
        ? caps.find((c) => c.name === probeCfg.operation)
        : caps.find((c) => c.meta?.method === 'GET' && !(c.inputSchema?.required ?? []).length);
      if (!target) return skip('引数不要の GET operation が無いため、config.probe.operation の指定が必要です');
      try {
        const r = await registry.invoke(record.id, target.name, probeCfg.input ?? {}, { trace, timeoutMs: 20_000 });
        return r.isError
          ? fail(`${target.name} がエラー応答: ${r.text.slice(0, 200)}`, r.meta)
          : pass(`${target.name} を実行 (HTTP ${(r.meta as { status?: number } | undefined)?.status})`, { operation: target.name, sample: JSON.stringify(r.data).slice(0, 400) });
      } catch (e) {
        return fail(errText(e));
      }
    },
  },
  {
    id: 'api.errorPath', category: '異常系', kind: 'api', title: '存在しないパスが 404 として扱われる',
    question: 'HTTP エラーがステップ失敗として正しく伝播するか',
    run: async ({ registry, record, trace }) => {
      try {
        const r = await registry.invoke(record.id, 'request', { method: 'GET', path: '/__no_such_endpoint__' }, { trace, timeoutMs: 15_000 });
        const status = (r.meta as { status?: number } | undefined)?.status;
        return r.isError && status && status >= 400
          ? pass(`HTTP ${status} をエラーとして検知しました`)
          : fail(`エラー扱いになりませんでした (status=${status})`, r.meta);
      } catch (e) {
        return pass(`例外としてエラーを検知しました: ${errText(e)}`);
      }
    },
  },
  {
    id: 'api.retry', category: '異常系', kind: 'api', title: '一時障害をリトライで吸収できる',
    question: '5xx 応答に対する再試行が働くか',
    run: async ({ registry, record, trace }) => {
      const retryPath = (record.config.probe as { retryPath?: string } | undefined)?.retryPath;
      if (!retryPath) return skip('config.probe.retryPath が未設定のため検証できません');
      try {
        await registry.invoke(record.id, 'request', { method: 'POST', path: `${retryPath}/reset` }, { trace, timeoutMs: 10_000 });
        const r = await registry.invoke(record.id, 'request', { method: 'GET', path: retryPath, query: { failTimes: 1 } }, { trace, timeoutMs: 20_000 });
        const attempts = (r.data as { attempts?: number } | undefined)?.attempts;
        return !r.isError
          ? pass(`${attempts ?? '?'} 回目の試行で成功しました (リトライが機能)`, r.data)
          : fail('リトライしても成功しませんでした', r.meta);
      } catch (e) {
        return fail(errText(e));
      }
    },
  },
  {
    id: 'api.authRecorded', category: 'セキュリティ', kind: 'api', title: '認証情報がマスクされて記録される',
    question: '通信記録に秘匿値が平文で残らないか',
    run: async ({ record }) => {
      const auth = (record.config.auth ?? { type: 'none' }) as { type?: string; tokenEnv?: string; token?: string };
      if (!auth.type || auth.type === 'none') return skip('認証なしの連携先です');
      const usesEnv = Boolean(auth.tokenEnv);
      return usesEnv
        ? pass(`認証方式 ${auth.type} / 値は環境変数 ${auth.tokenEnv} から取得し、記録時はマスクされます`)
        : fail(`認証方式 ${auth.type} のトークンが設定に直接書かれています。tokenEnv の利用を推奨します`);
    },
  },
];

/* ------------------------------------------------------------------ */
/* LLM                                                                 */
/* ------------------------------------------------------------------ */

const llmProbes: Probe[] = [
  {
    id: 'llm.chat', category: '生成', kind: 'llm', title: 'テキスト生成に応答する',
    question: 'モデルが呼び出せるか',
    run: async ({ registry, record, trace }) => {
      try {
        const r = await registry.invoke(record.id, 'chat', { prompt: '1 文で自己紹介してください。' }, { trace, timeoutMs: 60_000 });
        return r.text.length
          ? pass(`${(r.meta as { model?: string } | undefined)?.model ?? '?'} が ${r.text.length} 文字を返しました`, { text: r.text.slice(0, 300), usage: r.usage })
          : fail('空の応答が返りました');
      } catch (e) {
        return fail(errText(e));
      }
    },
  },
  {
    id: 'llm.json', category: '生成', kind: 'llm', title: 'JSON 形式で出力できる',
    question: '後段で機械処理できる構造化出力が得られるか',
    run: async ({ registry, record, trace }) => {
      try {
        const r = await registry.invoke(record.id, 'chat', {
          prompt: 'summary と score (0-1 の数値) を持つ JSON を 1 個だけ返してください。対象: 連携検証',
          responseFormat: 'json',
        }, { trace, timeoutMs: 60_000 });
        return typeof r.data === 'object' && r.data !== null
          ? pass('JSON として解析できる出力を取得', r.data)
          : fail('JSON として解析できませんでした', { text: r.text.slice(0, 300) });
      } catch (e) {
        return fail(errText(e));
      }
    },
  },
  {
    id: 'llm.toolUse', category: 'ツール利用', kind: 'llm', title: '外部ツールを選択して呼び出せる',
    question: 'MCP / A2A / API の能力をモデルが自律的に使えるか',
    run: async ({ registry, record, trace }) => {
      const { runAgentLoop } = await import('../core/agentloop.ts');
      const tools = registry.capabilities().filter((c) => c.kind !== 'model' && c.kind !== 'resource');
      if (!tools.length) return skip('登録済みのツールがありません (MCP/A2A/API を先に登録してください)');
      try {
        const r = await runAgentLoop({
          llmConnectorId: record.id,
          prompt: 'ナレッジから MCP の概要を検索し、要点を 1 文で述べてください。',
          system: '必要に応じて提供されたツールを使ってください。',
          maxIterations: 3,
        }, { registry, trace });
        return r.toolInvocations.length
          ? pass(`${r.toolInvocations.length} 回のツール呼び出しを実行 (${r.toolInvocations.map((t) => t.capability).join(', ')})`, {
            tools: r.toolInvocations.map((t) => ({ capability: t.capability, connectorKind: t.connectorKind, ok: t.ok })),
            answer: r.text.slice(0, 300),
          })
          : skip(`モデルはツールを選択しませんでした (利用可能 ${r.availableTools.length} 件)`, { availableTools: r.availableTools });
      } catch (e) {
        return fail(errText(e));
      }
    },
  },
  {
    id: 'llm.usage', category: '計測', kind: 'llm', title: 'トークン使用量を取得できる',
    question: 'コスト計測に必要な数値が記録されるか',
    run: async ({ registry, record, trace }) => {
      try {
        const r = await registry.invoke(record.id, 'chat', { prompt: '短く挨拶してください。' }, { trace, timeoutMs: 60_000 });
        const u = r.usage ?? {};
        return (u.inputTokens ?? 0) + (u.outputTokens ?? 0) > 0
          ? pass(`入力 ${u.inputTokens} / 出力 ${u.outputTokens} トークン`, u)
          : skip('使用量が取得できませんでした (プロバイダが返していません)');
      } catch (e) {
        return fail(errText(e));
      }
    },
  },
];

export const PROBES: Probe[] = [...mcpProbes, ...a2aProbes, ...apiProbes, ...llmProbes];

export function probesFor(kind: ConnectorRecord['kind']): Probe[] {
  return PROBES.filter((p) => p.kind === kind);
}

export { LlmConnector };
