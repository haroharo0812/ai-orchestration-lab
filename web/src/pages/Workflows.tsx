import { useEffect, useMemo, useState } from 'react';
import { api, streamPost, type WorkflowRecord } from '../lib/api.ts';
import { Banner, Empty, Json, JsonEditor, KindTag, Spinner, StatusTag, ms } from '../components/ui.tsx';

interface LiveStep { id: string; status: string; type?: string; error?: string }

const STEP_KIND: Record<string, string> = {
  mcp: 'mcp', a2a: 'a2a', api: 'api', llm: 'llm', agent: 'llm',
};

export function Workflows({ onOpenRun }: { onOpenRun: (runId: string) => void }): React.JSX.Element {
  const [items, setItems] = useState<WorkflowRecord[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [inputText, setInputText] = useState('{}');
  const [live, setLive] = useState<LiveStep[]>([]);
  const [result, setResult] = useState<{ runId: string; status: string; output: unknown; error?: string; durationMs: number } | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [defText, setDefText] = useState('');

  const load = async (): Promise<void> => {
    try { const list = await api.workflows(); setItems(list); setError(null); if (!selected && list[0]) setSelected(list[0].id); }
    catch (e) { setError(String(e)); }
  };
  useEffect(() => { void load(); }, []);

  const current = items.find((w) => w.id === selected) ?? null;

  useEffect(() => {
    if (!current) return;
    const props = current.definition.inputSchema?.properties ?? {};
    const sample: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) if (v.default !== undefined) sample[k] = v.default;
    setInputText(JSON.stringify(sample, null, 2));
    setDefText(JSON.stringify(current.definition, null, 2));
    setLive([]); setResult(null); setEditing(false);
  }, [selected, items]);

  const usedProtocols = useMemo(() => {
    if (!current) return [];
    const set = new Set<string>();
    const walk = (steps: { type: string; with?: unknown }[]): void => {
      for (const s of steps ?? []) {
        if (STEP_KIND[s.type]) set.add(STEP_KIND[s.type]);
        const w = s.with as { steps?: typeof steps; branches?: (typeof steps)[] } | undefined;
        if (w?.steps) walk(w.steps);
        for (const b of w?.branches ?? []) walk(b);
      }
    };
    walk(current.definition.steps as never);
    return [...set];
  }, [current]);

  const run = async (): Promise<void> => {
    if (!current) return;
    setRunning(true); setLive([]); setResult(null); setError(null);
    try {
      const input = JSON.parse(inputText || '{}');
      await streamPost(`/api/workflows/${current.id}/stream`, { input }, (event, data) => {
        const d = data as { stepId?: string; data?: { status?: string; type?: string; error?: string } };
        if (event === 'step.start' && d.stepId) {
          setLive((prev) => [...prev, { id: d.stepId!, status: 'running', type: d.data?.type }]);
        } else if ((event === 'step.end' || event === 'step.skip') && d.stepId) {
          setLive((prev) => {
            const status = event === 'step.skip' ? 'skipped' : (d.data?.status ?? 'succeeded');
            const found = prev.find((s) => s.id === d.stepId && s.status === 'running');
            if (found) return prev.map((s) => (s === found ? { ...s, status, error: d.data?.error } : s));
            return [...prev, { id: d.stepId!, status, error: d.data?.error }];
          });
        } else if (event === 'result') {
          setResult(data as never);
        } else if (event === 'error') {
          setError(JSON.stringify(data));
        }
      });
    } catch (e) { setError(String(e)); } finally { setRunning(false); }
  };

  const save = async (): Promise<void> => {
    try {
      await api.saveWorkflow(JSON.parse(defText));
      setEditing(false);
      await load();
    } catch (e) { setError(String(e)); }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h2>ワークフロー</h2>
          <p>
            逐次 / DAG / 分岐 / 並列 / 反復のステップを組み合わせ、LLM・MCP・A2A・REST API を横断実行します。
            保存したワークフローは A2A スキルおよび MCP ツールとして自動的に外部公開されます。
          </p>
        </div>
        <div className="spacer" />
        <button onClick={() => void api.reloadWorkflows().then(load)}>workflows/ を再読込</button>
      </div>

      {error && <Banner type="error">{error}</Banner>}

      <div className="split">
        <div>
          {items.map((w) => (
            <div key={w.id} className={`list-item ${selected === w.id ? 'active' : ''}`} onClick={() => setSelected(w.id)}>
              <div className="t">{w.name}</div>
              <div className="s">{w.definition.steps.length} ステップ / {w.definition.mode ?? 'sequential'} / v{w.version}</div>
            </div>
          ))}
          {items.length === 0 && <Empty>ワークフローがありません</Empty>}
        </div>

        <div>
          {!current ? <Empty>左からワークフローを選択してください</Empty> : (
            <>
              <div className="card">
                <div className="row">
                  <h3 style={{ margin: 0 }}>{current.name}</h3>
                  {usedProtocols.map((p) => <KindTag key={p} kind={p} />)}
                  <div style={{ flex: 1 }} />
                  <button className="small" onClick={() => setEditing(!editing)}>{editing ? '定義を閉じる' : '定義を編集'}</button>
                </div>
                <p className="dim" style={{ fontSize: 12.5 }}>{current.description}</p>

                {editing ? (
                  <>
                    <JsonEditor label="ワークフロー定義 (JSON)" value={defText} rows={22} onChange={(t) => setDefText(t)} />
                    <button className="primary" onClick={() => void save()}>保存する</button>
                  </>
                ) : (
                  <>
                    <h4>ステップ構成</h4>
                    <table>
                      <thead><tr><th>#</th><th>ID</th><th>種別</th><th>連携先</th><th>名称</th></tr></thead>
                      <tbody>
                        {current.definition.steps.map((s, i) => (
                          <tr key={s.id}>
                            <td className="dim">{i + 1}</td>
                            <td className="mono">{s.id}</td>
                            <td>{STEP_KIND[s.type] ? <KindTag kind={STEP_KIND[s.type]} /> : <span className="tag engine">{s.type}</span>}</td>
                            <td className="mono dim">{s.connector ?? '-'}</td>
                            <td className="dim">{s.name ?? ''}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </>
                )}
              </div>

              <div className="card">
                <h3>実行</h3>
                <JsonEditor label="入力 (JSON)" value={inputText} rows={5} onChange={(t) => setInputText(t)} />
                <button className="primary" onClick={() => void run()} disabled={running}>
                  {running ? <><Spinner /> 実行中…</> : '実行する'}
                </button>

                {live.length > 0 && (
                  <>
                    <h4>進行状況</h4>
                    <div className="timeline">
                      {live.map((s, i) => (
                        <div key={`${s.id}-${i}`} className={`tl-item ${s.status}`}>
                          <span className="mono">{s.id}</span> <StatusTag status={s.status} />
                          {s.error && <div className="dim" style={{ fontSize: 11.5 }}>{s.error}</div>}
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {result && (
                  <>
                    <h4>結果</h4>
                    <div className="row" style={{ marginBottom: 8 }}>
                      <StatusTag status={result.status} />
                      <span className="dim">{ms(result.durationMs)}</span>
                      <button className="small" onClick={() => onOpenRun(result.runId)}>実行記録を開く</button>
                    </div>
                    {result.error && <Banner type="error">{result.error}</Banner>}
                    <Json value={result.output} max={420} />
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}
