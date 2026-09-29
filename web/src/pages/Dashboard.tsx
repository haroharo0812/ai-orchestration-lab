import { useEffect, useState } from 'react';
import { api, type Overview } from '../lib/api.ts';
import { Banner, Empty, KindTag, Spinner, StatusTag, dt, ms } from '../components/ui.tsx';

const KIND_DESC: Record<string, string> = {
  mcp: 'MCP サーバ (ツール / リソース / プロンプト)',
  a2a: 'A2A エージェント (タスク委譲)',
  api: 'REST API (OpenAPI 取り込み)',
  llm: 'LLM プロバイダ (生成 / ツール選択)',
};

export function Dashboard({ onNavigate }: { onNavigate: (page: string, id?: string) => void }): React.JSX.Element {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async (): Promise<void> => {
    try { setData(await api.overview()); setError(null); } catch (e) { setError(String(e)); }
  };

  useEffect(() => { void load(); }, []);

  const refreshAll = async (): Promise<void> => {
    setBusy(true);
    try {
      await api.healthAll();
      await api.discoverAll();
      await load();
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };

  if (error) return <Banner type="error">{error}</Banner>;
  if (!data) return <Empty><Spinner /> 読み込み中…</Empty>;

  return (
    <>
      <div className="page-head">
        <div>
          <h2>ダッシュボード</h2>
          <p>
            LLM・MCP サーバ・A2A エージェント・REST API を 1 つのワークフローに束ねて実行し、
            やり取りしたプロトコルの生フレームまで記録・検証するためのローカル環境です。
          </p>
        </div>
        <div className="spacer" />
        <button className="primary" onClick={() => void refreshAll()} disabled={busy}>
          {busy ? <><Spinner /> 確認中…</> : '疎通確認 + 能力再取得'}
        </button>
      </div>

      <div className="grid c4">
        <div className="stat">
          <div className="label">連携先</div>
          <div className="value">{data.connectors.enabled} <span style={{ fontSize: 15 }} className="dim">/ {data.connectors.total}</span></div>
          <div className="sub">有効 / 登録済み・疎通 正常 {data.connectors.up} / 異常 {data.connectors.down}</div>
        </div>
        <div className="stat">
          <div className="label">利用できる能力</div>
          <div className="value">{data.capabilities.total}</div>
          <div className="sub">
            {Object.entries(data.capabilities.byKind).map(([k, v]) => `${k} ${v}`).join(' / ') || '未取得'}
          </div>
        </div>
        <div className="stat">
          <div className="label">ワークフロー</div>
          <div className="value">{data.workflows}</div>
          <div className="sub">実行 {data.totals.runs} 回 / ステップ {data.totals.steps}</div>
        </div>
        <div className="stat">
          <div className="label">記録済みフレーム</div>
          <div className="value">{data.totals.frames}</div>
          <div className="sub">JSON-RPC / HTTP の送受信すべて</div>
        </div>
      </div>

      <div className="grid c2" style={{ marginTop: 14 }}>
        <div className="card">
          <h3>連携先の内訳</h3>
          <table>
            <thead><tr><th>種別</th><th>件数</th><th>内容</th></tr></thead>
            <tbody>
              {(['mcp', 'a2a', 'api', 'llm'] as const).map((k) => (
                <tr key={k} className="clickable" onClick={() => onNavigate('connectors')}>
                  <td><KindTag kind={k} /></td>
                  <td>{data.connectors.byKind[k] ?? 0}</td>
                  <td className="dim">{KIND_DESC[k]}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h4>能力の内訳 (連携先種別ごと)</h4>
          <div className="chip-row">
            {Object.entries(data.capabilities.byConnectorKind).map(([k, v]) => (
              <span key={k} className="chip">{KIND_DESC[k]?.split(' ')[0] ?? k}: {v}</span>
            ))}
          </div>
        </div>

        <div className="card">
          <h3>本システムを外部から呼ぶ</h3>
          <p className="dim" style={{ fontSize: 12, marginTop: 0 }}>
            登録したワークフローは、そのまま A2A スキル / MCP ツールとして外部へ公開されます。
          </p>
          <table>
            <tbody>
              <tr><td className="nowrap">A2A Agent Card</td><td className="mono"><a href={data.endpoints.a2aAgentCard} target="_blank" rel="noopener">{data.endpoints.a2aAgentCard}</a></td></tr>
              <tr><td className="nowrap">A2A JSON-RPC</td><td className="mono">{data.endpoints.a2aRpc}</td></tr>
              <tr><td className="nowrap">MCP (HTTP)</td><td className="mono">{data.endpoints.mcp}</td></tr>
              <tr><td className="nowrap">REST</td><td className="mono">POST /api/workflows/&#123;id&#125;/run</td></tr>
            </tbody>
          </table>
          <h4>直近の能力検証</h4>
          {data.lastProbeRun ? (
            <div className="row">
              <span className="tag pass">合格 {String(data.lastProbeRun.passed)}</span>
              <span className="tag fail">不合格 {String(data.lastProbeRun.failed)}</span>
              <span className="tag skip">対象外 {String(data.lastProbeRun.skipped)}</span>
              <span className="dim" style={{ fontSize: 11.5 }}>{dt(String(data.lastProbeRun.started_at))}</span>
              <button className="small" onClick={() => onNavigate('verification')}>詳細</button>
            </div>
          ) : (
            <div className="row">
              <span className="dim">未実施</span>
              <button className="small" onClick={() => onNavigate('verification')}>検証を実行する</button>
            </div>
          )}
        </div>
      </div>

      <div className="card">
        <h3>直近の実行</h3>
        {data.recentRuns.length === 0 ? <Empty>まだ実行記録がありません。ワークフロー画面から実行してください。</Empty> : (
          <table>
            <thead>
              <tr><th>ワークフロー</th><th>状態</th><th>契機</th><th>ステップ</th><th>所要</th><th>トークン</th><th>開始</th></tr>
            </thead>
            <tbody>
              {data.recentRuns.map((r) => (
                <tr key={r.id} className="clickable" onClick={() => onNavigate('runs', r.id)}>
                  <td>{r.workflowName}</td>
                  <td><StatusTag status={r.status} /></td>
                  <td className="dim">{r.trigger}</td>
                  <td>{r.stepCount}</td>
                  <td className="nowrap">{ms(r.durationMs)}</td>
                  <td className="dim nowrap">{r.tokenIn} / {r.tokenOut}</td>
                  <td className="dim nowrap">{dt(r.startedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
