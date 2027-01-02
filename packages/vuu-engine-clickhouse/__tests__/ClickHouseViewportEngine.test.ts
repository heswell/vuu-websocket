import type { RowSource } from "@heswell/vuu-table";
import type { RowWriter, ViewportRow } from "@heswell/vuu-viewport";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  ClickHouseDataEngine,
  ClickHouseViewportEngine,
  createTableMapping,
  FakeSqlBackend,
  flushPromises,
  type ClickHouseViewportOptions,
  type EngineTimers,
  type FakeQuery,
} from "../src/index.ts";

const mapping = createTableMapping({
  remoteTable: "orders",
  keyField: "id",
  columns: [
    { name: "id", serverDataType: "string" },
    { name: "ccy", serverDataType: "string" },
    { name: "qty", serverDataType: "long" },
    { name: "price", serverDataType: "double" },
    { name: "vuuUpdatedTimestamp", serverDataType: "long" },
  ],
});

/** The table argument is unused by the engine: its rows are remote */
const table = {} as RowSource;

/** A manual clock: timers run only when the test advances time */
class FakeTimers implements EngineTimers {
  time = 0;
  #next = 1;
  timers = new Map<number, { at: number; callback: () => void }>();
  now = () => this.time;
  setTimeout = (callback: () => void, ms: number) => {
    const id = this.#next++;
    this.timers.set(id, { at: this.time + ms, callback });
    return id;
  };
  clearTimeout = (handle: unknown) => {
    this.timers.delete(handle as number);
  };
  /** move time forward, running each timer that falls due, in order */
  advance(ms: number) {
    const end = this.time + ms;
    for (;;) {
      let first: [number, { at: number; callback: () => void }] | undefined;
      for (const entry of this.timers) {
        if (entry[1].at <= end && (!first || entry[1].at < first[1].at)) {
          first = entry;
        }
      }
      if (!first) break;
      this.timers.delete(first[0]);
      this.time = first[1].at;
      first[1].callback();
    }
    this.time = end;
  }
}

interface Order {
  id: string;
  ccy: string;
  qty: number | string;
  price: number;
  ts: number;
}

const makeOrders = (n: number): Order[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `k${String(i).padStart(4, "0")}`,
    ccy: ["EUR", "GBP", "USD"][i % 3],
    qty: String(i * 10),
    price: i + 0.5,
    ts: 1000 + i,
  }));

const isCount = (query: FakeQuery) => query.sql.startsWith("SELECT count()");
const pagesOf = (backend: FakeSqlBackend) =>
  backend.queries.filter((q) => !isCount(q));
const countsOf = (backend: FakeSqlBackend) => backend.queries.filter(isCount);

/** LIMIT and OFFSET are the last two parameters of a page statement */
const pageBounds = (query: FakeQuery) => {
  const values = Object.values(query.statement.params);
  const [limit, offset] = values.slice(-2) as [number, number];
  return { limit, offset };
};

