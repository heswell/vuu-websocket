import { describe, expect, it } from "bun:test";
import { ClickHouseError } from "@clickhouse/client";
import {
  ClickHouseGateway,
  ENFORCED_SETTINGS,
  type QueryClient,
} from "../src/gateway.ts";
import {
  flushPromises,
  isAbortError,
  SqlBackendClosedError,
  SqlQueryError,
  type Statement,
} from "../src/index.ts";

type ClientCall = Parameters<QueryClient["query"]>[0] & {
  resolve: (rows: unknown[][]) => void;
  reject: (err: unknown) => void;
};

/** A QueryClient whose queries the test settles, aborting as the real one does */
class TestClient implements QueryClient {
  readonly calls: ClientCall[] = [];
  closed = false;

  query(params: Parameters<QueryClient["query"]>[0]) {
    return new Promise<{ json(): Promise<unknown> }>((resolve, reject) => {
      const call: ClientCall = {
        ...params,
        resolve: (rows) => resolve({ json: () => Promise.resolve(rows) }),
        reject,
      };
      params.abort_signal?.addEventListener("abort", () =>
        reject(new Error("The user aborted a request.")),
      );
      this.calls.push(call);
    });
  }

  async close() {
    this.closed = true;
  }
}

const statement = (n: number): Statement => ({
  sql: `SELECT ${n}`,
  params: { p0: n },
});

const setup = (maxConcurrentQueries = 8) => {
  const client = new TestClient();
  const gateway = new ClickHouseGateway({
    client,
    maxConcurrentQueries,
    settings: { max_execution_time: 5 },
  });
  return { client, gateway };
};

