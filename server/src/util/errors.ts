/** 連携先の失敗を「どの層で落ちたか」まで含めて記録するためのエラー型。 */
export class ConnectorError extends Error {
  readonly kind: string;
  readonly connectorId: string;
  readonly detail: unknown;
  readonly retryable: boolean;

  constructor(opts: {
    kind: string;
    connectorId: string;
    message: string;
    detail?: unknown;
    retryable?: boolean;
    cause?: unknown;
  }) {
    super(opts.message, { cause: opts.cause });
    this.name = 'ConnectorError';
    this.kind = opts.kind;
    this.connectorId = opts.connectorId;
    this.detail = opts.detail ?? null;
    this.retryable = opts.retryable ?? false;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      kind: this.kind,
      connectorId: this.connectorId,
      message: this.message,
      detail: this.detail,
      retryable: this.retryable,
    };
  }
}

export function describeError(e: unknown): { message: string; detail: unknown } {
  if (e instanceof ConnectorError) return { message: e.message, detail: e.toJSON() };
  if (e instanceof Error) return { message: e.message, detail: { name: e.name, stack: e.stack } };
  return { message: String(e), detail: null };
}
