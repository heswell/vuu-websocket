import "./browser-globals";
import { describe, expect, it, vi } from "bun:test";
import type {
  DataSourceSubscribeCallback,
  TableSchema,
} from "@vuu-ui/vuu-data-types";
import { Range } from "@vuu-ui/vuu-utils";
import { EngineDataSource } from "../src/EngineDataSource";
import { buildDataColumnMapFromSchema, Table } from "../src/Table";
import { FEATURE_PIVOT } from "../src/features";

// DataSourceRow metadata
const IS_LEAF = 2;
const KEY = 6;
const DATA = 10;

const SUM = 1;

const schema: TableSchema = {
  columns: [
    { name: "id", serverDataType: "string" },
    { name: "trader", serverDataType: "string" },
    { name: "ccy", serverDataType: "string" },
    { name: "qty", serverDataType: "int" },
  ],
  key: "id",
  table: { module: "TEST", table: "trades" },
};

const createTable = () =>
  new Table(
    schema,
    [
      ["t1", "alice", "USD", 100],
      ["t2", "alice", "EUR", 50],
      ["t3", "bob", "USD", 30],
    ],
    buildDataColumnMapFromSchema(schema),
  );

const createDataSource = async (pivot?: { pivotBy: string[] }) => {
  const table = createTable();
  const dataSource = new EngineDataSource({
    aggregations: [{ column: "qty", aggType: SUM }],
    columnDescriptors: schema.columns,
    columns: ["trader", "qty"],
    groupBy: ["trader"],
    pivot,
    table,
  });
  const callback = vi.fn<DataSourceSubscribeCallback>();
  await dataSource.subscribe({ range: Range(0, 20) }, callback);
  return { callback, dataSource, table };
};

const rowData = (dataSource: EngineDataSource) => {
  const result: unknown[][] = [];
  for (let i = 0; i < dataSource.size; i++) {
    const row = dataSource.getRowAtIndex(i)!;
    result.push([row[KEY], row[IS_LEAF], ...row.slice(DATA)]);
  }
  return result;
};

describe.skipIf(!FEATURE_PIVOT)("EngineDataSource pivot", () => {
  it("rows carry the pivot columns after the requested columns", async () => {
    const { dataSource } = await createDataSource({ pivotBy: ["ccy"] });
    expect(dataSource.pivotColumns.map((c) => c.name)).toEqual([
      "EUR/qty/sum",
      "USD/qty/sum",
    ]);
    expect(rowData(dataSource)).toEqual([
      ["$root|alice", true, "alice", 150, 50, 100],
      ["$root|bob", true, "bob", 30, "", 30],
    ]);
  });

  it("a new value emits pivot-columns before its rows arrive", async () => {
    const { dataSource, table } = await createDataSource({ pivotBy: ["ccy"] });
    const onPivotColumns = vi.fn();
    dataSource.on("pivot-columns", onPivotColumns);
    table.insert(["t4", "carol", "GBP", 5]);
    await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
    expect(onPivotColumns).toHaveBeenCalledTimes(1);
    expect(onPivotColumns.mock.calls[0][0].map((c: { name: string }) => c.name)).toEqual([
      "EUR/qty/sum",
      "GBP/qty/sum",
      "USD/qty/sum",
    ]);
    expect(rowData(dataSource)[2]).toEqual([
      "$root|carol",
      true,
      "carol",
      5,
      "",
      5,
      "",
    ]);
  });

  it("config adds and removes the pivot", async () => {
    const { dataSource } = await createDataSource();
    const onPivotColumns = vi.fn();
    dataSource.on("pivot-columns", onPivotColumns);
    dataSource.config = {
      ...dataSource.config,
      pivot: { pivotBy: ["ccy"] },
    } as typeof dataSource.config;
    expect(onPivotColumns).toHaveBeenCalledTimes(1);
    expect(rowData(dataSource)[0]).toEqual([
      "$root|alice",
      true,
      "alice",
      150,
      50,
      100,
    ]);
    const { pivot, ...unpivoted } = dataSource.config as typeof dataSource.config & {
      pivot?: unknown;
    };
    dataSource.config = unpivoted;
    expect(onPivotColumns).toHaveBeenLastCalledWith([]);
    expect(dataSource.pivotColumns).toEqual([]);
    expect(rowData(dataSource)[0]).toEqual(["$root|alice", false, "alice", 150]);
  });
});

describe.skipIf(FEATURE_PIVOT)("EngineDataSource pivot, in a build without the feature", () => {
  it("pivot is ignored: rows are grouped, with no pivot columns", async () => {
    const { dataSource } = await createDataSource({ pivotBy: ["ccy"] });
    expect(dataSource.pivotColumns).toEqual([]);
    expect(rowData(dataSource)[0]).toEqual(["$root|alice", false, "alice", 150]);
  });
});
