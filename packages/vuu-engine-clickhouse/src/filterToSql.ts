import type { Filter, FilterClause } from "@vuu-ui/vuu-filter-types";
import type { VuuFilter } from "@vuu-ui/vuu-protocol-types";
import { parseFilter } from "@vuu-ui/vuu-filter-parser";
import type { MappedColumn, TableMapping } from "./mapping.ts";
import type { QueryParams } from "./params.ts";
import { valueSql } from "./projection.ts";

/**
 * Translates Vuu filters into ClickHouse SQL. The SQL selects the same rows
 * that compileFilter in @heswell/vuu-viewport accepts for the same data:
 *
 * - a value of the wrong type for its column never matches (and != always
 *   matches), as strict equality in JS;
 * - starts, ends and contains are case insensitive and only match string
 *   columns;
 * - NULL matches != and nothing else;
 * - an unknown column or operator matches nothing.
 */

export const SQL_TRUE = "1";
export const SQL_FALSE = "0";

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const INTEGER_STRING = /^-?\d+$/;

/** A filter value, in Vuu terms: epoch ints for timestamps, scaled ints for decimals */
interface Param {
  value: unknown;
  /** ClickHouse type of the parameter */
  type: "String" | "Bool" | "Int64" | "Int128" | "Float64";
}

const integerParam = (value: bigint): Param => {
  const inInt64 = value >= INT64_MIN && value <= INT64_MAX;
  return {
    value:
      value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(value)
        : value.toString(),
    type: inInt64 ? "Int64" : "Int128",
  };
};

/** A number, bigint or integer string as a numeric parameter */
const numericParam = (value: unknown): Param | undefined => {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    return Number.isInteger(value)
      ? integerParam(BigInt(value))
      : { value, type: "Float64" };
  }
  if (typeof value === "bigint") return integerParam(value);
  if (typeof value === "string" && INTEGER_STRING.test(value)) {
    return integerParam(BigInt(value));
  }
  return undefined;
};

const integerOnly = (param: Param | undefined) =>
  param === undefined || param.type === "Float64" ? undefined : param;

const unwrapValue = (value: unknown): unknown =>
  value !== null && typeof value === "object" && "asLong" in value
    ? (value as { asLong: unknown }).asLong
    : value;

/**
 * The parameter for a filter value on column, or undefined if the value is
 * of a type that can never equal a value of the column.
 */
const toParam = (column: MappedColumn, raw: unknown): Param | undefined => {
  const value = unwrapValue(raw);
  switch (column.kind) {
    case "string":
      return typeof value === "string" ? { value, type: "String" } : undefined;
    case "boolean":
      return typeof value === "boolean" ? { value, type: "Bool" } : undefined;
    case "int":
    case "double":
      // integer strings come from the parser for integers beyond 2^53
      return typeof value === "string" ? undefined : numericParam(value);
    case "long":
    case "epochMillis":
    case "epochNanos":
      return numericParam(value);
    case "scaledDecimal":
      // the scaled integer, as the row holds it
      return integerOnly(numericParam(value));
  }
};

/** "12345" at scale 2 → "123.45" */
export const scaledToDecimalString = (scaled: string, scale: number) => {
  const negative = scaled.startsWith("-");
  const digits = (negative ? scaled.slice(1) : scaled).padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale);
  return `${negative ? "-" : ""}${whole}${scale > 0 ? `.${fraction}` : ""}`;
};

type ComparisonOp = "=" | "!=" | ">" | ">=" | "<" | "<=";

/**
 * Left and right side of a comparison. Where the column's storage allows,
 * the parameter is converted to the column's type rather than the column to
 * the parameter's, so that ClickHouse can use the primary key and skip
 * indexes.
 */
const comparisonOperands = (
  column: MappedColumn,
  param: Param,
  params: QueryParams,
): [string, string] => {
  const integer = param.type === "Int64" || param.type === "Int128";
  if (column.storage === "datetime" && param.type === "Int64") {
    const fn =
      column.kind === "epochNanos"
        ? "fromUnixTimestamp64Nano"
        : "fromUnixTimestamp64Milli";
    return [column.sql, `${fn}(${params.add(param.value, "Int64")})`];
  }
  if (
    column.kind === "scaledDecimal" &&
    column.storage === "decimal" &&
    integer
  ) {
    const decimal = scaledToDecimalString(String(param.value), column.scale);
    return [column.sql, params.add(decimal, `Decimal128(${column.scale})`)];
  }
  return [valueSql(column), params.add(param.value, param.type)];
};

