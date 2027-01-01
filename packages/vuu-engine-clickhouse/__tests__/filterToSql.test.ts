import { describe, expect, it } from "bun:test";
import {
  createTableMapping,
  filterSpecToSql,
  filterToSql,
  QueryParams,
  scaledToDecimalString,
  SQL_FALSE,
  SQL_TRUE,
  type TableMapping,
} from "../src/index.ts";
import type { Filter } from "@vuu-ui/vuu-filter-types";

const mapping: TableMapping = createTableMapping({
  remoteTable: "vuu.orders",
  keyField: "orderId",
  columns: [
    { name: "orderId", serverDataType: "string" },
    { name: "ccy", serverDataType: "string" },
    { name: "side", serverDataType: "char" },
    { name: "qty", serverDataType: "int" },
    { name: "filled", serverDataType: "long" },
    { name: "price", serverDataType: "double" },
    { name: "notional", serverDataType: "double" },
    { name: "active", serverDataType: "boolean" },
    { name: "created", serverDataType: "epochtimestamp" },
    { name: "createdMs", serverDataType: "epochtimestamp" },
    { name: "tsNanos", serverDataType: "epochtimestampnano" },
    { name: "fee", serverDataType: "scaleddecimal2" },
    { name: "feeScaled", serverDataType: "scaleddecimal2" },
    { name: "trader", serverDataType: "string" },
    { name: "status", serverDataType: "string" },
  ],
  columnMapping: {
    ccy: "currency",
    side: { remoteType: "Enum8('B' = 1, 'S' = 2)" },
    notional: { remoteType: "Decimal(18, 4)" },
    createdMs: { remote: "created_ms", remoteType: "Int64" },
    feeScaled: { remoteType: "Int64" },
    trader: { remoteType: "Nullable(String)" },
    status: { expression: "if(done, 'done', 'open')" },
  },
});

const toSql = (filter: Filter) => {
  const params = new QueryParams();
  const sql = filterToSql(filter, mapping, params);
  return { sql, params: params.values };
};

const query = (q: string) => {
  const params = new QueryParams();
  const sql = filterSpecToSql(q, mapping, params);
  return { sql, params: params.values };
};

describe("filterToSql comparisons", () => {
  it("string equality uses a String parameter and the remote name", () => {
    expect(query('ccy = "EUR"')).toEqual({
      sql: "`currency` = {p0:String}",
      params: { p0: "EUR" },
    });
  });

  it("supports every comparison operator", () => {
    for (const op of ["=", "!=", ">", ">=", "<", "<="]) {
      expect(query(`qty ${op} 100`).sql).toBe(`\`qty\` ${op} {p0:Int64}`);
    }
  });

  it("uses Float64 for fractional values", () => {
    expect(query("price > 100.5")).toEqual({
      sql: "`price` > {p0:Float64}",
      params: { p0: 100.5 },
    });
  });

  it("compares a Decimal double as Float64", () => {
    expect(query("notional >= 1000").sql).toBe(
      "toFloat64(`notional`) >= {p0:Int64}",
    );
  });

  it("passes integers beyond 2^53 as strings, Int128 beyond Int64", () => {
    expect(query("filled = 9007199254740993")).toEqual({
      sql: "`filled` = {p0:Int64}",
      params: { p0: "9007199254740993" },
    });
    expect(query("filled = 12345678901234567890")).toEqual({
      sql: "`filled` = {p0:Int128}",
      params: { p0: "12345678901234567890" },
    });
  });

  it("booleans use a Bool parameter", () => {
    expect(query("active = true")).toEqual({
      sql: "`active` = {p0:Bool}",
      params: { p0: true },
    });
  });

  it("reads Enum columns as strings", () => {
    expect(query('side = "B"').sql).toBe("toString(`side`) = {p0:String}");
  });

  it("uses a configured expression verbatim, in parentheses", () => {
    expect(query('status = "open"').sql).toBe(
      "(if(done, 'done', 'open')) = {p0:String}",
    );
  });
});

describe("filterToSql type mismatches, as strict equality in JS", () => {
  it("a number never equals a string column, and always differs", () => {
    expect(query("ccy = 5").sql).toBe(SQL_FALSE);
    expect(query("ccy != 5").sql).toBe(SQL_TRUE);
    expect(query("ccy > 5").sql).toBe(SQL_FALSE);
  });

  it("a string never equals a number column", () => {
    expect(query('qty = "abc"').sql).toBe(SQL_FALSE);
    expect(query('qty != "abc"').sql).toBe(SQL_TRUE);
  });

  it("a boolean never equals a number column", () => {
    expect(query("qty = true").sql).toBe(SQL_FALSE);
  });
});

describe("filterToSql nulls", () => {
  it("!= matches NULL on a Nullable column", () => {
    expect(query('trader != "steve"').sql).toBe(
      "(`trader` != {p0:String} OR `trader` IS NULL)",
    );
  });

  it("= and != on a non-nullable column need no NULL test", () => {
    expect(query('ccy != "EUR"').sql).toBe("`currency` != {p0:String}");
  });
});

describe("filterToSql timestamps", () => {
  it("converts the parameter, not the column, for DateTime64 storage", () => {
    expect(query("created > 1700000000000")).toEqual({
      sql: "`created` > fromUnixTimestamp64Milli({p0:Int64})",
      params: { p0: 1700000000000 },
    });
  });

  it("compares epoch millis directly for integer storage", () => {
    expect(query("createdMs > 1700000000000").sql).toBe(
      "`created_ms` > {p0:Int64}",
    );
  });

  it("uses nanos for epochtimestampnano", () => {
    expect(query("tsNanos >= 1700000000000000000").sql).toBe(
      "`tsNanos` >= fromUnixTimestamp64Nano({p0:Int64})",
    );
  });
});

