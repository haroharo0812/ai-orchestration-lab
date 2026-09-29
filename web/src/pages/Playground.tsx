import { useEffect, useState } from 'react';
import { api, type Capability, type Connector } from '../lib/api.ts';
import { Banner, Empty, Json, KindTag, Spinner, StatusTag, ms } from '../components/ui.tsx';

type AgentResult = Awaited<ReturnType<typeof api.agentRun>>;

const PRESETS = [
  'ナレッジから MCP の概要を検索し、要点を 1 文で述べてください',
  'sensor カテゴリの在庫状況を調べ、欠品があれば発注リードタイムを添えて報告してください',
  '本番環境で一括削除を行う手順のリスクを評価してください',
  '12 * (3 + 4) - 5 を計算してください',
];

export function Playground(): React.JSX.Element {
  const [llms, setLlms] = useState<Connector[]>([]);
  const [llmId, setLlmId] = useState('');
  const [prompt, setPrompt] = useState(PRESETS[1]);
  const [system, setSystem] = useState('あなたは社内の連携検証エージェントです。提供されたツールを必要に応じて使い、取得結果を根拠として示しながら日本語で回答してください。');
  const [kinds, setKinds] = useState<Record<string, boolean>>({ mcp: true, a2a: true, api: true });
  const [maxIterations, setMaxIterations] = useState(4);
  const [tools, setTools] = useState<{ name: string; connectorKind: string; capability: string; connectorId: string; description: string }[]>([]);
  const [result, setResult] = useState<AgentResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [caps, setCaps] = useState<Capability[]>([]);

  useEffect(() => {
    void api.connectors().then((cs) => {
      const enabled = cs.filter((c) => c.kind === 'llm' && c.enabled);
      setLlms(enabled);
      if (enabled[0]) setLlmId(enabled[0].id);
    });
    void api.agentTools().then(setTools).catch(() => setTools([]));
    void api.capabilities().then(setCaps).catch(() => setCaps([]));
  }, []);

  const selectedKinds = Object.entries(kinds).filter(([, v]) => v).map(([k]) => k);
  const activeTools = tools.filter((t) => selectedKinds.includes(t.connectorKind));

  const run = async (): Promise<void> => {
    setBusy(true); setError(null); setResult(null);
    try {
      const r = await api.agentRun({
        llmConnectorId: llmId,
        prompt,
        system,
        maxIterations,
        tools: selectedKinds.map((k) => ({ connectorKind: k })),
      });
      setResult(r);
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h2>エージェント試行</h2>
          <p>
            MCP ツール・A2A スキル・REST API operation をまとめて LLM に渡し、モデル自身にどれを使うか選ばせます。
            選択理由と実行結果がそのまま記録されるので、「この依頼ならどの連携先が呼ばれるか」を確かめられます。
          </p>
        </div>
      </div>

      {error && <Banner type="error">{error}</Banner>}

      <div className="split">
        <div className="card">
          <h3>設定</h3>
          <div className="field">
            <label>LLM コネクタ</label>
            <select value={llmId} onChange={(e) => setLlmId(e.target.value)}>
              {llms.map((l) => <option key={l.id} value={l.id}>{l.name} ({l.id})</option>)}
            </select>
            {llms.length === 0 && <div className="dim" style={{ fontSize: 11 }}>有効な LLM コネクタがありません</div>}
          </div>

          <div className="field">
            <label>渡すツールの種別</label>
            <div className="chip-row">
              {(['mcp', 'a2a', 'api'] as const).map((k) => (
                <span key={k} className={`chip ${kinds[k] ? 'on' : ''}`} onClick={() => setKinds({ ...kinds, [k]: !kinds[k] })}>
                  {k === 'mcp' ? 'MCP ツール' : k === 'a2a' ? 'A2A スキル' : 'REST API'} ({tools.filter((t) => t.connectorKind === k).length})
                </span>
              ))}
            </div>
            <div className="dim" style={{ fontSize: 11, marginTop: 4 }}>合計 {activeTools.length} 件をツールとして渡します</div>
          </div>

          <div className="field">
            <label>最大反復回数</label>
            <input type="number" min={1} max={10} value={maxIterations} onChange={(e) => setMaxIterations(Number(e.target.value))} />
          </div>

          <div className="field">
            <label>システムプロンプト</label>
            <textarea rows={4} value={system} onChange={(e) => setSystem(e.target.value)} />
          </div>

          <div className="field">
            <label>依頼内容</label>
            <textarea rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
            <div className="chip-row" style={{ marginTop: 6 }}>
              {PRESETS.map((p, i) => <span key={i} className="chip" onClick={() => setPrompt(p)}>例 {i + 1}</span>)}
            </div>
          </div>

          <button className="primary" onClick={() => void run()} disabled={busy || !llmId}>
            {busy ? <><Spinner /> 実行中…</> : 'エージェントを実行'}
          </button>
        </div>

        <div>
          {!result ? (
            <div className="card">
              <h3>渡されるツール一覧 ({activeTools.length})</h3>
              {activeTools.length === 0 ? <Empty>連携先の能力を取得してください</Empty> : (
                <table>
                  <thead><tr><th>種別</th><th>ツール名</th><th>能力</th><th>説明</th></tr></thead>
                  <tbody>
                    {activeTools.map((t) => (
                      <tr key={t.name}>
                        <td><KindTag kind={t.connectorKind} /></td>
                        <td className="mono" style={{ fontSize: 11 }}>{t.name}</td>
                        <td className="mono dim" style={{ fontSize: 11 }}>{t.capability}</td>
                        <td className="dim"><span className="truncate">{t.description}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <div className="dim" style={{ fontSize: 11.5, marginTop: 8 }}>
                登録済み能力 {caps.length} 件のうち、LLM 自身とリソースを除いたものがツール化されます。
              </div>
            </div>
          ) : (
            <>
              <div className="card">
                <div className="row">
                  <h3 style={{ margin: 0 }}>回答</h3>
                  <span className="tag engine">{result.model}</span>
                  <span className="dim" style={{ fontSize: 12 }}>
                    反復 {result.iterations} / 終了理由 {result.finishReason} / {ms(result.durationMs)} / トークン 入 {result.usage.inputTokens} 出 {result.usage.outputTokens}
                  </span>
                  <div style={{ flex: 1 }} />
                  <button className="small" onClick={() => setResult(null)}>戻る</button>
                </div>
                <pre className="json" style={{ maxHeight: 340 }}>{result.text || '(空の応答)'}</pre>
              </div>

              <div className="card">
                <h3>ツール呼び出しの記録 ({result.toolInvocations.length})</h3>
                {result.toolInvocations.length === 0 ? (
                  <Empty>モデルはツールを選択しませんでした (利用可能 {result.availableTools.length} 件)</Empty>
                ) : (
                  <div className="timeline">
                    {result.toolInvocations.map((t, i) => (
                      <ToolItem key={i} inv={t} />
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

function ToolItem({ inv }: { inv: AgentResult['toolInvocations'][number] }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div className={`tl-item ${inv.ok ? 'succeeded' : 'failed'}`}>
      <div className="row" style={{ gap: 8, cursor: 'pointer' }} onClick={() => setOpen(!open)}>
        <span className="dim" style={{ fontSize: 11 }}>#{inv.iteration}</span>
        <KindTag kind={inv.connectorKind} />
        <span className="mono">{inv.capability}</span>
        <span className="dim mono" style={{ fontSize: 11 }}>{inv.connectorId}</span>
        <StatusTag status={inv.ok ? 'succeeded' : 'failed'} />
        <span className="dim" style={{ fontSize: 11.5 }}>{ms(inv.durationMs)}</span>
        <span className="dim">{open ? '▾' : '▸'}</span>
      </div>
      {open && (
        <div style={{ marginTop: 6 }}>
          <div className="dim" style={{ fontSize: 11 }}>モデルが渡した引数</div>
          <Json value={inv.input} max={160} />
          <div className="dim" style={{ fontSize: 11, marginTop: 6 }}>連携先からの結果</div>
          <Json value={inv.error ?? inv.output} max={260} />
        </div>
      )}
    </div>
  );
}
