import { useEffect, useState } from 'react';
import { api, type Capability, type Connector } from '../lib/api.ts';
import { Banner, Empty, Json, JsonEditor, KindTag, Spinner, StatusTag, dt } from '../components/ui.tsx';

const TEMPLATES: Record<string, { name: string; config: Record<string, unknown> }> = {
  mcp: {
    name: '新しい MCP サーバ',
    config: { transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', 'C:/tmp'], timeoutMs: 30000 },
  },
  a2a: { name: '新しい A2A エージェント', config: { baseUrl: 'http://127.0.0.1:9000', timeoutMs: 40000, auth: { type: 'none' } } },
  api: {
    name: '新しい REST API',
    config: { baseUrl: 'https://example.com', openapiUrl: 'https://example.com/openapi.json', healthPath: '/health', retries: 2, auth: { type: 'bearer', tokenEnv: 'MY_API_TOKEN' } },
  },
  llm: { name: '新しい LLM', config: { provider: 'ollama', baseUrl: 'http://localhost:11434', model: 'llama3.1' } },
};

export function Connectors({ focusId }: { focusId?: string }): React.JSX.Element {
  const [items, setItems] = useState<Connector[]>([]);
  const [selected, setSelected] = useState<string | null>(focusId ?? null);
  const [caps, setCaps] = useState<Capability[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [health, setHealth] = useState<Record<string, { ok: boolean; detail: string; latencyMs: number; info?: Record<string, unknown> }>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState({ id: '', name: '', kind: 'mcp', description: '', configText: JSON.stringify(TEMPLATES.mcp.config, null, 2) });

  const load = async (): Promise<void> => {
    try { setItems(await api.connectors()); setError(null); } catch (e) { setError(String(e)); }
  };
  useEffect(() => { void load(); }, []);

  useEffect(() => {
    if (!selected) { setCaps([]); return; }
    void api.capabilities({ connectorId: selected }).then(setCaps).catch(() => setCaps([]));
  }, [selected]);

  const current = items.find((c) => c.id === selected) ?? null;

  const doHealth = async (id: string): Promise<void> => {
    setBusy(`health:${id}`);
    try {
      const r = await api.health(id);
      setHealth((h) => ({ ...h, [id]: r }));
      await load();
    } catch (e) { setError(String(e)); } finally { setBusy(null); }
  };

  const doDiscover = async (id: string): Promise<void> => {
    setBusy(`discover:${id}`);
    try {
      const r = await api.discover(id);
      setCaps(r.items);
      await load();
    } catch (e) { setError(String(e)); } finally { setBusy(null); }
  };

  const doToggle = async (c: Connector): Promise<void> => {
    setBusy(`toggle:${c.id}`);
    try { await api.updateConnector(c.id, { enabled: !c.enabled }); await load(); }
    catch (e) { setError(String(e)); } finally { setBusy(null); }
  };

  const doCreate = async (): Promise<void> => {
    setBusy('create');
    try {
      const config = JSON.parse(draft.configText || '{}');
      const created = await api.createConnector({ id: draft.id || undefined, name: draft.name, kind: draft.kind, description: draft.description, config });
      setCreating(false);
      setSelected(created.id);
      await load();
    } catch (e) { setError(String(e)); } finally { setBusy(null); }
  };

  const doDelete = async (id: string): Promise<void> => {
    if (!confirm(`コネクタ '${id}' を削除します。よろしいですか?`)) return;
    setBusy(`delete:${id}`);
    try { await api.deleteConnector(id); setSelected(null); await load(); }
    catch (e) { setError(String(e)); } finally { setBusy(null); }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h2>連携先</h2>
          <p>LLM / MCP サーバ / A2A エージェント / REST API を登録し、疎通確認と能力の自動取得を行います。秘匿値は tokenEnv で環境変数から読み込んでください。</p>
        </div>
        <div className="spacer" />
        <button onClick={() => void api.discoverAll().then(load)}>全件 能力再取得</button>
        <button className="primary" onClick={() => setCreating(!creating)}>{creating ? '閉じる' : '+ 連携先を追加'}</button>
      </div>

      {error && <Banner type="error">{error}</Banner>}

      {creating && (
        <div className="card">
          <h3>連携先を追加</h3>
          <div className="row" style={{ alignItems: 'flex-start' }}>
            <div style={{ flex: '0 0 150px' }} className="field">
              <label>種別</label>
              <select
                value={draft.kind}
                onChange={(e) => {
                  const kind = e.target.value;
                  setDraft({ ...draft, kind, name: TEMPLATES[kind].name, configText: JSON.stringify(TEMPLATES[kind].config, null, 2) });
                }}
              >
                <option value="mcp">MCP サーバ</option>
                <option value="a2a">A2A エージェント</option>
                <option value="api">REST API</option>
                <option value="llm">LLM</option>
              </select>
            </div>
            <div style={{ flex: '1 1 220px' }} className="field">
              <label>名称</label>
              <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </div>
            <div style={{ flex: '0 0 200px' }} className="field">
              <label>ID (任意)</label>
              <input value={draft.id} onChange={(e) => setDraft({ ...draft, id: e.target.value })} placeholder="自動採番" />
            </div>
          </div>
          <div className="field">
            <label>説明</label>
            <input value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
          </div>
          <JsonEditor label="設定 (JSON)" value={draft.configText} rows={9} onChange={(t) => setDraft({ ...draft, configText: t })} />
          <button className="primary" onClick={() => void doCreate()} disabled={busy === 'create' || !draft.name}>登録する</button>
        </div>
      )}

      <div className="split">
        <div>
          {items.map((c) => (
            <div key={c.id} className={`list-item ${selected === c.id ? 'active' : ''}`} onClick={() => setSelected(c.id)}>
              <div className="row" style={{ gap: 7 }}>
                <KindTag kind={c.kind} />
                <span className="t">{c.name}</span>
                <span style={{ marginLeft: 'auto' }}>
                  {!c.enabled ? <span className="tag skip">無効</span> : <StatusTag status={c.lastStatus} />}
                </span>
              </div>
              <div className="s mono">{c.id}</div>
            </div>
          ))}
          {items.length === 0 && <Empty>連携先がありません</Empty>}
        </div>

        <div>
          {!current ? <Empty>左から連携先を選択してください</Empty> : (
            <>
              <div className="card">
                <div className="row">
                  <KindTag kind={current.kind} />
                  <h3 style={{ margin: 0 }}>{current.name}</h3>
                  <span className="mono dim">{current.id}</span>
                  <div className="spacer" style={{ flex: 1 }} />
                  <button className="small" onClick={() => void doHealth(current.id)} disabled={busy === `health:${current.id}`}>
                    {busy === `health:${current.id}` ? <Spinner /> : '疎通確認'}
                  </button>
                  <button className="small" onClick={() => void doDiscover(current.id)} disabled={busy === `discover:${current.id}`}>
                    {busy === `discover:${current.id}` ? <Spinner /> : '能力を再取得'}
                  </button>
                  <button className="small" onClick={() => void doToggle(current)}>{current.enabled ? '無効化' : '有効化'}</button>
                  <button className="small danger" onClick={() => void doDelete(current.id)}>削除</button>
                </div>
                {current.description && <p className="dim" style={{ fontSize: 12.5 }}>{current.description}</p>}

                {health[current.id] && (
                  <Banner type={health[current.id].ok ? 'ok' : 'error'}>
                    {health[current.id].ok ? '疎通 OK' : '疎通 NG'} ({health[current.id].latencyMs} ms) — {health[current.id].detail}
                  </Banner>
                )}
                {current.lastError && !health[current.id] && <Banner type="error">前回エラー: {current.lastError}</Banner>}
                <div className="dim" style={{ fontSize: 11.5 }}>最終確認: {dt(current.lastCheckedAt)}</div>

                <h4>設定 (秘匿値はマスク済み)</h4>
                <Json value={current.config} max={240} />
                {health[current.id]?.info && (<><h4>接続情報</h4><Json value={health[current.id].info} max={220} /></>)}
              </div>

              <div className="card">
                <h3>能力 ({caps.length})</h3>
                {caps.length === 0 ? <Empty>「能力を再取得」を実行してください</Empty> : (
                  <table>
                    <thead><tr><th>種類</th><th>名称</th><th>説明</th><th></th></tr></thead>
                    <tbody>
                      {caps.map((c) => <CapabilityRow key={c.id} cap={c} />)}
                    </tbody>
                  </table>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

function CapabilityRow({ cap }: { cap: Capability }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('{}');
  const [result, setResult] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const example = (): string => {
    const props = (cap.inputSchema?.properties ?? {}) as Record<string, { type?: string; default?: unknown; description?: string }>;
    const req = (cap.inputSchema?.required ?? []) as string[];
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) {
      if (!req.includes(k) && v.default === undefined) continue;
      out[k] = v.default ?? (v.type === 'number' || v.type === 'integer' ? 0 : v.type === 'boolean' ? false : v.type === 'array' ? [] : v.type === 'object' ? {} : '');
    }
    return JSON.stringify(out, null, 2);
  };

  const run = async (): Promise<void> => {
    setBusy(true); setErr(null);
    try {
      const r = await api.invoke(cap.connectorId, cap.name, JSON.parse(input || '{}'));
      setResult(r);
    } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };

  return (
    <>
      <tr className="clickable" onClick={() => { if (!open) setInput(example()); setOpen(!open); }}>
        <td><span className="tag engine">{cap.kind}</span></td>
        <td className="mono">{cap.name}</td>
        <td className="dim"><span className="truncate">{cap.description || cap.title}</span></td>
        <td className="nowrap">{open ? '▾' : '▸'}</td>
      </tr>
      {open && (
        <tr>
          <td colSpan={4} style={{ background: 'var(--bg)' }}>
            {cap.inputSchema && (<><div className="dim" style={{ fontSize: 11 }}>入力スキーマ</div><Json value={cap.inputSchema} max={160} /></>)}
            <div className="field" style={{ marginTop: 8 }}>
              <label>入力 (JSON)</label>
              <textarea rows={4} value={input} onChange={(e) => setInput(e.target.value)} spellCheck={false} />
            </div>
            <button className="small primary" onClick={() => void run()} disabled={busy}>{busy ? <Spinner /> : 'この能力を実行'}</button>
            {err && <Banner type="error">{err}</Banner>}
            {result !== null && (
              <div style={{ marginTop: 8 }}>
                <div className="dim" style={{ fontSize: 11 }}>結果</div>
                <Json value={result} max={300} />
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
