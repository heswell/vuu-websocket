import { describe, expect, test } from "bun:test";
import { Table, type TableSchema } from "@heswell/vuu-table";
import type { VuuRowDataItemType } from "@vuu-ui/vuu-protocol-types";
import {
  AggregationType,
  InMemoryViewport,
  pivotColumnName,
  type PivotColumn,
  type ViewportBatch,
  type ViewportOptions,
} from "../src/index.ts";
import { FEATURE_PIVOT } from "../src/features.ts";

const { Sum, Average, High } = AggregationType;

const schema: TableSchema = {
  table: { module: "TEST", table: "trades" },
  key: "id",
  columns: [
    { name: "id", serverDataType: "string" },
    { name: "trader", serverDataType: "string" },
    { name: "desk", serverDataType: "string" },
    { name: "ccy", serverDataType: "string" },
    { name: "exchange", serverDataType: "string" },
    { name: "qty", serverDataType: "int" },
    { name: "price", serverDataType: "double" },
  ],
};

const createTable = () => {
  const table = new Table(schema);
  table.insert(["t1", "alice", "deskA", "USD", "NY", 100, 10]);
  table.insert(["t2", "alice", "deskA", "EUR", "LN", 50, 20]);
  table.insert(["t3", "bob", "deskA", "USD", "LN", 30, 5]);
  table.insert(["t4", "bob", "deskB", "GBP", "LN", 20, 7]);
  table.insert(["t5", "carol", "deskB", "USD", "NY", 10, 1]);
  return table;
};

const TREE_COLUMNS = 6;

/** Accumulates batches, as a client would */
class ClientModel {
  rows = new Map<number, { key: string; data: VuuRowDataItemType[] }>();
  size = 0;
  pivotColumns: readonly PivotColumn[] = [];
  apply({ size, rows, pivotColumns }: ViewportBatch) {
    if (pivotColumns) {
      // the row layout has changed: the batch holds every row in range
      this.pivotColumns = pivotColumns;
      this.rows.clear();
    }
    this.size = size;
    for (const row of rows) {
      this.rows.set(row.rowIndex, { key: row.rowKey, data: row.data });
    }
    for (const idx of this.rows.keys()) if (idx >= size) this.rows.delete(idx);
    return this;
  }
  get keys() {
    const keys: string[] = [];
    for (let i = 0; i < this.size; i++) keys.push(this.rows.get(i)!.key);
    return keys;
  }
  get columnNames() {
    return this.pivotColumns.map((c) => c.name);
  }
  /** a row's values by column name, requested columns then pivot columns */
  row(key: string, columns: string[]) {
    const entry = [...this.rows.values()].find((r) => r.key === key);
    if (entry === undefined) throw Error(`no row ${key}`);
    const names = columns.concat(this.columnNames);
    const values = entry.data.slice(TREE_COLUMNS);
    expect(values.length).toBe(names.length);
    return Object.fromEntries(names.map((name, i) => [name, values[i]]));
  }
  isLeaf(key: string) {
    const entry = [...this.rows.values()].find((r) => r.key === key)!;
    return entry.data[3];
  }
}

const COLUMNS = ["trader", "qty"];

const createViewport = (
  options: Partial<ViewportOptions> = {},
  table = createTable(),
) => {
  const vp = new InMemoryViewport(table, {
    id: "vp1",
    columns: COLUMNS,
    range: { from: 0, to: 100 },
    groupBy: ["trader"],
    aggregations: [{ column: "qty", aggType: Sum }],
    pivot: { pivotBy: ["ccy"] },
    ...options,
  });
  const client = new ClientModel().apply(vp.getCurrentRange());
  return { vp, client, table };
};

