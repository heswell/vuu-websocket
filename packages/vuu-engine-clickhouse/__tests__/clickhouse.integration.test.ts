/**
 * Runs the generated SQL against a real ClickHouse server and compares the
 * result with the in-memory engine on the same data: the size of the
 * viewport and the keys of a page, for each filter and sort.
 *
 * Skipped unless CLICKHOUSE_URL is set, e.g.
 *
 *   docker run -d -p 18123:8123 -e CLICKHOUSE_USER=vuu \
 *     -e CLICKHOUSE_PASSWORD=vuu-test clickhouse/clickhouse-server
 *   CLICKHOUSE_URL=http://localhost:18123 CLICKHOUSE_USER=vuu \
 *     CLICKHOUSE_PASSWORD=vuu-test bun test clickhouse.integration
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createClient, type ClickHouseClient } from "@clickhouse/client";
import { Table, type TableSchema, type VuuDataRow } from "@heswell/vuu-table";
import {
  InMemoryViewport,
  toProtocolValue,
  type ViewportRow,
} from "@heswell/vuu-viewport";
import type { VuuSort } from "@vuu-ui/vuu-protocol-types";
import { ClickHouseGateway } from "../src/gateway.ts";
import {
  ClickHouseViewportEngine,
  countStatement,
  createTableMapping,
  decoderFor,
  pageStatement,
  type Statement,
} from "../src/index.ts";

const url = process.env.CLICKHOUSE_URL;
const DATABASE = "vuu_engine_test";
const ROW_COUNT = 2000;

const schema: TableSchema = {
  table: { module: "TEST", table: "orders" },
  key: "orderId",
  columns: [
    { name: "orderId", serverDataType: "string" },
    { name: "ccy", serverDataType: "string" },
    { name: "side", serverDataType: "string" },
    { name: "qty", serverDataType: "int" },
    { name: "filled", serverDataType: "long" },
    { name: "price", serverDataType: "double" },
    { name: "notional", serverDataType: "double" },
    { name: "active", serverDataType: "boolean" },
    { name: "created", serverDataType: "epochtimestamp" },
    { name: "createdMs", serverDataType: "epochtimestamp" },
    { name: "fee", serverDataType: "scaleddecimal2" },
    { name: "trader", serverDataType: "string" },
  ],
};

const mapping = createTableMapping({
  remoteTable: `${DATABASE}.orders`,
  keyField: "orderId",
  columns: schema.columns,
  columnMapping: {
    orderId: "order_id",
    ccy: { remote: "currency", remoteType: "LowCardinality(String)" },
    side: { remoteType: "Enum8('B' = 1, 'S' = 2)" },
    notional: { remoteType: "Decimal(18, 4)" },
    createdMs: { remote: "created_ms", remoteType: "Int64" },
    trader: { remoteType: "Nullable(String)" },
  },
});

const CREATE_TABLE = `
CREATE TABLE ${DATABASE}.orders (
  order_id String,
  currency LowCardinality(String),
  side Enum8('B' = 1, 'S' = 2),
  qty Int32,
  filled Int64,
  price Float64,
  notional Decimal(18, 4),
  active Bool,
  created DateTime64(3, 'UTC'),
  created_ms Int64,
  fee Decimal64(2),
  trader Nullable(String)
) ENGINE = MergeTree ORDER BY order_id`;

/** mulberry32: a small seeded generator, so failures are reproducible */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const BASE_TIME = Date.UTC(2026, 0, 1);
const BIG = 9007199254740993n; // 2^53 + 1

interface Generated {
  vuu: VuuDataRow[];
  remote: Record<string, unknown>[];
}

