/**
 * ClickHouseGateway against a real ClickHouse server: results, enforced
 * settings, errors, concurrency and cancellation on the server.
 *
 * Skipped unless CLICKHOUSE_URL is set; see clickhouse.integration.test.ts
 * for how to start a server.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createClient, type ClickHouseClient } from "@clickhouse/client";
import { ClickHouseGateway } from "../src/gateway.ts";
import { isAbortError, SqlQueryError } from "../src/index.ts";

const url = process.env.CLICKHOUSE_URL;
const credentials = {
  username: process.env.CLICKHOUSE_USER ?? "default",
  password: process.env.CLICKHOUSE_PASSWORD ?? "",
};

/** a query that runs for minutes unless cancelled */
const SLOW_QUERY = {
  sql: "SELECT count() FROM numbers_mt(1000000000000) WHERE sipHash64(number) = {p0:UInt64}",
  params: { p0: 1 },
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!url)("ClickHouseGateway against ClickHouse", () => {
  let gateway: ClickHouseGateway;
  // a separate client, to look at system.processes
  let admin: ClickHouseClient;

  const running = async (queryId: string) => {
    const result = await admin.query({
      query:
        "SELECT count() FROM system.processes WHERE query_id = {id:String}",
      query_params: { id: queryId },
      format: "JSONCompactEachRow",
    });
    const [[count]] = await result.json<[string]>();
    return Number(count);
  };

  beforeAll(() => {
    gateway = new ClickHouseGateway({
      client: { url, ...credentials },
      maxConcurrentQueries: 2,
    });
    admin = createClient({ url, ...credentials });
  });

  afterAll(async () => {
    await gateway?.close();
    await admin?.close();
  });

  it("returns positional rows, with 64-bit integers quoted", async () => {
    const rows = await gateway.query({
      sql: "SELECT {p0:String}, toInt64({p1:Int64}), toInt32(7), 1.5, true",
      params: { p0: "EUR", p1: "9007199254740993" },
    });
    expect(rows).toEqual([["EUR", "9007199254740993", 7, 1.5, true]]);
  });

  it("passes array parameters", async () => {
    const rows = await gateway.query({
      sql: "SELECT has({p0:Array(String)}, 'b'), has({p1:Array(Int64)}, 4)",
      params: { p0: ["a", "b"], p1: [1, 2, 3] },
    });
    // has() returns UInt8
    expect(rows).toEqual([[1, 0]]);
  });

  it("refuses to write", async () => {
    const err = await gateway
      .query({
        sql: "CREATE TABLE vuu_gateway_test (x Int8) ENGINE = Memory",
        params: {},
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SqlQueryError);
    expect(err.type).toBe("READONLY");
  });

  it("reports ClickHouse errors with their code and the query id", async () => {
    const err = await gateway
      .query({ sql: "SELEC 1", params: {} }, { tag: "bad" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SqlQueryError);
    expect(err.code).toBe("62");
    expect(err.type).toBe("SYNTAX_ERROR");
    expect(err.queryId).toMatch(/-bad-\d+$/);
  });

  it("applies per-query settings such as max_execution_time", async () => {
    const err = await gateway
      .query(SLOW_QUERY, { settings: { max_execution_time: 1 } })
      .catch((e) => e);
    expect(err).toBeInstanceOf(SqlQueryError);
    expect(err.type).toBe("TIMEOUT_EXCEEDED");
  });

  it("cancels the query on the server when its signal aborts", async () => {
    const controller = new AbortController();
    const tag = `cancel${Date.now()}`;
    const result = gateway.query(SLOW_QUERY, {
      signal: controller.signal,
      tag,
    });
    // the query id ends -<tag>-<n>; find it in system.processes
    let queryId: string | undefined;
    for (let i = 0; i < 20 && queryId === undefined; i++) {
      await sleep(100);
      const rows = await (
        await admin.query({
          query:
            "SELECT query_id FROM system.processes WHERE query_id LIKE {pattern:String}",
          query_params: { pattern: `%-${tag}-%` },
          format: "JSONCompactEachRow",
        })
      ).json<[string]>();
      queryId = rows[0]?.[0];
    }
    expect(queryId).toBeDefined();
    controller.abort();
    expect(isAbortError(await result.catch((e) => e))).toBe(true);
    let stillRunning = 1;
    for (let i = 0; i < 30 && stillRunning > 0; i++) {
      await sleep(100);
      stillRunning = await running(queryId!);
    }
    expect(stillRunning).toBe(0);
  });

  it("runs at most maxConcurrentQueries at once", async () => {
    const sleepQuery = { sql: "SELECT sleep(0.5)", params: {} };
    const started = performance.now();
    await Promise.all([1, 2, 3, 4].map(() => gateway.query(sleepQuery)));
    const elapsed = performance.now() - started;
    // two at a time: two rounds of 0.5s
    expect(elapsed).toBeGreaterThanOrEqual(950);
  });
});
