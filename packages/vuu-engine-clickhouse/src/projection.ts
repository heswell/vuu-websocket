import type { MappedColumn, TableMapping } from "./mapping.ts";

/**
 * SQL that reads a column's value in the form a Vuu row holds it:
 * timestamps as epoch millis (or nanos), scaled decimals as scaled
 * integers, Decimal doubles as Float64, Enums as strings.
 */
export const valueSql = (column: MappedColumn): string => {
  const { kind, storage, sql, scale } = column;
  if (storage === "datetime") {
    return kind === "epochNanos"
      ? `toUnixTimestamp64Nano(toDateTime64(${sql}, 9))`
      : `toUnixTimestamp64Milli(toDateTime64(${sql}, 3))`;
  }
  if (storage === "decimal") {
    return kind === "scaledDecimal"
      ? `toInt64(${sql} * ${10 ** scale})`
      : `toFloat64(${sql})`;
  }
  return sql;
};

/**
 * The select list for a page of rows: the columns, in order, then the key
 * as a string, which becomes the rowKey. Throws for an unknown column, the
 * server validates columns when a viewport is created.
 */
export const projectionSql = (
  columns: readonly string[],
  mapping: TableMapping,
): string => {
  const select = columns.map((name) => {
    const column = mapping.columns.get(name);
    if (column === undefined) {
      throw Error(`[projectionSql] unknown column ${name}`);
    }
    return valueSql(column);
  });
  select.push(`toString(${mapping.key.sql})`);
  return select.join(", ");
};
