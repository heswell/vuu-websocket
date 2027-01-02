import type { TableSchema } from "@heswell/vuu-table";
import type { PivotColumn, VuuPivot, VuuTree } from "@heswell/vuu-viewport";
import { ClientRequestError } from "../net/ClientRequestError";
import { FEATURE_PIVOT } from "../features";

/**
 * Adds the optional pivot to a viewport request or reply. The published
 * protocol types don't have it yet.
 */
export type WithPivot<T> = T & { pivot?: VuuPivot };

/** Adds the pivot columns to a CREATE_VP or CHANGE_VP success reply. */
export type WithPivotColumns<T> = WithPivot<T> & {
  pivotColumns?: readonly PivotColumn[];
};

/** Sent when a viewport's pivot columns change, before the rows that use them. */
export interface VuuViewportPivotColumns {
  type: "VP_PIVOT_COLUMNS";
  viewPortId: string;
  /** The whole set, in column order. */
  pivotColumns: readonly PivotColumn[];
}

/**
 * The pivot of a request, or undefined in a build without the pivot
 * feature, which ignores pivot as Scala Vuu does.
 */
export const requestedPivot = (pivot: VuuPivot | undefined) =>
  FEATURE_PIVOT ? pivot : undefined;

/**
 * Checks a requested pivot against the table and the rest of the viewport
 * config. Throws a ClientRequestError when the pivot can't be built.
 */
export const validatePivot = (
  pivot: VuuPivot | undefined,
  schema: TableSchema,
  groupBy: readonly string[] = [],
  aggregations: readonly unknown[] = [],
  tree?: VuuTree,
) => {
  if (pivot === undefined) return;
  const { pivotBy } = pivot;
  if (!Array.isArray(pivotBy) || pivotBy.length === 0) {
    throw new ClientRequestError("pivot needs at least one pivotBy column");
  }
  if (tree) {
    throw new ClientRequestError("pivot cannot be combined with tree");
  }
  if (groupBy.length === 0) {
    throw new ClientRequestError("pivot needs groupBy");
  }
  if (aggregations.length === 0) {
    throw new ClientRequestError("pivot needs aggregations");
  }
  for (const column of pivotBy) {
    if (!schema.columns.some(({ name }) => name === column)) {
      throw new ClientRequestError(
        `pivotBy column ${column} is not a column of ${schema.table.table}`,
      );
    }
    if (groupBy.includes(column)) {
      throw new ClientRequestError(
        `${column} cannot be both a groupBy and a pivotBy column`,
      );
    }
  }
};
