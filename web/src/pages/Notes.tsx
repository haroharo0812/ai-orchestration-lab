import { useEffect, useState } from 'react';
import { api, type Connector, type Note } from '../lib/api.ts';
import { Banner, Empty, dt } from '../components/ui.tsx';

const VERDICTS: Record<string, string> = {
  works: '実現可能', limited: '条件付き', unsupported: '実現不可', info: '参考',
};
const VERDICT_TAG: Record<string, string> = { works: 'pass', limited: 'running', unsupported: 'fail', info: 'skip' };

export function Notes(): React.JSX.Element {
  const [items, setItems] = useState<Note[]>([]);
  const [connectors, setConnectors] = useState<Connector[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState({ title: '', body: '', verdict: 'works', subjectType: 'general', subjectId: '', tags: '' });

  const load = async (): Promise<void> => {
    try { setItems(await api.notes()); } catch (e) { setError(String(e)); }
  };
  useEffect(() => { void load(); void api.connectors().then(setConnectors); }, []);

  const add = async (): Promise<void> => {
    if (!draft.title.trim()) return;
    try {
      await api.addNote({ ...draft, subjectId: draft.subjectId || null });
      setDraft({ title: '', body: '', verdict: 'works', subjectType: 'general', subjectId: '', tags: '' });
      await load();
    } catch (e) { setError(String(e)); }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h2>検証メモ</h2>
          <p>自動検証では拾いきれない気づき (仕様の癖・制約・回避策) を残します。Markdown レポートの「検証メモ」章にそのまま出力されます。</p>
        </div>
      </div>

      {error && <Banner type="error">{error}</Banner>}

      <div className="card">
        <h3>メモを追加</h3>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <div className="field" style={{ flex: '1 1 320px' }}>
            <label>表題</label>
            <input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} placeholder="例: A2A の streaming は slow-report で 9 イベント受信できた" />
          </div>
          <div className="field" style={{ flex: '0 0 140px' }}>
            <label>判定</label>
            <select value={draft.verdict} onChange={(e) => setDraft({ ...draft, verdict: e.target.value })}>
              {Object.entries(VERDICTS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
          <div className="field" style={{ flex: '0 0 180px' }}>
            <label>対象種別</label>
            <select value={draft.subjectType} onChange={(e) => setDraft({ ...draft, subjectType: e.target.value, subjectId: '' })}>
              <option value="general">全般</option>
              <option value="connector">連携先</option>
              <option value="workflow">ワークフロー</option>
              <option value="run">実行</option>
              <option value="probe">検証項目</option>
            </select>
          </div>
          <div className="field" style={{ flex: '0 0 200px' }}>
            <label>対象</label>
            {draft.subjectType === 'connector' ? (
              <select value={draft.subjectId} onChange={(e) => setDraft({ ...draft, subjectId: e.target.value })}>
                <option value="">(未指定)</option>
                {connectors.map((c) => <option key={c.id} value={c.id}>{c.id}</option>)}
              </select>
            ) : (
              <input value={draft.subjectId} onChange={(e) => setDraft({ ...draft, subjectId: e.target.value })} placeholder="ID (任意)" />
            )}
          </div>
        </div>
        <div className="field">
          <label>本文</label>
          <textarea rows={4} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
        </div>
        <div className="row">
          <div className="field" style={{ flex: '0 0 260px', marginBottom: 0 }}>
            <label>タグ (カンマ区切り)</label>
            <input value={draft.tags} onChange={(e) => setDraft({ ...draft, tags: e.target.value })} />
          </div>
          <button className="primary" onClick={() => void add()} disabled={!draft.title.trim()}>追加する</button>
        </div>
      </div>

      <div className="card">
        <h3>記録済み ({items.length})</h3>
        {items.length === 0 ? <Empty>まだメモがありません</Empty> : (
          <table>
            <thead><tr><th>判定</th><th>表題</th><th>対象</th><th>本文</th><th>記録日時</th><th></th></tr></thead>
            <tbody>
              {items.map((n) => (
                <tr key={n.id}>
                  <td className="nowrap"><span className={`tag ${VERDICT_TAG[n.verdict] ?? 'skip'}`}>{VERDICTS[n.verdict] ?? n.verdict}</span></td>
                  <td>{n.title}</td>
                  <td className="dim mono" style={{ fontSize: 11 }}>{n.subject_type}{n.subject_id ? ` / ${n.subject_id}` : ''}</td>
                  <td className="dim" style={{ whiteSpace: 'pre-wrap', maxWidth: 420 }}>{n.body}</td>
                  <td className="dim nowrap">{dt(n.created_at)}</td>
                  <td><button className="small danger" onClick={() => void api.deleteNote(n.id).then(load)}>削除</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
