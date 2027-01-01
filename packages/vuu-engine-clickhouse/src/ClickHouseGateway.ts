import {
  ClickHouseError,
  ClickHouseLogLevel,
  createClient,
  type ClickHouseClientConfigOptions,
} from "@clickhouse/client";
import {
  abortError,
  SqlBackendClosedError,
  SqlQueryError,
  type SqlBackend,
  type SqlQueryOptions,
  type SqlSettings,
} from "./backend.ts";
import type { Statement } from "./params.ts";

/**
 * The part of @clickhouse/client the gateway uses. A ClickHouseClient
 * satisfies it; tests pass a fake.
 */
export interface QueryClient {
  query(params: {
    query: string;
    format: "JSONCompactEachRow";
    query_params?: Record<string, unknown>;
    clickhouse_settings?: SqlSettings;
    abort_signal?: AbortSignal;
    query_id?: string;
  }): Promise<{ json(): Promise<unknown> }>;
  close(): Promise<void>;
}

export interface ClickHouseGatewayOptions {
  /**
   * Connection options for a client the gateway creates and closes, or a
   * client shared with other code, which the gateway leaves open.
   */
  client: ClickHouseClientConfigOptions | QueryClient;
  /** queries sent at once; later ones wait, first come first served. Default 8 */
  maxConcurrentQueries?: number;
  /** settings for every query, over DEFAULT_SETTINGS */
  settings?: SqlSettings;
  /** start of every query id, default "vuu" */
  queryIdPrefix?: string;
}

/**
 * Settings for every query unless the gateway's or the query's own options
 * override them.
 */
export const DEFAULT_SETTINGS: SqlSettings = {
  max_execution_time: 10,
  max_result_rows: 100_000,
};

/**
 * Settings the gateway always sends, over anything the caller passes:
 * - readonly: the engine only reads, a mistaken statement cannot write;
 * - quoted 64-bit integers: otherwise JSON.parse rounds values beyond 2^53
 *   (ClickHouse 26.12 does not quote them by default);
 * - cancel on close: aborting the HTTP request stops the query on the
 *   server, which otherwise runs it to the end.
 */
export const ENFORCED_SETTINGS: SqlSettings = {
  readonly: 1,
  output_format_json_quote_64bit_integers: 1,
  cancel_http_readonly_queries_on_client_close: 1,
};

const isQueryClient = (
  client: ClickHouseGatewayOptions["client"],
): client is QueryClient =>
  typeof (client as Partial<QueryClient>).query === "function";

interface Waiter {
  resolve: () => void;
  reject: (err: unknown) => void;
}

let gatewayCount = 0;

/**
 * Runs the engine's SQL on a ClickHouse server, through one
 * @clickhouse/client instance shared by every viewport that uses it. It
 * limits how many queries run at once, cancels queries whose signal aborts,
 * and tags each with a query id that names its caller.
 */
export class ClickHouseGateway implements SqlBackend {
  readonly #client: QueryClient;
  readonly #ownsClient: boolean;
  readonly #maxConcurrent: number;
  readonly #settings: SqlSettings;
  readonly #queryIdPrefix: string;
  readonly #waiting: Waiter[] = [];
  #running = 0;
  #queryCount = 0;
  #closed = false;

  constructor({
    client,
    maxConcurrentQueries = 8,
    settings,
    queryIdPrefix = "vuu",
  }: ClickHouseGatewayOptions) {
    if (!Number.isInteger(maxConcurrentQueries) || maxConcurrentQueries < 1) {
      throw Error(
        `[ClickHouseGateway] invalid maxConcurrentQueries ${maxConcurrentQueries}`,
      );
    }
    if (isQueryClient(client)) {
      this.#client = client;
      this.#ownsClient = false;
    } else {
      // The client logs every aborted request as an ERROR, and the engine
      // aborts superseded queries routinely. Every failure reaches the
      // caller as a rejection, so the client's own log is off unless the
      // config asks for it.
      this.#client = createClient({
        ...client,
        log: client.log ?? { level: ClickHouseLogLevel.OFF },
      });
      this.#ownsClient = true;
    }
    this.#maxConcurrent = maxConcurrentQueries;
    this.#settings = { ...DEFAULT_SETTINGS, ...settings };
    // distinguishes gateways within a process and, with the random part,
    // servers sharing a ClickHouse: a running query id must be unique
    this.#queryIdPrefix = `${queryIdPrefix}-${(++gatewayCount).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }

  /** queries running and waiting for a slot */
  get stats() {
    return { running: this.#running, waiting: this.#waiting.length };
  }

  /**
   * Sends the statement straight away when a slot is free, otherwise once
   * the queries ahead of it have finished.
   */
  query<Row extends unknown[] = unknown[]>(
    statement: Statement,
    options: SqlQueryOptions = {},
  ): Promise<Row[]> {
    if (this.#closed) return Promise.reject(new SqlBackendClosedError());
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (this.#running < this.#maxConcurrent) {
      this.#running += 1;
      return this.#run<Row>(statement, options);
    }
    return this.#wait(signal).then(() => this.#run<Row>(statement, options));
  }

  /** Runs a query that holds a slot, and frees the slot when it settles */
  async #run<Row extends unknown[]>(
    { sql, params }: Statement,
    { signal, tag, settings }: SqlQueryOptions,
  ): Promise<Row[]> {
    const queryId = `${this.#queryIdPrefix}-${tag ?? "q"}-${++this.#queryCount}`;
    try {
      const result = await this.#client.query({
        query: sql,
        format: "JSONCompactEachRow",
        query_params: params,
        clickhouse_settings: {
          ...this.#settings,
          ...settings,
          ...ENFORCED_SETTINGS,
        },
        abort_signal: signal,
        query_id: queryId,
      });
      return (await result.json()) as Row[];
    } catch (err) {
      if (signal?.aborted) throw abortError(signal);
      if (err instanceof ClickHouseError) {
        throw new SqlQueryError(err.message, {
          code: err.code,
          type: err.type,
          queryId,
          cause: err,
        });
      }
      throw new SqlQueryError(
        err instanceof Error ? err.message : String(err),
        { queryId, cause: err },
      );
    } finally {
      this.#release();
    }
  }

  /**
   * Rejects the queries waiting for a slot and refuses new ones. Running
   * queries finish. Closes the client if the gateway created it.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const waiting = this.#waiting.splice(0);
    for (const waiter of waiting) waiter.reject(new SqlBackendClosedError());
    if (this.#ownsClient) await this.#client.close();
  }

  /** Resolves when a slot passes to this query, already counted as running */
  #wait(signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.#waiting.indexOf(waiter);
        if (index !== -1) this.#waiting.splice(index, 1);
        reject(abortError(signal));
      };
      const waiter: Waiter = {
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiting.push(waiter);
    });
  }

  #release() {
    const next = this.#waiting.shift();
    if (next) {
      // the slot passes straight to the next query
      next.resolve();
    } else {
      this.#running -= 1;
    }
  }
}
