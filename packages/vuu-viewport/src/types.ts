import type { RowSource, VuuDataRow } from "@heswell/vuu-table";
import type { PivotColumn, VuuPivot } from "./Pivot.ts";
import type {
  VuuAggregation,
  VuuFilter,
  VuuRange,
  VuuRowDataItemType,
  VuuSort,
} from "@vuu-ui/vuu-protocol-types";

export type RowPredicate = (row: VuuDataRow) => boolean;

/**
 * Shows a viewport's rows as a tree built from a column holding the key of
 * each row's parent. The same shape as VuuTree in @vuu-ui/vuu-protocol-types.
 */
export interface VuuTree {
  /** The column that holds the key of the row's parent. */
  parentColumn: string;
  /**
   * Rows at this depth and above start expanded. Roots are depth 1, so 1
   * expands the roots. Default 0: everything collapsed.
   */
  openDepth?: number;
}

export interface ViewportConfig {
  columns: string[];
  sort: VuuSort;
  filterSpec: VuuFilter;
  groupBy: string[];
  aggregations: VuuAggregation[];
  /**
   * Parent-key tree, exclusive with groupBy and aggregations. In
   * setConfig, an undefined value for any other field leaves it unchanged;
   * tree present with the value undefined removes the tree.
   */
  tree?: VuuTree;
  /**
   * Pivot, which needs groupBy and aggregations. In setConfig, pivot
   * present with the value undefined removes the pivot.
   */
  pivot?: VuuPivot;
}

export interface ViewportOptions<
  R = ViewportRow,
> extends Partial<ViewportConfig> {
  id: string;
  range?: VuuRange;
  permissionFilter?: RowPredicate;
  /**
   * A Vuu filter applied in addition to (not replaced by) the client
   * filterSpec, e.g. a freeze filter or a host-imposed restriction.
   */
  baseFilterSpec?: VuuFilter;
  /**
   * Invoked (at most once between flushes) when table changes have been
   * received that may affect the client. The host should schedule a call
   * to flush(). Hosts are free to choose the batching strategy (microtask,
   * timer, explicit tick).
   */
  onPendingChanges?: () => void;
  /**
   * Builds the rows returned in each ViewportBatch, letting a host create
   * rows in its own output format without an intermediate ViewportRow.
   * Defaults to viewportRowWriter.
   */
  rowWriter?: RowWriter<R>;
  /**
   * Most pivot columns, over all measures. Pivot values past it are left
   * out and isPivotTruncated is true. Default 100.
   */
  maxPivotColumns?: number;
}

export interface ViewportRow {
  rowIndex: number;
  rowKey: string;
  sel: 0 | 1;
  /**
   * Last update time of the underlying table row, taken from the
   * `vuuUpdatedTimestamp` column (epoch millis) if the table has one, else 0.
   * Always 0 for group rows. Not the time the update was published.
   */
  ts: number;
  /**
   * Projected column values. For grouped and tree viewports, data is
   * prefixed by the six tree columns
   * [depth, isExpanded, treeKey, isLeaf, label, childCount]. For a pivot,
   * the pivot columns follow the requested columns.
   */
  data: VuuRowDataItemType[];
}

/**
 * Row metadata passed to RowWriter.create. The engine reuses a single
 * instance, so values must be copied out during the call, not retained.
 */
export interface RowHeader {
  rowIndex: number;
  rowKey: string;
  sel: 0 | 1;
  /** see ViewportRow.ts */
  ts: number;
  // tree columns, meaningful only for grouped and tree viewports. For a
  // parent-key tree, rowKey, treeKey and label are all the table key.
  depth: number;
  isExpanded: boolean;
  treeKey: string;
  isLeaf: boolean;
  label: VuuRowDataItemType;
  childCount: number;
}

/**
 * Creates output rows. For each changed row the engine calls create, then
 * writes column values into values(row), starting at dataOffset. Values are
 * already in protocol form (bigint converted).
 */
export interface RowWriter<R> {
  /** index in values(row) at which the first value is written */
  readonly dataOffset: number;
  /**
   * When true, values for grouped and tree viewports are prefixed by the six tree
   * columns [depth, isExpanded, treeKey, isLeaf, label, childCount], as in
   * ViewportRow.data. When false only column values are written; tree
   * columns are available from the header.
   */
  readonly treeColumnsInData: boolean;
  /** valueCount: the number of values the engine will write */
  create(header: Readonly<RowHeader>, valueCount: number): R;
  values(row: R): unknown[];
}