describe.skipIf(!FEATURE_PIVOT)("pivot", () => {
  describe("columns", () => {
    test("pivot values ascending, one column per measure, measure innermost", () => {
      const { vp, client } = createViewport({
        aggregations: [
          { column: "qty", aggType: Sum },
          { column: "price", aggType: Average },
        ],
      });
      const names = [
        "EUR/qty/sum",
        "EUR/price/avg",
        "GBP/qty/sum",
        "GBP/price/avg",
        "USD/qty/sum",
        "USD/price/avg",
      ];
      expect(client.columnNames).toEqual(names);
      expect(vp.pivotColumns.map((c) => c.name)).toEqual(names);
      expect(vp.pivotColumns[0]).toEqual({
        name: "EUR/qty/sum",
        pivotValues: ["EUR"],
        column: "qty",
        aggType: Sum,
      });
    });

    test("several pivotBy columns: one column per combination that occurs", () => {
      const { client } = createViewport({
        pivot: { pivotBy: ["ccy", "exchange"] },
      });
      expect(client.columnNames).toEqual([
        "EUR|LN/qty/sum",
        "GBP|LN/qty/sum",
        "USD|LN/qty/sum",
        "USD|NY/qty/sum",
      ]);
      expect(client.pivotColumns[3].pivotValues).toEqual(["USD", "NY"]);
    });

    test("names escape the separators in values", () => {
      expect(pivotColumnName(["a|b", "c/d"], "qty", Sum)).toBe(
        "a\\|b|c\\/d/qty/sum",
      );
    });
  });

  describe("rows", () => {
    test("each group row has a cell per pivot column, empty with no rows", () => {
      const { client } = createViewport();
      expect(client.keys).toEqual(["$root|alice", "$root|bob", "$root|carol"]);
      expect(client.row("$root|alice", COLUMNS)).toEqual({
        trader: "alice",
        qty: 150,
        "EUR/qty/sum": 50,
        "GBP/qty/sum": "",
        "USD/qty/sum": 100,
      });
      expect(client.row("$root|bob", COLUMNS)).toEqual({
        trader: "bob",
        qty: 50,
        "EUR/qty/sum": "",
        "GBP/qty/sum": 20,
        "USD/qty/sum": 30,
      });
    });

    test("the lowest groups are leaves: table rows are not shown", () => {
      const { vp, client } = createViewport();
      expect(client.isLeaf("$root|alice")).toBe(true);
      client.apply(vp.openTreeNode("$root|alice"));
      expect(client.keys).toEqual(["$root|alice", "$root|bob", "$root|carol"]);
      expect(client.isLeaf("$root|alice")).toBe(true);
    });

    test("higher groups open and aggregate their groups", () => {
      const { vp, client } = createViewport({ groupBy: ["desk", "trader"] });
      expect(client.isLeaf("$root|deskA")).toBe(false);
      client.apply(vp.openTreeNode("$root|deskA"));
      expect(client.keys).toEqual([
        "$root|deskA",
        "$root|deskA|alice",
        "$root|deskA|bob",
        "$root|deskB",
      ]);
      expect(client.row("$root|deskA", ["trader", "qty"])).toEqual({
        trader: "",
        qty: 180,
        "EUR/qty/sum": 50,
        "GBP/qty/sum": "",
        "USD/qty/sum": 130,
      });
      expect(client.isLeaf("$root|deskA|bob")).toBe(true);
    });

    test("average, high and count cells", () => {
      const { client } = createViewport({
        groupBy: ["desk"],
        columns: ["desk"],
        aggregations: [
          { column: "price", aggType: Average },
          { column: "qty", aggType: High },
        ],
      });
      expect(client.row("$root|deskA", ["desk"])).toEqual({
        desk: "deskA",
        "EUR/price/avg": 20,
        "EUR/qty/high": 50,
        "GBP/price/avg": "",
        "GBP/qty/high": "",
        "USD/price/avg": 7.5,
        "USD/qty/high": 100,
      });
    });
  });

  describe("updates", () => {
    test("a measure update changes its cell, with no column change", () => {
      const { vp, client, table } = createViewport();
      table.updateByKey("t1", { qty: 200 });
      const batch = vp.flush();
      expect(batch.pivotColumns).toBeUndefined();
      client.apply(batch);
      expect(client.row("$root|alice", COLUMNS)).toMatchObject({
        qty: 250,
        "USD/qty/sum": 200,
      });
    });

    test("a reduced high is recomputed", () => {
      const { vp, client, table } = createViewport({
        aggregations: [{ column: "qty", aggType: High }],
      });
      table.insert(["t6", "alice", "deskA", "USD", "NY", 40, 1]);
      client.apply(vp.flush());
      table.updateByKey("t1", { qty: 1 });
      client.apply(vp.flush());
      expect(client.row("$root|alice", COLUMNS)).toMatchObject({
        "USD/qty/high": 40,
      });
    });

    test("a new value adds its column and resends every row", () => {
      const { vp, client, table } = createViewport();
      table.insert(["t6", "dave", "deskB", "JPY", "TK", 5, 1]);
      const batch = vp.flush();
      expect(batch.pivotColumns?.map((c) => c.name)).toEqual([
        "EUR/qty/sum",
        "GBP/qty/sum",
        "JPY/qty/sum",
        "USD/qty/sum",
      ]);
      expect(batch.rows.length).toBe(4);
      client.apply(batch);
      expect(client.row("$root|dave", COLUMNS)).toEqual({
        trader: "dave",
        qty: 5,
        "EUR/qty/sum": "",
        "GBP/qty/sum": "",
        "JPY/qty/sum": 5,
        "USD/qty/sum": "",
      });
    });

    test("a pivotBy update moves the row's values to another column", () => {
      const { vp, client, table } = createViewport();
      table.updateByKey("t3", { ccy: "EUR" });
      client.apply(vp.flush());
      expect(client.row("$root|bob", COLUMNS)).toMatchObject({
        "EUR/qty/sum": 30,
        "USD/qty/sum": "",
      });
    });

    test("a column stays when its rows go, until the filter changes", () => {
      const { vp, client, table } = createViewport();
      table.delete("t4");
      client.apply(vp.flush());
      expect(client.columnNames).toContain("GBP/qty/sum");
      client.apply(vp.setConfig({ filterSpec: { filter: 'desk = "deskA"' } }));
      expect(client.columnNames).toEqual(["EUR/qty/sum", "USD/qty/sum"]);
    });
  });

  describe("config", () => {
    test("sorts groups by a pivot column", () => {
      const { vp, client } = createViewport();
      client.apply(
        vp.setConfig({
          sort: { sortDefs: [{ column: "USD/qty/sum", sortType: "D" }] },
        }),
      );
      expect(client.keys).toEqual(["$root|alice", "$root|bob", "$root|carol"]);
      client.apply(
        vp.setConfig({
          sort: { sortDefs: [{ column: "USD/qty/sum", sortType: "A" }] },
        }),
      );
      expect(client.keys).toEqual(["$root|carol", "$root|bob", "$root|alice"]);
    });

    test("removing the pivot sends no pivot columns and shows table rows", () => {
      const { vp, client } = createViewport();
      const batch = vp.setConfig({ pivot: undefined });
      expect(batch.pivotColumns).toEqual([]);
      client.apply(batch);
      expect(client.row("$root|alice", COLUMNS)).toEqual({
        trader: "alice",
        qty: 150,
      });
      expect(client.isLeaf("$root|alice")).toBe(false);
      expect(vp.config.pivot).toBeUndefined();
    });

    test("adding a pivot to a grouped viewport sends its columns", () => {
      const { vp, client } = createViewport({ pivot: undefined });
      expect(client.columnNames).toEqual([]);
      client.apply(vp.setConfig({ pivot: { pivotBy: ["exchange"] } }));
      expect(client.columnNames).toEqual(["LN/qty/sum", "NY/qty/sum"]);
    });

    test("pivot values past maxPivotColumns are left out", () => {
      const { vp, client } = createViewport({
        maxPivotColumns: 4,
        aggregations: [
          { column: "qty", aggType: Sum },
          { column: "price", aggType: Average },
        ],
      });
      // two slots for two measures, taken by the first values seen
      expect(client.columnNames).toEqual([
        "EUR/qty/sum",
        "EUR/price/avg",
        "USD/qty/sum",
        "USD/price/avg",
      ]);
      expect(vp.isPivotTruncated).toBe(true);
    });

    test("pivot needs groupBy and aggregations, and its own columns", () => {
      expect(() => createViewport({ groupBy: [] })).toThrow("needs groupBy");
      expect(() => createViewport({ aggregations: [] })).toThrow(
        "needs aggregations",
      );
      expect(() => createViewport({ pivot: { pivotBy: ["trader"] } })).toThrow(
        "both a groupBy and a pivotBy column",
      );
      expect(() => createViewport({ pivot: { pivotBy: ["nope"] } })).toThrow(
        "unknown pivotBy column",
      );
    });
  });
});

describe.skipIf(FEATURE_PIVOT)("pivot, in a build without the feature", () => {
  test("pivot is ignored: the viewport is grouped, with no pivot columns", () => {
    const { vp, client } = createViewport();
    expect(vp.config.pivot).toBeUndefined();
    expect(vp.pivotColumns).toEqual([]);
    expect(client.row("$root|alice", COLUMNS)).toEqual({
      trader: "alice",
      qty: 150,
    });
    client.apply(vp.openTreeNode("$root|alice"));
    expect(client.size).toBe(5);
    expect(vp.setConfig({ pivot: { pivotBy: ["desk"] } }).pivotColumns).toBe(
      undefined,
    );
  });
});
