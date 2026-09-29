import { useEffect, useState } from 'react';
import { api, type Frame, type RunStep, type RunSummary } from '../lib/api.ts';
import { Banner, Empty, Json, KindTag, Spinner, StatusTag, dt, ms } from '../components/ui.tsx';

const PROTO_LABEL: Record<string, string> = {
  mcp: 'MCP', a2a: 'A2A', http: 'HTTP', llm: 'LLM', engine: 'エンジン',
};

export function Runs({ focusId }: { focusId?: string }): React.JSX.Element {
  const [items, setItems] = useState<RunSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(focusId ?? null);
  const [detail, setDetail] = useState<{ run: Record<string, unknown>; steps: RunStep[]; frames: Frame[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [protoFilter, setProtoFilter] = useState<string>('all');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    void api.runs(80).then((r) => {
      setItems(r);
      if (!selected && r[0]) setSelected(r[0].id);
    }).catch((e) => setError(String(e)));
  }, []);

  useEffect(() => {
    if (!selected) return;
    setLoading(true);
    void api.run(selected).then(setDetail).catch((e) => setError(String(e))).finally(() => setLoading(false));
  }, [selected]);

  useEffect(() => { if (focusId) setSelected(focusId); }, [focusId]);

  const frames = (detail?.frames ?? []).filter((f) => protoFilter === 'all' || f.protocol === protoFilter);
  const protocols = [...new Set((detail?.frames ?? []).map((f) => f.protocol))];

  return (
    <>
      <div className="page-head">
        <div>
          <h2>実行記録</h2>
          <p>ステップごとの入出力に加え、MCP / A2A の JSON-RPC と HTTP の生フレームを送受信の向きまで含めて保存しています。後から「何をどう呼んで何が返ったか」を再確認できます。</p>
        </div>
      </div>

      {error && <Banner type="error">{error}</Banner>}

      <div className="split">
        <div>
          {items.map((r) => (
            <div key={r.id} className={`list-item ${selected === r.id ? 'active' : ''}`} onClick={() => setSelected(r.id)}>
              <div className="row" style={{ gap: 7 }}>
                <StatusTag status={r.status} />
                <span className="t">{r.workflowName}</span>
              </div>
              <div className="s">{dt(r.startedAt)} / {ms(r.durationMs)} / {r.stepCount} ステップ / {r.trigger}</div>
            </div>
          ))}
          {items.length === 0 && <Empty>実行記録がありません</Empty>}
        </div>

        <div>
          {loading && <Empty><Spinner /> 読み込み中…</Empty>}
          {!loading && !detail && <Empty>左から実行を選択してください</Empty>}
          {!loading && detail && (
            <>
              <div className="card">
                <div className="row">
                  <h3 style={{ margin: 0 }}>{String(detail.run.workflow_name)}</h3>
                  <StatusTag status={String(detail.run.status)} />
                  <span className="dim mono">{String(detail.run.id)}</span>
                </div>
                <div className="row dim" style={{ fontSize: 12 }}>
                  <span>開始 {dt(String(detail.run.started_at))}</span>
                  <span>所要 {ms(Number(detail.run.duration_ms))}</span>
                  <span>契機 {String(detail.run.trigger)}</span>
                  <span>トークン 入 {String(detail.run.token_in)} / 出 {String(detail.run.token_out)}</span>
                </div>
                {detail.run.error ? <Banner type="error">{JSON.stringify((detail.run.error as { message?: string }).message ?? detail.run.error)}</Banner> : null}
                <h4>入力</h4><Json value={detail.run.input} max={160} />
                <h4>出力</h4><Json value={detail.run.output} max={300} />
              </div>

              <div className="card">
                <h3>ステップ ({detail.steps.length})</h3>
                <div className="timeline">
                  {detail.steps.map((s) => <StepItem key={s.id} step={s} frames={detail.frames.filter((f) => f.run_step_id === s.id)} />)}
                </div>
              </div>

              <div className="card">
                <div className="row">
                  <h3 style={{ margin: 0 }}>プロトコルフレーム ({frames.length})</h3>
                  <div style={{ flex: 1 }} />
                  <div className="chip-row">
                    <span className={`chip ${protoFilter === 'all' ? 'on' : ''}`} onClick={() => setProtoFilter('all')}>すべて</span>
                    {protocols.map((p) => (
                      <span key={p} className={`chip ${protoFilter === p ? 'on' : ''}`} onClick={() => setProtoFilter(p)}>{PROTO_LABEL[p] ?? p}</span>
                    ))}
                  </div>
                </div>
                {frames.length === 0 ? <Empty>フレームがありません</Empty> : frames.map((f) => <FrameItem key={f.id} frame={f} />)}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

function StepItem({ step, frames }: { step: RunStep; frames: Frame[] }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div className={`tl-item ${step.status}`}>
      <div className="row" style={{ gap: 8, cursor: 'pointer' }} onClick={() => setOpen(!open)}>
        <span className="mono">{step.step_id}</span>
        <span className="tag engine">{step.step_type}</span>
        {step.connector_id && <span className="dim mono" style={{ fontSize: 11 }}>{step.connector_id}</span>}
        <StatusTag status={step.status} />
        <span className="dim" style={{ fontSize: 11.5 }}>{ms(step.duration_ms)}{step.attempt > 1 ? ` / ${step.attempt} 回試行` : ''}</span>
        <span className="dim" style={{ fontSize: 11 }}>フレーム {frames.length}</span>
        <span className="dim">{open ? '▾' : '▸'}</span>
      </div>
      {open && (
        <div style={{ marginTop: 6 }}>
          <div className="dim" style={{ fontSize: 11 }}>入力</div><Json value={step.input} max={180} />
          <div className="dim" style={{ fontSize: 11, marginTop: 6 }}>出力</div><Json value={step.output} max={260} />
          {step.error ? (<><div className="dim" style={{ fontSize: 11, marginTop: 6 }}>エラー</div><Json value={step.error} max={180} /></>) : null}
        </div>
      )}
    </div>
  );
}

function FrameItem({ frame }: { frame: Frame }): React.JSX.Element {
  return (
    <details className="frame">
      <summary>
        <span className={`dir ${frame.direction}`}>{frame.direction === 'out' ? '→' : '←'}</span>
        <KindTag kind={frame.protocol === 'http' ? 'api' : frame.protocol} />
        <span className="mono">{frame.method || '-'}</span>
        <span className="dim truncate">{frame.summary}</span>
        <span style={{ marginLeft: 'auto' }} className="dim nowrap">
          {frame.transport && <span style={{ marginRight: 8 }}>{frame.transport}</span>}
          {frame.duration_ms !== null ? ms(frame.duration_ms) : ''}
        </span>
      </summary>
      <div className="body"><Json value={frame.payload} max={340} /></div>
    </details>
  );
}
