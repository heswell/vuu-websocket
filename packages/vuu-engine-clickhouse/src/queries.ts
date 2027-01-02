import type { Filter } from "@vuu-ui/vuu-filter-types";
import type { VuuFilter, VuuSort } from "@vuu-ui/vuu-protocol-types";
import {
  combineSql,
  filterSpecToSql,
  filterToSql,
  linkFilterToFilter,
} from "./filterToSql.ts";
import type { TableMapping } from "./mapping.ts";
import { QueryParams, type Statement } from "./params.ts";
import { projectionSql } from "./projection.ts";
import { orderBySql } from "./sort.ts";

/** Everything that restricts the rows of a viewport, ANDed in this order */
export interface ViewportRestrictions {
  /** permission filter, as a filter AST (PermissionFilter.toFilter) */
  permission?: Filter;
  /** visual link filter: column in values */
  link?: { column: string; values: Iterable<unknown> };
  /** base filter, e.g. a freeze filter */
  baseFilterSpec?: VuuFilter | string;
  /** the client's filter */
  filterSpec?: VuuFilter | string;
}

/** The WHERE condition for a viewport's restrictions, SQL_TRUE when none */
export const whereSql = (
  { permission, link, baseFilterSpec, filterSpec }: ViewportRestrictions,
  mapping: TableMapping,
  params: QueryParams,
): string => {
  const conditions: string[] = [];
  if (permission) conditions.push(filterToSql(permission, mapping, params));
  if (link) {
    conditions.push(filterToSql(linkFilterToFilter(link), mapping, params));
  }
  for (const spec of [baseFilterSpec, filterSpec]) {
    const sql = filterSpecToSql(spec, mapping, params);
    if (sql !== undefined) conditions.push(sql);
  }
  return combineSql("and", conditions);
};

/** SELECT count() for the rows of a viewport */
export const countStatement = (
  restrictions: ViewportRestrictions,
  mapping: TableMapping,
): Statement => {
  const params = new QueryParams();
  const where = whereSql(restrictions, mapping, params);
  return {
    sql: `SELECT count() FROM ${mapping.table} WHERE ${where}`,
    params: params.values,
  };
};

export interface PageRequest extends ViewportRestrictions {
  columns: readonly string[];
  sort?: VuuSort;
  offset: number;
  limit: number;
}

/**
 * SELECT one page of a viewport's rows. Each result row holds the values of
 * columns, in order, followed by the key as a string.
 */
export const pageStatement = (
  { columns, sort, offset, limit, ...restrictions }: PageRequest,
  mapping: TableMapping,
): Statement => {
  if (!Number.isInteger(offset) || offset < 0) {
    throw Error(`[pageStatement] invalid offset ${offset}`);
  }
  if (!Number.isInteger(limit) || limit < 0) {
    throw Error(`[pageStatement] invalid limit ${limit}`);
  }
  const params = new QueryParams();
  const where = whereSql(restrictions, mapping, params);
  const limitParam = params.add(limit, "UInt64");
  const offsetParam = params.add(offset, "UInt64");
  return {
    sql:
      `SELECT ${projectionSql(columns, mapping)} FROM ${mapping.table}` +
      ` WHERE ${where}` +
      ` ORDER BY ${orderBySql(sort, mapping)}` +
      ` LIMIT ${limitParam} OFFSET ${offsetParam}`,
    params: params.values,
  };
};
