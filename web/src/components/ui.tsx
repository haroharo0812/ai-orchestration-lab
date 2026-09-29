import { useState, type ReactNode } from 'react';

export function Tag({ kind, children }: { kind: string; children?: ReactNode }): React.JSX.Element {
  return <span className={`tag ${kind}`}>{children ?? kind}</span>;
}

const KIND_LABEL: Record<string, string> = {
  mcp: 'MCP', a2a: 'A2A', api: 'REST API', llm: 'LLM', engine: 'エンジン',
};

export function KindTag({ kind }: { kind: string }): React.JSX.Element {
  return <span className={`tag ${kind}`}>{KIND_LABEL[kind] ?? kind}</span>;
}

const STATUS_LABEL: Record<string, string> = {
  succeeded: '成功', failed: '失敗', skipped: 'スキップ', running: '実行中', canceled: '中止',
  pass: '合格', fail: '不合格', skip: '対象外', up: '正常', down: '異常', unknown: '未確認',
};

export function StatusTag({ status }: { status: string }): React.JSX.Element {
  return <span className={`tag ${status}`}>{STATUS_LABEL[status] ?? status}</span>;
}

export function Json({ value, max }: { value: unknown; max?: number }): React.JSX.Element {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return <pre className="json" style={max ? { maxHeight: max } : undefined}>{text ?? 'null'}</pre>;
}

export function Banner({ type, children }: { type: 'error' | 'info' | 'ok'; children: ReactNode }): React.JSX.Element {
  return <div className={`banner ${type}`}>{children}</div>;
}

export function Empty({ children }: { children: ReactNode }): React.JSX.Element {
  return <div className="empty">{children}</div>;
}

export function Spinner(): React.JSX.Element {
  return <span className="spinner" />;
}

export function ms(v: number | null | undefined): string {
  if (v === null || v === undefined) return '-';
  return v >= 1000 ? `${(v / 1000).toFixed(2)} 秒` : `${v} ms`;
}

export function dt(v: string | null | undefined): string {
  if (!v) return '-';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toLocaleString('ja-JP', { hour12: false });
}

export function Collapse({ title, children, open }: { title: ReactNode; children: ReactNode; open?: boolean }): React.JSX.Element {
  const [isOpen, setOpen] = useState(open ?? false);
  return (
    <div style={{ marginBottom: 8 }}>
      <button className="small" onClick={() => setOpen(!isOpen)} style={{ marginBottom: 6 }}>
        {isOpen ? '▾' : '▸'} {title}
      </button>
      {isOpen && children}
    </div>
  );
}

/** JSON テキストエリア。不正な JSON は入力中も保持しつつ、有効時のみ onValid を呼ぶ */
export function JsonEditor({
  value, onChange, rows = 10, label,
}: { value: string; onChange: (text: string, parsed: unknown | undefined) => void; rows?: number; label?: string }): React.JSX.Element {
  let error: string | null = null;
  try {
    if (value.trim()) JSON.parse(value);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return (
    <div className="field">
      {label && <label>{label}</label>}
      <textarea
        rows={rows}
        value={value}
        spellCheck={false}
        onChange={(e) => {
          const t = e.target.value;
          let parsed: unknown | undefined;
          try { parsed = t.trim() ? JSON.parse(t) : {}; } catch { parsed = undefined; }
          onChange(t, parsed);
        }}
        style={error ? { borderColor: 'var(--ng)' } : undefined}
      />
      {error && <div style={{ color: 'var(--ng)', fontSize: 11, marginTop: 3 }}>JSON エラー: {error}</div>}
    </div>
  );
}