const generate = (): Generated => {
  const next = random(42);
  const pick = <T>(values: readonly T[]) =>
    values[Math.floor(next() * values.length)];
  const vuu: VuuDataRow[] = [];
  const remote: Record<string, unknown>[] = [];
  for (let i = 0; i < ROW_COUNT; i++) {
    const orderId = `o${String(i).padStart(5, "0")}`;
    const ccy = pick(["EUR", "eur", "GBP", "Gbp", "USD", "JPY"]);
    const side = pick(["B", "S"]);
    const qty = Math.floor(next() * 1000);
    const filled = next() < 0.1 ? BIG + BigInt(i) : BigInt(qty * 3);
    // few distinct prices, so the key tie-break matters
    const price = Math.round(next() * 20) * 5 + 0.5;
    const notional = Math.round(next() * 1_000_000) / 100;
    const active = next() < 0.5;
    const created = BASE_TIME + Math.floor(next() * 86_400_000);
    const feeScaled = Math.floor(next() * 10_000);
    const trader = next() < 0.2 ? null : pick(["alice", "Bob", "carol"]);
    vuu.push([
      orderId,
      ccy,
      side,
      qty,
      filled > BigInt(Number.MAX_SAFE_INTEGER) ? filled : Number(filled),
      price,
      notional,
      active,
      created,
      created,
      feeScaled,
      trader,
    ] as VuuDataRow);
    remote.push({
      order_id: orderId,
      currency: ccy,
      side,
      qty,
      filled: filled.toString(),
      price,
      notional: notional.toFixed(2),
      active,
      created: new Date(created).toISOString().replace("T", " ").slice(0, 23),
      created_ms: created,
      fee: (feeScaled / 100).toFixed(2),
      trader,
    });
  }
  return { vuu, remote };
};

const MID = BASE_TIME + 43_200_000;

const FILTERS = [
  "",
  'ccy = "EUR"',
  'ccy != "EUR"',
  'ccy starts "e"',
  'ccy ends "P"',
  'ccy contains "u"',
  'ccy in ["EUR","eur","XXX"]',
  "qty > 500",
  "qty >= 500 and qty < 700",
  "qty = 0 or qty = 999",
  "qty in [1,2,3,500]",
  "price > 50.5",
  "price in [0.5, 50.5]",
  "notional >= 5000",
  "notional < 100.25",
  "active = true",
  "active = false",
  'side = "B"',
  'side != "S"',
  'side in ["B"]',
  `created > ${MID}`,
  `created <= ${MID}`,
  `createdMs > ${MID}`,
  `createdMs in [${BASE_TIME}]`,
  "fee > 5000",
  "fee <= 100",
  'trader = "alice"',
  'trader != "alice"',
  'trader starts "B"',
  'trader contains "o"',
  'trader in ["alice","Bob"]',
  `filled > ${BIG}`,
  `filled = ${BIG + 7n}`,
  "filled < 100",
  'qty = "abc"',
  'qty != "abc"',
  "ccy = 5",
  'ccy = "EUR" and qty > 300 and active = true',
];

const SORTS: VuuSort[] = [
  { sortDefs: [] },
  { sortDefs: [{ column: "price", sortType: "D" }] },
  { sortDefs: [{ column: "ccy", sortType: "A" }] },
  { sortDefs: [{ column: "trader", sortType: "A" }] },
  { sortDefs: [{ column: "trader", sortType: "D" }] },
  {
    sortDefs: [
      { column: "side", sortType: "A" },
      { column: "qty", sortType: "D" },
    ],
  },
  { sortDefs: [{ column: "created", sortType: "D" }] },
  { sortDefs: [{ column: "fee", sortType: "A" }] },
  { sortDefs: [{ column: "filled", sortType: "D" }] },
];

const RANGES = [
  { from: 0, to: 50 },
  { from: 100, to: 130 },
];

