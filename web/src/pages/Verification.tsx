import { useEffect, useMemo, useState } from 'react';
import { api, streamPost, type ProbeResult } from '../lib/api.ts';
import { Banner, Empty, Json, KindTag, Spinner } from '../components/ui.tsx';

const MARK: Record<string, string> = { pass: '○', fail: '×', skip: '－' };
const KIND_ORDER = ['mcp', 'a2a', 'api', 'llm', 'engine'];

interface Probe { id: string; category: string; title: string; question: string; kind: string }

function norm(r: ProbeResult): { probeId: string; connectorId: string | null; connectorKind: string } {
  return {
    probeId: r.probeId ?? r.probe_id ?? '',
    connectorId: r.connectorId ?? r.connector_id ?? null,
    connectorKind: r.connectorKind ?? r.connector_kind ?? '',
  };
}

export function Verification(): React.JSX.Element {
  const [probes, setProbes] = useState<Probe[]>([]);
  const [rows, setRows] = useState<ProbeResult[]>([]);
  const [running, setRunning] = useState(false);
  const [live, setLive] = useState<ProbeResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProbeResult | null>(null);

  const load = async (): Promise<void> => {
    try {
      const m = await api.probeMatrix();
      setProbes(m.probes);
      setRows(m.rows);
    } catch (e) { setError(String(e)); }
  };
  useEffect(() => { void load(); }, []);

  const run = async (): Promise<void> => {
    setRunning(true); setLive([]); setError(null);
    try {
      await streamPost('/api/probes/stream', { target: 'all' }, (event, data) => {
        if (event === 'probe') setLive((p) => [...p, data as ProbeResult]);
        if (event === 'error') setError(JSON.stringify(data));
      });
      await load();
    } catch (e) { setError(String(e)); } finally { setRunning(false); }
  };

  const shown = live.length > 0 ? live : rows;

  const columns = useMemo(() => {
    const set = new Map<string, string>();
    for (const r of shown) {
      const n = norm(r);
      set.set(n.connectorId ?? 'engine', n.connectorKind);
    }
    return [...set.entries()].sort((a, b) => KIND_ORDER.indexOf(a[1]) - KIND_ORDER.indexOf(b[1]));
  }, [shown]);

  const byCell = useMemo(() => {
    const map = new Map<string, ProbeResult>();
    for (const r of shown) {
      const n = norm(r);
      map.set(`${n.connectorId ?? 'engine'}|${n.probeId}`, r);
    }
    return map;
  }, [shown]);

  const relevantProbes = useMemo(() => {
    const ids = new Set(shown.map((r) => norm(r).probeId));
    const filtered = probes.filter((p) => ids.has(p.id));
    return (filtered.length ? filtered : probes).sort(
      (a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.category.localeCompare(b.category, 'ja'),
    );
  }, [probes, shown]);

  const counts = { pass: 0, fail: 0, skip: 0 };
  for (const r of shown) counts[r.status] += 1;

  return (
    <>
      <div className="page-head">
        <div>
          <h2>能力検証</h2>
          <p>
            登録済みの連携先とオーケストレーション機能に対して検証項目を実行し、
            「何が出来て、何が出来ないか」を ○ / × / － の表として残します。結果は Markdown レポートにも出力できます。
          </p>
        </div>
        <div className="spacer" />
        <a className="btn" href="/api/report" target="_blank" rel="noopener" style={{ textDecoration: 'none', display: 'inline-block' }}>レポート (Markdown)</a>
        <button className="primary" onClick={() => void run()} disabled={running}>
          {running ? <><Spinner /> 検証中… ({live.length})</> : '検証を実行'}
        </button>
      </div>

      {error && <Banner type="error">{error}</Banner>}

      <div className="grid c4">
        <div className="stat"><div className="label">合格</div><div className="value" style={{ color: 'var(--ok)' }}>{counts.pass}</div></div>
        <div className="stat"><div className="label">不合格</div><div className="value" style={{ color: counts.fail ? 'var(--ng)' : undefined }}>{counts.fail}</div></div>
        <div className="stat"><div className="label">対象外</div><div className="value dim">{counts.skip}</div></div>
        <div className="stat"><div className="label">検証項目</div><div className="value">{relevantProbes.length}</div><div className="sub">連携先 {columns.length} 件に対して実施</div></div>
      </div>

      {shown.length === 0 ? (
        <div className="card"><Empty>まだ検証されていません。「検証を実行」を押してください。</Empty></div>
      ) : (
        <div className="card" style={{ marginTop: 14 }}>
          <h3>能力マトリクス</h3>
          <div className="matrix-wrap">
            <table className="matrix">
              <thead>
                <tr>
                  <th>分類</th>
                  <th>検証項目</th>
                  {columns.map(([id, kind]) => (
                    <th key={id} className="rot"><KindTag kind={kind} /><div className="mono" style={{ fontSize: 10 }}>{id}</div></th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {relevantProbes.map((p) => (
                  <tr key={p.id}>
                    <td className="dim nowrap">{p.category}</td>
                    <td>
                      <div>{p.title}</div>
                      <div className="dim" style={{ fontSize: 11 }}>{p.question}</div>
                    </td>
                    {columns.map(([id]) => {
                      const r = byCell.get(`${id}|${p.id}`);
                      return (
                        <td
                          key={id}
                          className={`cell ${r?.status ?? ''}`}
                          title={r ? `${r.status}: ${r.detail}` : ''}
                          onClick={() => r && setDetail(r)}
                          style={{ cursor: r ? 'pointer' : 'default' }}
                        >
                          {r ? MARK[r.status] : ''}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="dim" style={{ fontSize: 11.5, marginTop: 8 }}>○ = 合格 / × = 不合格 / － = 対象外 (機能が宣言されていない等)。セルをクリックすると詳細が出ます。</div>
        </div>
      )}

      {detail && (
        <div className="card">
          <div className="row">
            <h3 style={{ margin: 0 }}>{detail.title}</h3>
            <span className={`tag ${detail.status}`}>{detail.status === 'pass' ? '合格' : detail.status === 'fail' ? '不合格' : '対象外'}</span>
            <div style={{ flex: 1 }} />
            <button className="small" onClick={() => setDetail(null)}>閉じる</button>
          </div>
          <p className="dim" style={{ fontSize: 12.5 }}>{norm(detail).probeId} / {norm(detail).connectorId ?? 'engine'}</p>
          <Banner type={detail.status === 'fail' ? 'error' : 'info'}>{detail.detail}</Banner>
          {detail.evidence ? (<><h4>根拠</h4><Json value={detail.evidence} max={340} /></>) : null}
        </div>
      )}

      {running && live.length > 0 && (
        <div className="card">
          <h3>実行中のログ</h3>
          <table>
            <tbody>
              {[...live].reverse().slice(0, 18).map((r, i) => (
                <tr key={i}>
                  <td className="nowrap"><span className={`tag ${r.status}`}>{MARK[r.status]}</span></td>
                  <td className="mono nowrap">{norm(r).connectorId ?? 'engine'}</td>
                  <td>{r.title}</td>
                  <td className="dim"><span className="truncate">{r.detail}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
