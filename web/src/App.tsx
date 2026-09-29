import { useEffect, useState } from 'react';
import { api, type Overview } from './lib/api.ts';
import { Dashboard } from './pages/Dashboard.tsx';
import { Connectors } from './pages/Connectors.tsx';
import { Capabilities } from './pages/Capabilities.tsx';
import { Workflows } from './pages/Workflows.tsx';
import { Runs } from './pages/Runs.tsx';
import { Verification } from './pages/Verification.tsx';
import { Playground } from './pages/Playground.tsx';
import { Notes } from './pages/Notes.tsx';

interface NavEntry { id: string; label: string; ico: string; count?: (o: Overview | null) => number | undefined }

const NAV: NavEntry[] = [
  { id: 'dashboard', label: 'ダッシュボード', ico: '◧' },
  { id: 'connectors', label: '連携先', ico: '⇄', count: (o) => o?.connectors.total },
  { id: 'capabilities', label: '能力カタログ', ico: '≡', count: (o) => o?.capabilities.total },
  { id: 'workflows', label: 'ワークフロー', ico: '⛓', count: (o) => o?.workflows },
  { id: 'playground', label: 'エージェント試行', ico: '◈' },
  { id: 'runs', label: '実行記録', ico: '⏱', count: (o) => o?.totals.runs },
  { id: 'verification', label: '能力検証', ico: '✓' },
  { id: 'notes', label: '検証メモ', ico: '✎', count: (o) => o?.totals.notes },
];

export function App(): React.JSX.Element {
  const [page, setPage] = useState('dashboard');
  const [focus, setFocus] = useState<string | undefined>();
  const [overview, setOverview] = useState<Overview | null>(null);

  const refresh = (): void => { void api.overview().then(setOverview).catch(() => setOverview(null)); };
  useEffect(() => { refresh(); }, [page]);

  const navigate = (p: string, id?: string): void => { setPage(p); setFocus(id); };

  return (
    <div className="app">
      <nav className="sidebar">
        <div className="brand">
          <h1>AI連携オーケストレーション</h1>
          <p>検証ラボ / A2A・MCP・API</p>
        </div>
        {NAV.map((n) => (
          <button key={n.id} className={`nav-item ${page === n.id ? 'active' : ''}`} onClick={() => navigate(n.id)}>
            <span className="ico">{n.ico}</span>
            <span>{n.label}</span>
            {n.count?.(overview) !== undefined && <span className="count">{n.count(overview)}</span>}
          </button>
        ))}
        <div className="sidebar-foot">
          <div>公開エンドポイント</div>
          <code>{overview?.endpoints.a2aAgentCard ?? '/.well-known/agent-card.json'}</code>
          <br />
          <code>{overview?.endpoints.mcp ?? '/mcp'}</code>
        </div>
      </nav>

      <main className="main">
        {page === 'dashboard' && <Dashboard onNavigate={navigate} />}
        {page === 'connectors' && <Connectors focusId={focus} />}
        {page === 'capabilities' && <Capabilities />}
        {page === 'workflows' && <Workflows onOpenRun={(id) => navigate('runs', id)} />}
        {page === 'playground' && <Playground />}
        {page === 'runs' && <Runs focusId={focus} />}
        {page === 'verification' && <Verification />}
        {page === 'notes' && <Notes />}
      </main>
    </div>
  );
}