/** The default RowWriter, produces ViewportRow */
export const viewportRowWriter: RowWriter<ViewportRow> = {
  dataOffset: 0,
  treeColumnsInData: true,
  create: ({ rowIndex, rowKey, sel, ts }, valueCount) => ({
    rowIndex,
    rowKey,
    sel,
    ts,
    data: new Array(valueCount),
  }),
  values: (row) => row.data,
};

/**
 * Changes to be communicated to a client. `rows` only ever includes rows
 * within the current range that have changed since last sent.
 */
export interface ViewportBatch<R = ViewportRow> {
  size: number;
  sizeChanged: boolean;
  rows: R[];
  /**
   * Present when the pivot columns have changed since the last batch: the
   * whole set, empty when the viewport is no longer pivoted. The batch then
   * holds every row in range.
   */
  pivotColumns?: readonly PivotColumn[];
}

export interface LinkFilter {
  column: string;
  values: ReadonlySet<VuuRowDataItemType>;
}

/**
 * The analytics engine behind a single viewport. Implementations must be
 * runtime agnostic - no dependency on browser or server apis.
 */
export interface ViewportEngine<R = ViewportRow> {
  readonly id: string;
  readonly config: Readonly<ViewportConfig>;
  readonly range: VuuRange;
  readonly size: number;
  /**
   * Keys (tree keys when grouped, table keys for a parent-key tree) of
   * selected rows in the viewport. Built on
   * demand, O(size), while select-all is active.
   */
  readonly selectedKeys: ReadonlySet<string>;
  readonly selectedRowCount: number;
  /** true between selectAll() and the next non-additive selection change */
  readonly isSelectAll: boolean;
  readonly table: RowSource;
  /** The pivot columns, after the requested columns in each row. */
  readonly pivotColumns: readonly PivotColumn[];
  /** Whether pivot values were left out because of maxPivotColumns. */
  readonly isPivotTruncated: boolean;

  /** Apply any pending table changes, return changes to send to client. */
  flush(): ViewportBatch<R>;
  /** Full contents of current range, irrespective of what was already sent. */
  getCurrentRange(): ViewportBatch<R>;
  setRange(range: VuuRange): ViewportBatch<R>;
  setConfig(config: Partial<ViewportConfig>): ViewportBatch<R>;
  setPermissionFilter(predicate: RowPredicate | undefined): ViewportBatch<R>;
  setLinkFilter(linkFilter: LinkFilter | undefined): ViewportBatch<R>;
  /**
   * Set the base filter. Composed (AND) with the permission, link and client
   * filters: permission, link, base, client. Undefined or "" clears it.
   */
  setBaseFilter(filterSpec: VuuFilter | undefined): ViewportBatch<R>;
  readonly baseFilterSpec: VuuFilter;

  /** treeKey is the table key when the viewport is a parent-key tree */
  openTreeNode(treeKey: string): ViewportBatch<R>;
  closeTreeNode(treeKey: string): ViewportBatch<R>;

  selectRow(
    rowKey: string,
    preserveExistingSelection: boolean,
  ): ViewportBatch<R>;
  deselectRow(
    rowKey: string,
    preserveExistingSelection: boolean,
  ): ViewportBatch<R>;
  selectRowRange(
    fromRowKey: string,
    toRowKey: string,
    preserveExistingSelection: boolean,
  ): ViewportBatch<R>;
  /**
   * Select every row, including rows that enter the viewport later, until
   * a selection change that does not preserve the existing selection.
   */
  selectAll(): ViewportBatch<R>;
  deselectAll(): ViewportBatch<R>;
  /** distinct values of column across the (source table) rows of selected rows */
  getSelectedValues(column: string): Set<VuuRowDataItemType>;
  /** source table keys of selected rows (leaf rows of selected groups) */
  getSelectedRowKeys(): string[];
  /**
   * Source table keys of the viewport's rows: filtered, in sort order.
   * Grouping doesn't change them. A parent-key tree includes the ancestors
   * of the rows that match its filter.
   */
  getRowKeys(): string[];

  /** distinct values of a column within the filtered rows, for typeahead */
  getUniqueValues(
    column: string,
    startsWith?: string,
    limit?: number,
  ): string[];

  /**
   * table row index at position, -1 if position is a group row or empty.
   * Every row of a parent-key tree is a table row.
   */
  rowIndexAt(position: number): number;

  destroy(): void;
}

/**
 * Factory for viewport engines. This is the point at which an alternative
 * analytics implementation (e.g. DuckDB) can be plugged in.
 */
export interface DataEngine {
  readonly name: string;
  createViewport<R = ViewportRow>(
    table: RowSource,
    options: ViewportOptions<R>,
  ): ViewportEngine<R>;
}
