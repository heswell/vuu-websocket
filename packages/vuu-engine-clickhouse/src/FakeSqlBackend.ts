import {
  abortError,
  type SqlBackend,
  type SqlQueryOptions,
} from "./backend.ts";
import type { Statement } from "./params.ts";

export type FakeQueryState = "pending" | "resolved" | "rejected" | "aborted";

/** One query sent to a FakeSqlBackend, which the test settles */
export class FakeQuery {
  readonly statement: Statement;
  readonly options: SqlQueryOptions;
  readonly promise: Promise<unknown[][]>;
  #state: FakeQueryState = "pending";
  #resolve!: (rows: unknown[][]) => void;
  #reject!: (err: unknown) => void;

  constructor(statement: Statement, options: SqlQueryOptions) {
    this.statement = statement;
    this.options = options;
    this.promise = new Promise<unknown[][]>((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    const { signal } = options;
    if (signal?.aborted) {
      this.#settle("aborted", abortError(signal));
    } else {
      signal?.addEventListener(
        "abort",
        () => this.#settle("aborted", abortError(signal)),
        { once: true },
      );
    }
  }

  get state() {
    return this.#state;
  }

  get sql() {
    return this.statement.sql;
  }

  /** resolve with these rows; ignored once the query has settled */
  resolve(rows: unknown[][]) {
    this.#settle("resolved", rows);
  }

  /** reject with this error; ignored once the query has settled */
  reject(err: unknown) {
    this.#settle("rejected", err);
  }

  #settle(state: FakeQueryState, outcome: unknown) {
    if (this.#state !== "pending") return;
    this.#state = state;
    if (state === "resolved") this.#resolve(outcome as unknown[][]);
    else this.#reject(outcome);
  }
}

/**
 * Answers a query from the test: rows to resolve with now, a promise of
 * rows, or undefined to leave the query pending for the test to settle.
 */
export type FakeResponder = (
  query: FakeQuery,
) => unknown[][] | Promise<unknown[][]> | undefined;

/**
 * An in-process SqlBackend for tests. Every query is recorded; a responder
 * may answer it, otherwise it stays pending until the test resolves or
 * rejects it, so tests decide the order in which queries finish. An abort
 * rejects a pending query, as the real gateway does.
 */
export class FakeSqlBackend implements SqlBackend {
  readonly queries: FakeQuery[] = [];
  #responder: FakeResponder | undefined;

  constructor(responder?: FakeResponder) {
    this.#responder = responder;
  }

  set responder(responder: FakeResponder | undefined) {
    this.#responder = responder;
  }

  /** queries not yet settled, oldest first */
  get pending(): FakeQuery[] {
    return this.queries.filter((query) => query.state === "pending");
  }

  /** the most recent query */
  get last(): FakeQuery | undefined {
    return this.queries[this.queries.length - 1];
  }

  query<Row extends unknown[] = unknown[]>(
    statement: Statement,
    options: SqlQueryOptions = {},
  ): Promise<Row[]> {
    const query = new FakeQuery(statement, options);
    this.queries.push(query);
    if (query.state === "pending" && this.#responder) {
      let answer: ReturnType<FakeResponder>;
      try {
        answer = this.#responder(query);
      } catch (err) {
        query.reject(err);
        answer = undefined;
      }
      if (answer instanceof Promise) {
        answer.then(
          (rows) => query.resolve(rows),
          (err) => query.reject(err),
        );
      } else if (answer !== undefined) {
        query.resolve(answer);
      }
    }
    return query.promise as Promise<Row[]>;
  }
}

/** Let promise callbacks run: settled queries reach their callers */
export const flushPromises = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));