/** Projected columns, from the select list: qty, price, … and the key */
const projected = (query: FakeQuery) => {
  const select = query.sql.slice("SELECT ".length, query.sql.indexOf(" FROM"));
  return select.split(", ").map((part) => part.replace(/`/g, ""));
};

/** Answers count and page queries from the data, ignoring where and order */
const answer = (data: () => Order[]) => (query: FakeQuery) => {
  const rows = data();
  if (isCount(query)) return [[String(rows.length)]];
  const { limit, offset } = pageBounds(query);
  const columns = projected(query);
  return rows.slice(offset, offset + limit).map((order) =>
    columns.map((column) => {
      switch (column) {
        case "ccy":
          return order.ccy;
        case "qty":
          return order.qty;
        case "price":
          return order.price;
        case "vuuUpdatedTimestamp":
          return String(order.ts);
        case "id":
          return order.id;
        default:
          // toString(id)
          return order.id;
      }
    }),
  );
};

let timers: FakeTimers;
let orders: Order[];
let backend: FakeSqlBackend;
let pendingChanges: number;
const engines: ClickHouseViewportEngine[] = [];

const createEngine = (
  options: Partial<ClickHouseViewportOptions> = {},
): ClickHouseViewportEngine => {
  const engine = new ClickHouseViewportEngine(backend, mapping, table, {
    id: "vp1",
    columns: ["ccy", "qty", "price"],
    range: { from: 0, to: 10 },
    prefetch: 20,
    refreshRateMs: 1000,
    timers,
    onPendingChanges: () => {
      pendingChanges += 1;
    },
    ...options,
  });
  engines.push(engine);
  return engine;
};

/** create an engine and apply its first fetch */
const createLoaded = async (
  options: Partial<ClickHouseViewportOptions> = {},
) => {
  const engine = createEngine(options);
  await flushPromises();
  return { engine, first: engine.flush() };
};

const keysOf = (rows: ViewportRow[]) => rows.map((row) => row.rowKey);

beforeEach(() => {
  timers = new FakeTimers();
  orders = makeOrders(1000);
  backend = new FakeSqlBackend(answer(() => orders));
  pendingChanges = 0;
  spyOn(console, "warn").mockImplementation(() => {});
  spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  for (const engine of engines.splice(0)) engine.destroy();
});

describe("first fetch", () => {
  it("fetches count and a page with prefetch after the range", async () => {
    const engine = createEngine();
    expect(engine.size).toBe(0);
    expect(backend.queries).toHaveLength(0);
    expect(engine.getCurrentRange()).toEqual({
      size: 0,
      sizeChanged: true,
      rows: [],
    });
    await flushPromises();
    expect(countsOf(backend)).toHaveLength(1);
    expect(pagesOf(backend)).toHaveLength(1);
    expect(pageBounds(pagesOf(backend)[0])).toEqual({ offset: 0, limit: 50 });
    expect(pendingChanges).toBe(1);

    const batch = engine.flush();
    expect(batch.size).toBe(1000);
    expect(batch.sizeChanged).toBe(true);
    expect(batch.rows).toHaveLength(10);
    expect(batch.rows[0]).toEqual({
      rowIndex: 0,
      rowKey: "k0000",
      sel: 0,
      ts: 1000,
      data: ["EUR", 0, 0.5],
    });
    expect(batch.rows[9].rowIndex).toBe(9);
    expect(engine.flush().rows).toHaveLength(0);
  });

  it("coalesces changes made in the same tick into one fetch", async () => {
    const engine = createEngine();
    engine.setConfig({ filterSpec: { filter: 'ccy = "EUR"' } });
    engine.setRange({ from: 0, to: 20 });
    await flushPromises();
    expect(pagesOf(backend)).toHaveLength(1);
    expect(pagesOf(backend)[0].sql).toContain("WHERE `ccy` = {p0:String}");
  });

  it("tags queries with the viewport and generation", async () => {
    createEngine();
    await flushPromises();
    expect(backend.queries.map((q) => q.options.tag)).toEqual([
      "vp-vp1-g0-count",
      "vp-vp1-g0-page",
    ]);
  });

  it("selects the timestamp column even when it is not projected", async () => {
    await createLoaded();
    expect(projected(pagesOf(backend)[0])).toEqual([
      "ccy",
      "qty",
      "price",
      "vuuUpdatedTimestamp",
      "toString(id)",
    ]);
  });
});

describe("ranges", () => {
  it("serves a range inside the window without a query", async () => {
    const { engine } = await createLoaded();
    const batch = engine.setRange({ from: 5, to: 15 });
    expect(keysOf(batch.rows)).toEqual([
      "k0010",
      "k0011",
      "k0012",
      "k0013",
      "k0014",
    ]);
    expect(batch.sizeChanged).toBe(false);
    await flushPromises();
    expect(pagesOf(backend)).toHaveLength(1);
  });

  it("fetches near the edge of the window, skipping a fresh count", async () => {
    const { engine } = await createLoaded();
    // window is [0, 50), the range ends within prefetch / 2 of its end
    const batch = engine.setRange({ from: 35, to: 45 });
    expect(keysOf(batch.rows)).toHaveLength(10);
    await flushPromises();
    expect(pagesOf(backend)).toHaveLength(2);
    expect(pageBounds(pagesOf(backend)[1])).toEqual({ offset: 15, limit: 50 });
    expect(countsOf(backend)).toHaveLength(1);
  });

  it("returns what it holds for a range outside the window, then the rest", async () => {
    const { engine } = await createLoaded();
    const batch = engine.setRange({ from: 45, to: 55 });
    expect(keysOf(batch.rows)).toEqual([
      "k0045",
      "k0046",
      "k0047",
      "k0048",
      "k0049",
    ]);
    expect(batch.size).toBe(1000);
    await flushPromises();
    const next = engine.flush();
    expect(next.rows.map((row) => row.rowIndex)).toEqual([50, 51, 52, 53, 54]);
    expect(next.sizeChanged).toBe(false);
  });

  it("counts again when the count is older than the refresh rate", async () => {
    const { engine } = await createLoaded({ refreshRateMs: 0 });
    timers.time = 5000;
    engine.setRange({ from: 500, to: 510 });
    await flushPromises();
    // refreshRateMs 0: every fetch counts
    expect(countsOf(backend)).toHaveLength(2);
  });

  it("makes one trailing fetch for range changes during a fetch", async () => {
    const { engine } = await createLoaded();
    backend.responder = undefined;
    engine.setRange({ from: 100, to: 110 });
    await flushPromises();
    expect(backend.pending).toHaveLength(1);
    engine.setRange({ from: 200, to: 210 });
    engine.setRange({ from: 300, to: 310 });
    engine.setRange({ from: 400, to: 410 });
    await flushPromises();
    expect(backend.pending).toHaveLength(1);

    backend.responder = answer(() => orders);
    const stale = backend.pending[0];
    stale.resolve(answer(() => orders)(stale) as unknown[][]);
    await flushPromises();
    const pages = pagesOf(backend);
    expect(pages).toHaveLength(3);
    expect(pageBounds(pages[2]).offset).toBe(380);
    expect(keysOf(engine.flush().rows)).toEqual(
      orders.slice(400, 410).map((o) => o.id),
    );
  });

  it("does not fetch for a range past the end of the rows", async () => {
    orders = makeOrders(30);
    const { engine } = await createLoaded();
    engine.setRange({ from: 20, to: 40 });
    await flushPromises();
    expect(pagesOf(backend)).toHaveLength(1);
    expect(engine.flush().rows).toHaveLength(0);
  });
});

describe("generations", () => {
  it("keeps the snapshot and size while a new query runs", async () => {
    const { engine } = await createLoaded();
    backend.responder = undefined;
    const batch = engine.setConfig({
      sort: { sortDefs: [{ column: "price", sortType: "D" }] },
    });
    expect(batch).toEqual({ size: 1000, sizeChanged: false, rows: [] });
    expect(engine.generation).toBe(1);
    await flushPromises();
    const [count, page] = backend.pending;
    expect(page.sql).toContain("ORDER BY `price` DESC NULLS LAST");

    // only rows that differ from what the client holds are sent
    const reversed = [...orders].reverse();
    count.resolve([["1000"]]);
    page.resolve(
      answer(() => [...orders.slice(0, 5), ...reversed.slice(5)])(
        page,
      ) as unknown[][],
    );
    await flushPromises();
    const next = engine.flush();
    expect(next.rows.map((row) => row.rowIndex)).toEqual([5, 6, 7, 8, 9]);
  });

  it("aborts a fetch of an older generation and ignores its result", async () => {
    const { engine } = await createLoaded();
    backend.responder = undefined;
    engine.setRange({ from: 100, to: 110 });
    await flushPromises();
    const old = backend.pending;
    engine.setConfig({ filterSpec: { filter: 'ccy = "GBP"' } });
    expect(old.map((q) => q.state)).toEqual(["aborted"]);
    await flushPromises();
    expect(backend.pending).toHaveLength(2);
    expect(backend.pending[0].options.tag).toBe("vp-vp1-g1-count");
  });

  it("sends no rows from the old window after a query change", async () => {
    const { engine } = await createLoaded();
    timers.advance(1000);
    await flushPromises();
    // a refresh has landed, not yet flushed; the filter changes
    backend.responder = undefined;
    engine.setConfig({ filterSpec: { filter: 'ccy = "GBP"' } });
    expect(engine.flush().rows).toEqual([]);
  });

  it("refetches for a change of columns, not for an unchanged config", async () => {
    const { engine } = await createLoaded();
    engine.setConfig({ columns: ["ccy", "qty", "price"] });
    engine.setBaseFilter({ filter: "" });
    await flushPromises();
    expect(engine.generation).toBe(0);
    engine.setConfig({ columns: ["price", "ccy"] });
    await flushPromises();
    expect(engine.generation).toBe(1);
    const batch = engine.flush();
    expect(batch.rows).toHaveLength(10);
    expect(batch.rows[0].data).toEqual([0.5, "EUR"]);
  });

  it("ANDs permission, link, base and client filters", async () => {
    const { engine } = await createLoaded();
    engine.setPermissionFilterSpec({
      op: "in",
      column: "ccy",
      values: ["EUR", "GBP"],
    });
    engine.setLinkFilter({ column: "id", values: new Set(["k0001", "k0002"]) });
    engine.setBaseFilter({ filter: "qty > 10" });
    engine.setConfig({ filterSpec: { filter: 'ccy = "EUR"' } });
    await flushPromises();
    const page = pagesOf(backend).at(-1)!;
    expect(page.sql).toContain(
      "WHERE (has({p0:Array(String)}, `ccy`)) AND (has({p1:Array(String)}, `id`)) AND (`qty` > {p2:Int64}) AND (`ccy` = {p3:String})",
    );
  });
});

describe("refresh", () => {
  it("refetches on the shared tick and sends only changed rows", async () => {
    timers.time = 250;
    const { engine } = await createLoaded();
    orders[3] = { ...orders[3], price: 99 };
    timers.advance(749);
    await flushPromises();
    expect(pagesOf(backend)).toHaveLength(1);
    timers.advance(1);
    await flushPromises();
    expect(countsOf(backend)).toHaveLength(2);
    const batch = engine.flush();
    expect(batch.rows).toHaveLength(1);
    expect(batch.rows[0]).toMatchObject({ rowIndex: 3, data: ["EUR", 30, 99] });
    expect(batch.sizeChanged).toBe(false);
  });

  it("sends a size change from a refresh", async () => {
    const { engine } = await createLoaded();
    orders = orders.slice(0, 5);
    timers.advance(1000);
    await flushPromises();
    const batch = engine.flush();
    expect(batch).toMatchObject({ size: 5, sizeChanged: true, rows: [] });
    orders = makeOrders(1000);
    timers.advance(1000);
    await flushPromises();
    expect(engine.flush().rows.map((r) => r.rowIndex)).toEqual([5, 6, 7, 8, 9]);
  });

  it("skips a refresh while a fetch is running", async () => {
    await createLoaded();
    backend.responder = undefined;
    timers.advance(1000);
    await flushPromises();
    timers.advance(1000);
    await flushPromises();
    expect(backend.pending).toHaveLength(2);
  });

  it("stops refreshing while disabled and refreshes on enable", async () => {
    const { engine } = await createLoaded();
    engine.setEnabled(false);
    timers.advance(5000);
    await flushPromises();
    expect(pagesOf(backend)).toHaveLength(1);
    engine.setEnabled(true);
    await flushPromises();
    expect(pagesOf(backend)).toHaveLength(2);
    expect(countsOf(backend)).toHaveLength(2);
  });

  it("destroy clears the timer and aborts the fetch", async () => {
    const { engine } = await createLoaded();
    backend.responder = undefined;
    engine.setRange({ from: 500, to: 510 });
    await flushPromises();
    const running = backend.pending;
    engine.destroy();
    expect(running.map((q) => q.state)).toEqual(["aborted"]);
    expect(timers.timers.size).toBe(0);
    timers.advance(10_000);
    await flushPromises();
    expect(backend.pending).toHaveLength(0);
  });
});

describe("errors", () => {
  it("keeps the window and retries with backoff", async () => {
    const failures: number[] = [];
    const { engine } = await createLoaded({
      onFetchError: (_err, n) => failures.push(n),
    });
    backend.responder = () => {
      throw new Error("boom");
    };
    timers.advance(1000);
    await flushPromises();
    expect(failures).toEqual([1]);
    expect(engine.getCurrentRange().rows).toHaveLength(10);

    // the refresh is skipped while a retry is due; the retry comes after 1s
    const before = backend.queries.length;
    timers.advance(999);
    await flushPromises();
    expect(backend.queries.length).toBe(before);
    timers.advance(1);
    await flushPromises();
    expect(failures).toEqual([1, 2]);
    timers.advance(1999);
    await flushPromises();
    expect(failures).toEqual([1, 2]);

    backend.responder = answer(() => orders);
    timers.advance(1);
    await flushPromises();
    expect(failures).toEqual([1, 2]);
    expect(engine.flush().size).toBe(1000);
  });

  it("aborts the other statement when one fails", async () => {
    await createLoaded();
    backend.responder = (query) => {
      if (isCount(query)) throw new Error("count failed");
      return undefined;
    };
    timers.advance(1000);
    await flushPromises();
    expect(pagesOf(backend).at(-1)!.state).toBe("aborted");
  });
});

describe("values", () => {
  it("decodes 64-bit integers and unknown columns", async () => {
    orders[0] = { ...orders[0], qty: "9007199254740993" };
    orders[1] = { ...orders[1], qty: "-42" };
    const { first } = await createLoaded({ columns: ["qty", "nope", "ccy"] });
    expect(first.rows[0].data as unknown[]).toEqual([
      "9007199254740993",
      null,
      "EUR",
    ]);
    expect(first.rows[1].data as unknown[]).toEqual([-42, null, "GBP"]);
  });

  it("writes rows with a custom row writer", async () => {
    const arrayWriter: RowWriter<unknown[]> = {
      dataOffset: 2,
      treeColumnsInData: false,
      create: ({ rowIndex, rowKey }, valueCount) => [
        rowIndex,
        rowKey,
        ...new Array<unknown>(valueCount),
      ],
      values: (row) => row,
    };
    const { first } = await createLoaded({
      rowWriter:
        arrayWriter as unknown as ClickHouseViewportOptions["rowWriter"],
    });
    expect(first.rows[2]).toEqual([2, "k0002", "USD", 20, 2.5] as never);
  });

  it("answers unique values from the window", async () => {
    const { engine } = await createLoaded();
    expect(engine.getUniqueValues("ccy")).toEqual(["EUR", "GBP", "USD"]);
    expect(engine.getUniqueValues("ccy", "g")).toEqual(["GBP"]);
    expect(engine.getUniqueValues("nope")).toEqual([]);
    expect(engine.rowIndexAt(0)).toBe(-1);
  });
});

describe("selection", () => {
  it("captures the values of selected rows", async () => {
    const { engine } = await createLoaded();
    let changes = 0;
    engine.onSelectionChange = () => (changes += 1);
    const batch = engine.selectRow("k0001", false);
    expect(batch.rows).toHaveLength(1);
    expect(batch.rows[0]).toMatchObject({ rowKey: "k0001", sel: 1 });
    engine.selectRow("k0004", true);
    expect(changes).toBe(2);
    expect(engine.getSelectedRowKeys()).toEqual(["k0001", "k0004"]);
    expect(engine.selectedRowCount).toBe(2);
    expect(engine.getSelectedValues("ccy")).toEqual(new Set(["GBP"]));
    expect(engine.getSelectedValues("qty")).toEqual(new Set([10, 40]));

    // a refresh updates captured values
    orders[1] = { ...orders[1], qty: "11" };
    timers.advance(1000);
    await flushPromises();
    engine.flush();
    expect(engine.getSelectedValues("qty")).toEqual(new Set([11, 40]));

    // scrolled out of the window, the row stays selected with its last values
    engine.setRange({ from: 500, to: 510 });
    await flushPromises();
    engine.flush();
    expect(engine.getSelectedValues("qty")).toEqual(new Set([11, 40]));

    const cleared = engine.deselectAll();
    expect(cleared.rows).toHaveLength(0);
    expect(engine.selectedRowCount).toBe(0);
  });

  it("selects a range of rows in the window", async () => {
    const { engine } = await createLoaded();
    const batch = engine.selectRowRange("k0006", "k0003", false);
    expect(keysOf(batch.rows)).toEqual(["k0003", "k0004", "k0005", "k0006"]);
    const deselect = engine.deselectRow("k0004", true);
    expect(deselect.rows).toMatchObject([{ rowKey: "k0004", sel: 0 }]);
  });

  it("does not support select all", async () => {
    const { engine } = await createLoaded();
    expect(engine.selectAll().rows).toHaveLength(0);
    expect(engine.isSelectAll).toBe(false);
  });
});

describe("permissions", () => {
  it("fails closed for a permission predicate", async () => {
    const engine = createEngine({ permissionFilter: () => true });
    await flushPromises();
    expect(backend.queries).toHaveLength(0);
    expect(engine.flush()).toMatchObject({ size: 0, rows: [] });
    expect(console.error).toHaveBeenCalled();

    engine.setPermissionFilter(undefined);
    await flushPromises();
    expect(engine.flush().size).toBe(1000);
  });

  it("applies a permission filter given at creation", async () => {
    await createLoaded({
      permission: { op: "=", column: "ccy", value: "EUR" },
    });
    expect(pagesOf(backend)[0].sql).toContain("WHERE `ccy` = {p0:String}");
  });
});

describe("ClickHouseDataEngine", () => {
  it("creates viewports with the table's settings", async () => {
    const dataEngine = new ClickHouseDataEngine(backend, mapping, {
      prefetch: 5,
      refreshRateMs: 0,
      timers,
    });
    expect(dataEngine.name).toBe("clickhouse");
    const engine = dataEngine.createViewport(table, {
      id: "vp2",
      columns: ["ccy"],
      range: { from: 0, to: 10 },
    });
    engines.push(engine as ClickHouseViewportEngine);
    await flushPromises();
    expect(pageBounds(pagesOf(backend)[0])).toEqual({ offset: 0, limit: 20 });
    expect(timers.timers.size).toBe(0);
  });
});