const comparisonToSql = (
  column: MappedColumn,
  op: ComparisonOp,
  value: unknown,
  params: QueryParams,
): string => {
  const param = toParam(column, value);
  if (param === undefined) return op === "!=" ? SQL_TRUE : SQL_FALSE;
  const [left, right] = comparisonOperands(column, param, params);
  if (op === "!=" && column.nullable) {
    return `(${left} != ${right} OR ${column.sql} IS NULL)`;
  }
  return `${left} ${op} ${right}`;
};

const ARRAY_TYPE_ORDER: Param["type"][] = ["Int64", "Int128", "Float64"];

const inToSql = (
  column: MappedColumn,
  values: readonly unknown[],
  params: QueryParams,
): string => {
  const accepted: Param[] = [];
  for (const value of values) {
    const param = toParam(column, value);
    if (param !== undefined) accepted.push(param);
  }
  if (accepted.length === 0) return SQL_FALSE;
  // numeric values may mix integer sizes and floats: use the widest type
  let type = accepted[0].type;
  for (const { type: t } of accepted) {
    if (ARRAY_TYPE_ORDER.indexOf(t) > ARRAY_TYPE_ORDER.indexOf(type)) type = t;
  }
  const array = params.add(
    accepted.map((param) => param.value),
    `Array(${type})`,
  );
  return `has(${array}, ${valueSql(column)})`;
};

const patternToSql = (
  column: MappedColumn,
  op: "starts" | "ends" | "contains",
  value: unknown,
  params: QueryParams,
): string => {
  if (column.kind !== "string") return SQL_FALSE;
  const pattern = params.add(
    String(unwrapValue(value)).toLowerCase(),
    "String",
  );
  const lower = `lowerUTF8(${column.sql})`;
  switch (op) {
    case "starts":
      return `startsWith(${lower}, ${pattern})`;
    case "ends":
      return `endsWith(${lower}, ${pattern})`;
    case "contains":
      return `position(${lower}, ${pattern}) > 0`;
  }
};

/** AND or OR together SQL conditions, folding the constants 1 and 0 */
export const combineSql = (op: "and" | "or", conditions: readonly string[]) => {
  const [identity, absorbing] =
    op === "and" ? [SQL_TRUE, SQL_FALSE] : [SQL_FALSE, SQL_TRUE];
  const terms: string[] = [];
  for (const condition of conditions) {
    if (condition === absorbing) return absorbing;
    if (condition !== identity) terms.push(condition);
  }
  if (terms.length === 0) return identity;
  if (terms.length === 1) return terms[0];
  return terms.map((term) => `(${term})`).join(op === "and" ? " AND " : " OR ");
};

/** The SQL condition for a filter AST */
export function filterToSql(
  filter: Filter,
  mapping: TableMapping,
  params: QueryParams,
): string {
  if (filter.op === "and" || filter.op === "or") {
    return combineSql(
      filter.op,
      filter.filters.map((f) => filterToSql(f, mapping, params)),
    );
  }
  const clause = filter as FilterClause;
  const column = mapping.columns.get(clause.column);
  if (column === undefined) {
    console.warn(`[filterToSql] unknown column ${clause.column}`);
    return SQL_FALSE;
  }
  switch (clause.op) {
    case "in":
      return inToSql(column, clause.values, params);
    case "=":
    case "!=":
    case ">":
    case ">=":
    case "<":
    case "<=":
      return comparisonToSql(column, clause.op, clause.value, params);
    case "starts":
    case "ends":
    case "contains":
      return patternToSql(column, clause.op, clause.value, params);
    default:
      console.warn(
        `[filterToSql] unsupported filter op ${(clause as { op: string }).op}`,
      );
      return SQL_FALSE;
  }
}

/**
 * The SQL condition for a Vuu filter query (e.g. 'ccy = "EUR"'). Undefined
 * for an empty query, SQL_FALSE for one that doesn't parse, as
 * parseAndCompileFilter does.
 */
export function filterSpecToSql(
  filterSpec: VuuFilter | string | undefined,
  mapping: TableMapping,
  params: QueryParams,
): string | undefined {
  const query =
    typeof filterSpec === "string" ? filterSpec : filterSpec?.filter;
  if (query === undefined || query.trim() === "") return undefined;
  let filter: Filter;
  try {
    filter = parseFilter(query);
  } catch (err) {
    console.warn(`[filterSpecToSql] invalid filter ${query}`, err);
    return SQL_FALSE;
  }
  return filterToSql(filter, mapping, params);
}

/** A visual link filter as a filter AST: column in values */
export const linkFilterToFilter = ({
  column,
  values,
}: {
  column: string;
  values: Iterable<unknown>;
}): Filter => ({
  op: "in",
  column,
  values: Array.from(values) as string[],
});