describe.skipIf(!url)("generated SQL against ClickHouse", () => {
  let client: ClickHouseClient;
  let table: Table;

  const run = async (statement: Statement) => {
    const result = await client.query({
      query: statement.sql,
      query_params: statement.params,
      format: "JSONCompactEachRow",
      // the default is 0 (checked on ClickHouse 26.12): Int64 values beyond 2^53
      // would lose precision in JSON.parse
      clickhouse_settings: { output_format_json_quote_64bit_integers: 1 },
    });
    return result.json<unknown[]>();
  };

  beforeAll(async () => {
    client = createClient({
      url,
      username: process.env.CLICKHOUSE_USER ?? "default",
      password: process.env.CLICKHOUSE_PASSWORD ?? "",
    });
    await client.command({ query: `DROP DATABASE IF EXISTS ${DATABASE}` });
    await client.command({ query: `CREATE DATABASE ${DATABASE}` });
    await client.command({ query: CREATE_TABLE });
    const { vuu, remote } = generate();
    await client.insert({
      table: `${DATABASE}.orders`,
      values: remote,
      format: "JSONEachRow",
    });
    table = new Table(schema);
    // keys are inserted in key order, so the in-memory tie-break (insertion
    // order) is the same as ClickHouse's (key ascending)
    for (const row of vuu) table.insert(row);
  });

  afterAll(async () => {
    await client?.command({ query: `DROP DATABASE IF EXISTS ${DATABASE}` });
    await client?.close();
  });

  it("loaded every row", async () => {
    const [[count]] = await run(countStatement({}, mapping));
    expect(Number(count)).toBe(ROW_COUNT);
  });

  for (const filter of FILTERS) {
    it(`matches the in-memory engine: ${filter || "(no filter)"}`, async () => {
      for (const sort of SORTS) {
        for (const range of RANGES) {
          const viewport = new InMemoryViewport(table, {
            id: "vp",
            columns: ["orderId"],
            filterSpec: { filter },
            sort,
            range,
          });
          const expected = viewport.getCurrentRange();
          const [[count]] = await run(
            countStatement({ filterSpec: filter }, mapping),
          );
          const rows = await run(
            pageStatement(
              {
                columns: ["orderId"],
                filterSpec: filter,
                sort,
                offset: range.from,
                limit: range.to - range.from,
              },
              mapping,
            ),
          );
          const context = `${filter} | ${JSON.stringify(sort.sortDefs)} | ${range.from}`;
          expect({ context, size: Number(count) }).toEqual({
            context,
            size: expected.size,
          });
          expect({
            context,
            keys: rows.map((row) => row[row.length - 1]),
          }).toEqual({ context, keys: expected.rows.map((row) => row.rowKey) });
          viewport.destroy();
        }
      }
    });
  }

  it("decodes values to the form the in-memory engine sends", async () => {
    const columns = schema.columns.map(({ name }) => name);
    const rows = await run(
      pageStatement({ columns, offset: 0, limit: ROW_COUNT }, mapping),
    );
    const expected = generate().vuu;
    expect(rows.length).toBe(ROW_COUNT);
    rows.forEach((row, i) => {
      const vuuRow = expected[i];
      const actual = row
        .slice(0, columns.length)
        .map((value, c) => decoderFor(mapping.columns.get(columns[c])!)(value));
      expect(actual).toEqual(vuuRow.map(toProtocolValue));
      expect(row[columns.length]).toBe(vuuRow[0]);
    });
  });

  describe("ClickHouseViewportEngine", () => {
    let gateway: ClickHouseGateway;
    const columns = schema.columns.map(({ name }) => name);

    beforeAll(() => {
      gateway = new ClickHouseGateway({
        client: {
          url,
          username: process.env.CLICKHOUSE_USER ?? "default",
          password: process.env.CLICKHOUSE_PASSWORD ?? "",
        },
      });
    });

    afterAll(() => gateway?.close());

    /** resolves when the engine next has rows to flush */
    const createEngine = (filter: string, sort: VuuSort) => {
      let signal: () => void = () => {};
      const engine = new ClickHouseViewportEngine(gateway, mapping, table, {
        id: "vp",
        columns,
        filterSpec: { filter },
        sort,
        range: { from: 0, to: 40 },
        prefetch: 30,
        refreshRateMs: 0,
        onPendingChanges: () => signal(),
      });
      const next = () =>
        new Promise<void>((resolve) => {
          signal = resolve;
        });
      return { engine, next };
    };

    const rowsOf = (batch: { rows: ViewportRow[] }) => batch.rows;

    for (const filter of FILTERS.slice(0, 12)) {
      it(`sends the rows the in-memory engine sends: ${filter || "(no filter)"}`, async () => {
        for (const sort of SORTS.slice(0, 5)) {
          const viewport = new InMemoryViewport(table, {
            id: "vp",
            columns,
            filterSpec: { filter },
            sort,
            range: { from: 0, to: 40 },
          });
          const { engine, next } = createEngine(filter, sort);
          const context = `${filter} | ${JSON.stringify(sort.sortDefs)}`;
          await next();
          const first = engine.flush();
          const expected = viewport.getCurrentRange();
          expect({ context, size: first.size }).toEqual({
            context,
            size: expected.size,
          });
          expect({ context, rows: rowsOf(first) }).toEqual({
            context,
            rows: rowsOf(expected),
          });

          // scroll beyond the window: the rows arrive after a fetch
          const range = { from: 200, to: 230 };
          const expectedScroll = viewport.setRange(range);
          const pending = next();
          engine.setRange(range);
          if (expected.size > range.from) {
            await pending;
            expect({ context, rows: rowsOf(engine.flush()) }).toEqual({
              context,
              rows: rowsOf(expectedScroll),
            });
          }
          engine.destroy();
          viewport.destroy();
        }
      });
    }
  });
});