describe("filterToSql scaled decimals", () => {
  it("compares a Decimal column with the decimal form of the scaled value", () => {
    expect(
      toSql({ op: "=", column: "fee", value: { asLong: "12345" } } as Filter),
    ).toEqual({
      sql: "`fee` = {p0:Decimal128(2)}",
      params: { p0: "123.45" },
    });
  });

  it("compares an integer column with the scaled value", () => {
    expect(
      toSql({
        op: ">",
        column: "feeScaled",
        value: { asLong: "-5" },
      } as Filter),
    ).toEqual({ sql: "`feeScaled` > {p0:Int64}", params: { p0: -5 } });
  });

  it("formats scaled integers as decimals", () => {
    expect(scaledToDecimalString("12345", 2)).toBe("123.45");
    expect(scaledToDecimalString("5", 2)).toBe("0.05");
    expect(scaledToDecimalString("-5", 4)).toBe("-0.0005");
    expect(scaledToDecimalString("0", 2)).toBe("0.00");
    expect(scaledToDecimalString("42", 0)).toBe("42");
  });
});

describe("filterToSql in", () => {
  it("passes all values as one array parameter", () => {
    expect(query('ccy in ["EUR","GBP","USD"]')).toEqual({
      sql: "has({p0:Array(String)}, `currency`)",
      params: { p0: ["EUR", "GBP", "USD"] },
    });
  });

  it("drops values of the wrong type, matches nothing when none are left", () => {
    expect(
      toSql({ op: "in", column: "qty", values: [1, "x", 2] } as Filter),
    ).toEqual({
      sql: "has({p0:Array(Int64)}, `qty`)",
      params: { p0: [1, 2] },
    });
    expect(query('qty in ["a","b"]').sql).toBe(SQL_FALSE);
  });

  it("widens to Float64 when integers and fractions mix", () => {
    expect(query("price in [1, 2.5]")).toEqual({
      sql: "has({p0:Array(Float64)}, `price`)",
      params: { p0: [1, 2.5] },
    });
  });

  it("compares timestamps as epoch millis", () => {
    expect(query("created in [1700000000000]").sql).toBe(
      "has({p0:Array(Int64)}, toUnixTimestamp64Milli(toDateTime64(`created`, 3)))",
    );
  });
});

describe("filterToSql patterns", () => {
  it("lowercases the pattern and the column", () => {
    expect(query('ccy starts "Eu"')).toEqual({
      sql: "startsWith(lowerUTF8(`currency`), {p0:String})",
      params: { p0: "eu" },
    });
    expect(query('ccy ends "R"').sql).toBe(
      "endsWith(lowerUTF8(`currency`), {p0:String})",
    );
    expect(query('ccy contains "U"').sql).toBe(
      "position(lowerUTF8(`currency`), {p0:String}) > 0",
    );
  });

  it("never matches a column that is not a string", () => {
    expect(query('qty starts "1"').sql).toBe(SQL_FALSE);
  });

  it("does not treat % or _ as wildcards", () => {
    expect(query('ccy contains "%_"').params).toEqual({ p0: "%_" });
  });
});

describe("filterToSql and, or", () => {
  it("parenthesizes each term", () => {
    expect(
      toSql({
        op: "and",
        filters: [
          { op: "=", column: "ccy", value: "EUR" },
          {
            op: "or",
            filters: [
              { op: ">", column: "qty", value: 10 },
              { op: "<", column: "price", value: 5 },
            ],
          },
        ],
      }),
    ).toEqual({
      sql: "(`currency` = {p0:String}) AND ((`qty` > {p1:Int64}) OR (`price` < {p2:Int64}))",
      params: { p0: "EUR", p1: 10, p2: 5 },
    });
  });

  it("follows the parser's grouping, so it matches the in-memory engine", () => {
    // @vuu-ui/vuu-filter-parser 5.0.0-alpha.2 parses 'a and (b or c)' as
    // '(a and b) or c'. Both engines work from the same AST, so they agree.
    expect(query('ccy = "EUR" and (qty > 10 or price < 5)').sql).toBe(
      "((`currency` = {p0:String}) AND (`qty` > {p1:Int64})) OR (`price` < {p2:Int64})",
    );
  });

  it("folds constants", () => {
    expect(query('ccy = "EUR" and qty = "x"').sql).toBe(SQL_FALSE);
    expect(query('ccy = "EUR" or qty != "x"').sql).toBe(SQL_TRUE);
    expect(query('ccy = "EUR" and qty != "x"').sql).toBe(
      "`currency` = {p0:String}",
    );
  });
});

describe("filterToSql errors", () => {
  it("an unknown column matches nothing", () => {
    expect(query('nope = "x"').sql).toBe(SQL_FALSE);
  });

  it("an unknown operator matches nothing", () => {
    expect(
      toSql({ op: "like", column: "ccy", value: "x" } as unknown as Filter).sql,
    ).toBe(SQL_FALSE);
  });

  it("an empty query is no condition, an invalid one matches nothing", () => {
    expect(query("").sql).toBeUndefined();
    expect(query("   ").sql).toBeUndefined();
    expect(query("ccy = = ").sql).toBe(SQL_FALSE);
  });

  it("never puts a value into the SQL text", () => {
    const { sql } = query(`ccy = "'; DROP TABLE orders; --"`);
    expect(sql).toBe("`currency` = {p0:String}");
  });
});
