import { describe, expect, it } from "bun:test";
import {
  countStatement,
  createTableMapping,
  orderBySql,
  pageStatement,
  projectionSql,
  quoteIdentifier,
  quoteTableName,
  unwrapType,
} from "../src/index.ts";

const columns = [
  { name: "orderId", serverDataType: "long" },
  { name: "ccy", serverDataType: "string" },
  { name: "price", serverDataType: "double" },
  { name: "created", serverDataType: "epochtimestamp" },
  { name: "fee", serverDataType: "scaleddecimal4" },
  { name: "side", serverDataType: "string" },
] as const;

const mapping = createTableMapping({
  remoteTable: "vuu.orders",
  keyField: "orderId",
  columns,
  columnMapping: {
    orderId: "order_id",
    side: { remoteType: "LowCardinality(Enum8('B' = 1, 'S' = 2))" },
  },
});

describe("mapping", () => {
  it("quotes identifiers and table names", () => {
    expect(quoteIdentifier("a`b\\c")).toBe("`a\\`b\\\\c`");
    expect(quoteTableName("orders")).toBe("`orders`");
    expect(quoteTableName("vuu.orders")).toBe("`vuu`.`orders`");
    expect(() => quoteTableName("a.b.c")).toThrow();
    expect(() => quoteTableName("a.")).toThrow();
  });

  it("unwraps Nullable and LowCardinality", () => {
    expect(unwrapType("LowCardinality(Nullable(String))")).toEqual({
      baseType: "String",
      nullable: true,
    });
    expect(unwrapType("DateTime64(3)")).toEqual({
      baseType: "DateTime64(3)",
      nullable: false,
    });
  });

  it("rejects a key field that is not a column", () => {
    expect(() =>
      createTableMapping({ remoteTable: "t", keyField: "id", columns }),
    ).toThrow(/key field id/);
  });

  it("defaults remote types from the Vuu type", () => {
    expect(mapping.columns.get("created")).toMatchObject({
      remoteType: "DateTime64(3)",
      storage: "datetime",
    });
    expect(mapping.columns.get("fee")).toMatchObject({
      remoteType: "Decimal64(4)",
      storage: "decimal",
      scale: 4,
    });
    expect(mapping.columns.get("side")?.sql).toBe("toString(`side`)");
  });
});

describe("projectionSql", () => {
  it("converts values to their Vuu form and appends the key as a string", () => {
    expect(
      projectionSql(["ccy", "price", "created", "fee", "side"], mapping),
    ).toBe(
      "`ccy`, `price`, toUnixTimestamp64Milli(toDateTime64(`created`, 3)), " +
        "toInt64(`fee` * 10000), toString(`side`), toString(`order_id`)",
    );
  });

  it("throws for an unknown column", () => {
    expect(() => projectionSql(["nope"], mapping)).toThrow(/unknown column/);
  });
});

describe("orderBySql", () => {
  it("sorts by the key alone by default", () => {
    expect(orderBySql(undefined, mapping)).toBe("`order_id` ASC");
    expect(orderBySql({ sortDefs: [] }, mapping)).toBe("`order_id` ASC");
  });

  it("puts nulls first ascending, last descending, then the key", () => {
    expect(
      orderBySql(
        {
          sortDefs: [
            { column: "ccy", sortType: "A" },
            { column: "price", sortType: "D" },
          ],
        },
        mapping,
      ),
    ).toBe("`ccy` ASC NULLS FIRST, `price` DESC NULLS LAST, `order_id` ASC");
  });

  it("does not repeat the key when it is a sort column", () => {
    expect(
      orderBySql({ sortDefs: [{ column: "orderId", sortType: "D" }] }, mapping),
    ).toBe("`order_id` DESC NULLS LAST");
  });

  it("sorts enums as strings and skips unknown columns", () => {
    expect(
      orderBySql(
        {
          sortDefs: [
            { column: "nope", sortType: "A" },
            { column: "side", sortType: "A" },
          ],
        },
        mapping,
      ),
    ).toBe("toString(`side`) ASC NULLS FIRST, `order_id` ASC");
  });

  it("uses the default sort when the client sends none", () => {
    const withDefault = createTableMapping({
      remoteTable: "t",
      keyField: "orderId",
      columns,
      defaultSort: { sortDefs: [{ column: "created", sortType: "D" }] },
    });
    expect(orderBySql({ sortDefs: [] }, withDefault)).toBe(
      "`created` DESC NULLS LAST, `orderId` ASC",
    );
  });
});

describe("countStatement", () => {
  it("counts every row when there are no restrictions", () => {
    expect(countStatement({}, mapping)).toEqual({
      sql: "SELECT count() FROM `vuu`.`orders` WHERE 1",
      params: {},
    });
  });

  it("ANDs permission, link, base and client filters in that order", () => {
    expect(
      countStatement(
        {
          permission: { op: "in", column: "ccy", values: ["EUR", "GBP"] },
          link: { column: "orderId", values: new Set([1, 2]) },
          baseFilterSpec: { filter: "price > 0" },
          filterSpec: 'side = "B"',
        },
        mapping,
      ),
    ).toEqual({
      sql:
        "SELECT count() FROM `vuu`.`orders` WHERE " +
        "(has({p0:Array(String)}, `ccy`)) AND " +
        "(has({p1:Array(Int64)}, `order_id`)) AND " +
        "(`price` > {p2:Int64}) AND " +
        "(toString(`side`) = {p3:String})",
      params: { p0: ["EUR", "GBP"], p1: [1, 2], p2: 0, p3: "B" },
    });
  });

  it("an empty permission set matches nothing", () => {
    expect(
      countStatement(
        { permission: { op: "in", column: "ccy", values: [] } },
        mapping,
      ).sql,
    ).toBe("SELECT count() FROM `vuu`.`orders` WHERE 0");
  });
});

describe("pageStatement", () => {
  it("selects a page in a total order", () => {
    expect(
      pageStatement(
        {
          columns: ["ccy", "price"],
          filterSpec: 'ccy = "EUR"',
          sort: { sortDefs: [{ column: "price", sortType: "D" }] },
          offset: 200,
          limit: 100,
        },
        mapping,
      ),
    ).toEqual({
      sql:
        "SELECT `ccy`, `price`, toString(`order_id`) FROM `vuu`.`orders`" +
        " WHERE `ccy` = {p0:String}" +
        " ORDER BY `price` DESC NULLS LAST, `order_id` ASC" +
        " LIMIT {p1:UInt64} OFFSET {p2:UInt64}",
      params: { p0: "EUR", p1: 100, p2: 200 },
    });
  });

  it("rejects a negative or fractional offset or limit", () => {
    const page = { columns: ["ccy"], offset: 0, limit: 10 };
    expect(() => pageStatement({ ...page, offset: -1 }, mapping)).toThrow();
    expect(() => pageStatement({ ...page, limit: 1.5 }, mapping)).toThrow();
  });
});
