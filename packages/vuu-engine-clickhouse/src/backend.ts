import type { Statement } from "./params.ts";

/** Values of ClickHouse settings, as @clickhouse/client accepts them */
export type SqlSettings = Record<string, string | number | boolean | undefined>;

export interface SqlQueryOptions {
  /** aborts the query, while it waits for a slot or while it runs */
  signal?: AbortSignal;
  /**
   * Identifies the caller in the query id, so a slow query can be traced in
   * system.query_log, e.g. "vp-12-g3" for viewport 12, generation 3.
   */
  tag?: string;
  /** ClickHouse settings for this query only */
  settings?: SqlSettings;
}

/**
 * Where the engine sends its SQL. Each row of the result is a positional
 * array (JSONCompactEachRow): the values in select-list order.
 */
export interface SqlBackend {
  query<Row extends unknown[] = unknown[]>(
    statement: Statement,
    options?: SqlQueryOptions,
  ): Promise<Row[]>;
}

/** A query rejected by ClickHouse, or that failed to reach it */
export class SqlQueryError extends Error {
  override readonly name = "SqlQueryError";
  /** ClickHouse error code, e.g. "62" for a syntax error; undefined if ClickHouse was not reached */
  readonly code: string | undefined;
  /** ClickHouse error type, e.g. "SYNTAX_ERROR" */
  readonly type: string | undefined;
  readonly queryId: string;

  constructor(
    message: string,
    {
      code,
      type,
      queryId,
      cause,
    }: { code?: string; type?: string; queryId: string; cause?: unknown },
  ) {
    super(message, { cause });
    this.code = code;
    this.type = type;
    this.queryId = queryId;
  }
}

/** The gateway was closed before the query could run */
export class SqlBackendClosedError extends Error {
  override readonly name = "SqlBackendClosedError";
  constructor() {
    super("The SQL backend is closed");
  }
}

/** The error a query rejects with when its signal aborts */
export const abortError = (signal?: AbortSignal): Error => {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  return new DOMException("The query was aborted", "AbortError");
};

export const isAbortError = (err: unknown): boolean =>
  err instanceof Error && err.name === "AbortError";
