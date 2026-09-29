import { useEffect, useMemo, useState } from 'react';
import { api, type Capability } from '../lib/api.ts';
import { Banner, Empty, Json, KindTag } from '../components/ui.tsx';

export function Capabilities(): React.JSX.Element {
  const [items, setItems] = useState<Capability[]>([]);
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('all');
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => { void api.capabilities().then(setItems).catch((e) => setError(String(e))); }, []);

  const filtered = useMemo(() => items.filter((c) => {
    if (kind !== 'all' && c.connectorKind !== kind) return false;
    if (!q) return true;
    const hay = `${c.name} ${c.title} ${c.description} ${c.connectorId} ${c.connectorName}`.toLowerCase();
    return hay.includes(q.toLowerCase());
  }), [items, q, kind]);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const i of items) c[i.connectorKind] = (c[i.connectorKind] ?? 0) + 1;
    return c;
  }, [items]);

  return (
    <>
      <div className="page-head">
        <div>
          <h2>能力カタログ</h2>
          <p>すべての連携先から取得した能力を 1 つの語彙 (ツール / スキル / operation / リソース / プロンプト / モデル) に正規化して並べています。ここに並ぶものは、そのまま LLM のツールとして渡せます。</p>
        </div>
      </div>

      {error && <Banner type="error">{error}</Banner>}

      <div className="card">
        <div className="row">
          <input placeholder="名称・説明・連携先で絞り込み" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 360 }} />
          <div className="chip-row">
            <span className={`chip ${kind === 'all' ? 'on' : ''}`} onClick={() => setKind('all')}>すべて ({items.length})</span>
            {(['mcp', 'a2a', 'api', 'llm'] as const).map((k) => (
              <span key={k} className={`chip ${kind === k ? 'on' : ''}`} onClick={() => setKind(k)}>
                {k.toUpperCase()} ({counts[k] ?? 0})
              </span>
            ))}
          </div>
        </div>
      </div>

      <div className="card">
        {filtered.length === 0 ? <Empty>該当する能力がありません</Empty> : (
          <table>
            <thead><tr><th>連携先</th><th>種類</th><th>名称</th><th>説明</th><th></th></tr></thead>
            <tbody>
              {filtered.map((c) => (
                <>
                  <tr key={c.id} className="clickable" onClick={() => setOpen(open === c.id ? null : c.id)}>
                    <td className="nowrap"><KindTag kind={c.connectorKind} /> <span className="dim mono" style={{ fontSize: 11 }}>{c.connectorId}</span></td>
                    <td><span className="tag engine">{c.kind}</span></td>
                    <td className="mono">{c.name}</td>
                    <td className="dim"><span className="truncate">{c.description || c.title}</span></td>
                    <td>{open === c.id ? '▾' : '▸'}</td>
                  </tr>
                  {open === c.id && (
                    <tr key={`${c.id}-d`}>
                      <td colSpan={5} style={{ background: 'var(--bg)' }}>
                        {c.inputSchema ? (<><div className="dim" style={{ fontSize: 11 }}>入力スキーマ</div><Json value={c.inputSchema} max={220} /></>) : <span className="dim">入力スキーマなし</span>}
                        {c.meta && Object.keys(c.meta).length > 0 ? (<><div className="dim" style={{ fontSize: 11, marginTop: 6 }}>メタ情報</div><Json value={c.meta} max={160} /></>) : null}
                      </td>
                    </tr>
                  )}
                </>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