describe("ClickHouseGateway", () => {
  it("sends the statement as JSONCompactEachRow with its params", async () => {
    const { client, gateway } = setup();
    const result = gateway.query(statement(1), {
      tag: "vp-7-g2",
      settings: { max_result_rows: 10 },
    });
    const [call] = client.calls;
    expect(call.query).toBe("SELECT 1");
    expect(call.format).toBe("JSONCompactEachRow");
    expect(call.query_params).toEqual({ p0: 1 });
    expect(call.query_id).toMatch(/^vuu-[a-z0-9]+-vp-7-g2-1$/);
    expect(call.clickhouse_settings).toEqual({
      max_execution_time: 5,
      max_result_rows: 10,
      ...ENFORCED_SETTINGS,
    });
    call.resolve([[1, "k1"]]);
    expect(await result).toEqual([[1, "k1"]]);
  });

  it("gives every query a new id", async () => {
    const { client, gateway } = setup();
    gateway.query(statement(1));
    gateway.query(statement(2));
    const [a, b] = client.calls.map((call) => call.query_id);
    expect(a).toMatch(/-q-1$/);
    expect(b).toMatch(/-q-2$/);
    const other = new ClickHouseGateway({ client });
    other.query(statement(3));
    expect(client.calls[2].query_id?.split("-")[1]).not.toBe(a?.split("-")[1]);
  });

  it("never lets a caller turn off the enforced settings", () => {
    const { client, gateway } = setup();
    gateway.query(statement(1), {
      settings: {
        readonly: 0,
        output_format_json_quote_64bit_integers: 0,
        cancel_http_readonly_queries_on_client_close: 0,
      },
    });
    expect(client.calls[0].clickhouse_settings).toMatchObject(
      ENFORCED_SETTINGS,
    );
  });

  it("runs at most maxConcurrentQueries at once, first come first served", async () => {
    const { client, gateway } = setup(2);
    const results = [1, 2, 3, 4].map((n) => gateway.query(statement(n)));
    expect(client.calls.map((c) => c.query)).toEqual(["SELECT 1", "SELECT 2"]);
    expect(gateway.stats).toEqual({ running: 2, waiting: 2 });

    client.calls[1].resolve([[2]]);
    await results[1];
    await flushPromises();
    expect(client.calls.map((c) => c.query)).toEqual([
      "SELECT 1",
      "SELECT 2",
      "SELECT 3",
    ]);
    expect(gateway.stats).toEqual({ running: 2, waiting: 1 });

    client.calls[0].reject(new Error("boom"));
    await results[0].catch(() => undefined);
    await flushPromises();
    expect(client.calls[3].query).toBe("SELECT 4");
    client.calls[2].resolve([]);
    client.calls[3].resolve([]);
    await Promise.all([results[2], results[3]]);
    expect(gateway.stats).toEqual({ running: 0, waiting: 0 });
  });

  it("drops a waiting query whose signal aborts, without sending it", async () => {
    const { client, gateway } = setup(1);
    const first = gateway.query(statement(1));
    const controller = new AbortController();
    const second = gateway.query(statement(2), { signal: controller.signal });
    const third = gateway.query(statement(3));
    controller.abort();
    const err = await second.catch((e) => e);
    expect(isAbortError(err)).toBe(true);
    expect(gateway.stats).toEqual({ running: 1, waiting: 1 });

    client.calls[0].resolve([]);
    await first;
    await flushPromises();
    expect(client.calls.map((c) => c.query)).toEqual(["SELECT 1", "SELECT 3"]);
    client.calls[1].resolve([]);
    await third;
  });

  it("aborts a running query and frees its slot", async () => {
    const { client, gateway } = setup(1);
    const controller = new AbortController();
    const first = gateway.query(statement(1), { signal: controller.signal });
    const second = gateway.query(statement(2));
    expect(client.calls[0].abort_signal).toBe(controller.signal);
    controller.abort();
    expect(isAbortError(await first.catch((e) => e))).toBe(true);
    await flushPromises();
    expect(client.calls[1].query).toBe("SELECT 2");
    client.calls[1].resolve([]);
    await second;
  });

  it("rejects at once when the signal has already aborted", async () => {
    const { client, gateway } = setup();
    const controller = new AbortController();
    controller.abort();
    const err = await gateway
      .query(statement(1), { signal: controller.signal })
      .catch((e) => e);
    expect(isAbortError(err)).toBe(true);
    expect(client.calls).toHaveLength(0);
  });

  it("wraps a ClickHouse error with its code, type and query id", async () => {
    const { client, gateway } = setup();
    const result = gateway.query(statement(1), { tag: "vp-1" });
    client.calls[0].reject(
      new ClickHouseError({
        message: "Syntax error",
        code: "62",
        type: "SYNTAX_ERROR",
      }),
    );
    const err = await result.catch((e) => e);
    expect(err).toBeInstanceOf(SqlQueryError);
    expect(err).toMatchObject({
      message: "Syntax error",
      code: "62",
      type: "SYNTAX_ERROR",
      queryId: client.calls[0].query_id,
    });
  });

  it("wraps a connection error, with no code", async () => {
    const { client, gateway } = setup();
    const result = gateway.query(statement(1));
    client.calls[0].reject(new Error("connect ECONNREFUSED"));
    const err = await result.catch((e) => e);
    expect(err).toBeInstanceOf(SqlQueryError);
    expect(err.code).toBeUndefined();
    expect(err.message).toBe("connect ECONNREFUSED");
  });

  it("close rejects waiting queries and new ones, lets running ones finish", async () => {
    const { client, gateway } = setup(1);
    const running = gateway.query(statement(1));
    const waiting = gateway.query(statement(2));
    await gateway.close();
    expect(await waiting.catch((e) => e)).toBeInstanceOf(SqlBackendClosedError);
    expect(await gateway.query(statement(3)).catch((e) => e)).toBeInstanceOf(
      SqlBackendClosedError,
    );
    client.calls[0].resolve([[1]]);
    expect(await running).toEqual([[1]]);
    // the client was passed in, so it is not the gateway's to close
    expect(client.closed).toBe(false);
  });

  it("rejects an invalid concurrency limit", () => {
    expect(
      () =>
        new ClickHouseGateway({
          client: new TestClient(),
          maxConcurrentQueries: 0,
        }),
    ).toThrow(/maxConcurrentQueries/);
  });
});
