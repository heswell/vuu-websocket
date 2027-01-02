import type {
  VuuFilter,
  VuuGroupBy,
  VuuRange,
  VuuRowDataItemType,
  VuuSort,
  VuuViewportChangeRequest,
} from "@vuu-ui/vuu-protocol-types";
import { EventEmitter } from "@vuu-ui/vuu-utils";
import type { Table } from "@heswell/vuu-table";
import {
  DEFAULT_MAX_PIVOT_COLUMNS,
  inMemoryDataEngine,
  type DataEngine,
  type PivotColumn,
  type RowPredicate,
  type ViewportBatch,
  type ViewportConfig,
  type ViewportEngine,
} from "@heswell/vuu-viewport";
import { ViewPortDef } from "../api/ViewPortDef";
import { requestedTree, validateTree, type WithTree } from "./ViewportTree";
import {
  requestedPivot,
  validatePivot,
  type WithPivot,
} from "./ViewportPivot";
import { ClientRequestError } from "../net/ClientRequestError";
import { FEATURE_PIVOT } from "../features";
import { Column } from "../api/TableDef";
import { DataTable, isDataTable } from "../core/table/InMemDataTable";
import { ClientSessionId } from "../net/ClientConnectionCreator";
import { VuuUser } from "../core/auths/VuuUser";
import { PublishQueue } from "../util/PublishQueue";
import { isSessionDataTable } from "../core/table/InMemSessionDataTable";
import {
  AllowAllPermissionFilter,
  PermissionFilter,
} from "../core/filter/PermissionFilter";

/** PIVOT_COLUMNS: the pivot columns changed, sent ahead of the rows after it */
export type ViewPortUpdateType = "SIZE" | "ROW" | "PIVOT_COLUMNS";

export interface ViewPortSelection {
  rowKeys: ReadonlySet<string>;
  viewPort: Viewport;
}

export function ViewPortSelection(
  rowKeys: ReadonlySet<string>,
  viewPort: Viewport,
): ViewPortSelection {
  return { rowKeys, viewPort };
}

// TODO this needs some work
export type ViewPortStructuralFields = {
  columns: string[];
  filterSpec: VuuFilter;
  groupBy: VuuGroupBy;
  sort: VuuSort;
};

export type ViewportCreateConfig = Partial<ViewportConfig> & {
  range?: VuuRange;
};

/**
 * An outbound update, queued for the client. ROW updates are created
 * directly by the viewport engine (see the Viewport rowWriter), so this is
 * the only allocation per changed row.
 */
export interface ViewPortUpdate {
  vpRequestId: string;
  vp: Viewport;
  table: Table | null; // null for SIZE update
  index: number;
  vpUpdate: ViewPortUpdateType;
  /** viewport size, SIZE updates only. vpSize is read from vp at send time */
  size: number;
  /** "SIZE" for SIZE updates */
  rowKey: string;
  sel: 0 | 1;
  /** projected row values, empty for SIZE updates */
  data: VuuRowDataItemType[];
  /** PIVOT_COLUMNS updates only */
  pivotColumns?: readonly PivotColumn[];
}
export interface ViewPortRowUpdate extends ViewPortUpdate {
  vpUpdate: "ROW";
}

export const isViewPortRowUpdate = (
  vpu: ViewPortUpdate,
): vpu is ViewPortRowUpdate => vpu.vpUpdate === "ROW";

const NO_DATA: VuuRowDataItemType[] = [];

export const ViewPortUpdate = (
  vpRequestId: string,
  vp: Viewport,
  table: Table | null,
  index: number,
  vpUpdate: ViewPortUpdateType,
  size: number,
  rowKey: string,
  sel: 0 | 1 = 0,
  data: VuuRowDataItemType[] = NO_DATA,
): ViewPortUpdate => ({
  vpRequestId,
  vp,
  table,
  index,
  vpUpdate,
  size,
  rowKey,
  sel,
  data,
});

export interface ViewPortVisualLink {
  childVp: Viewport;
  parentVp: Viewport;
  childColumn: Column;
  parentColumn: Column;
}

/**
 * Restricts the rows of the child viewport to those where childColumn
 * matches the parentColumn value of any row selected in the parent. With
 * no selection in the parent, the child is unrestricted. The link is
 * applied as a filter independent of the child's own client filter.
 */
export class RuntimeViewPortVisualLink implements ViewPortVisualLink {
  constructor(
    public childVp: Viewport,
    public parentVp: Viewport,
    public childColumn: Column,
    public parentColumn: Column,
  ) {
    parentVp.on("row-selection", this.handleSelectionEvent);
    this.handleSelectionEvent();
  }

  remove() {
    this.parentVp.removeListener("row-selection", this.handleSelectionEvent);
    this.childVp.setLinkFilter(undefined);
  }

  private handleSelectionEvent = () => {
    const values = this.parentVp.getSelectedValues(this.parentColumn.name);
    this.childVp.setLinkFilter(
      values.size === 0 ? undefined : { column: this.childColumn.name, values },
    );
  };
}

export const ViewPortVisualLink = (
  childVp: Viewport,
  parentVp: Viewport,
  childColumn: Column,
  parentColumn: Column,
) =>
  new RuntimeViewPortVisualLink(childVp, parentVp, childColumn, parentColumn);

export interface ViewPortRange {
  contains: (i: number) => boolean;
  from: number;
  subtract: (range: ViewPortRange) => ViewPortRange;
  to: number;
}
class ViewPortRangeImpl implements ViewPortRange {
  constructor(
    public from: number,
    public to: number,
  ) {}

  contains(i: number) {
    return i >= this.from && i < this.to;
  }

  subtract(newRange: ViewPortRange) {
    let from = newRange.from;
    let to = newRange.to;

    if (newRange.from > this.from && newRange.from < this.to) {
      from = this.to;
      to = newRange.to;
    }

    if (
      newRange.from < this.from &&
      newRange.to < this.to &&
      newRange.to > this.from
    ) {
      from = newRange.from;
      to = this.from;
    }

    return ViewPortRange(from, to);
  }
}

export const ViewPortRange = (from: number, to: number): ViewPortRange =>
  new ViewPortRangeImpl(from, to);

// ---------------------------------------------------------------------------
// Flush scheduling. Table changes are queued within each viewport engine,
// dirty viewports are flushed together once the current burst of
// (synchronous) table updates has completed. This coalesces many updates to
// the same row and amortises sort/filter maintenance across the burst.
// ---------------------------------------------------------------------------

const dirtyViewports = new Set<Viewport>();
let flushScheduled = false;

const scheduleFlush =
  typeof setImmediate === "function"
    ? (fn: () => void) => setImmediate(fn)
    : (fn: () => void) => setTimeout(fn, 0);

const markDirty = (viewport: Viewport) => {
  dirtyViewports.add(viewport);
  if (!flushScheduled) {
    flushScheduled = true;
    scheduleFlush(flushViewports);
  }
};

/**
 * Flush all viewports with pending changes. Invoked automatically, exposed
 * for tests and for hosts that want deterministic flushing.
 */
export function flushViewports() {
  flushScheduled = false;
  if (dirtyViewports.size === 0) return;
  const viewports = Array.from(dirtyViewports);
  dirtyViewports.clear();
  for (const viewport of viewports) {
    viewport.flush();
  }
}

let defaultDataEngine: DataEngine = inMemoryDataEngine;

/**
 * Replace the analytics engine used for new viewports, e.g. to evaluate an
 * alternative implementation. Existing viewports are unaffected.
 */
export const setDefaultDataEngine = (engine: DataEngine) => {
  defaultDataEngine = engine;
};

export const getDefaultDataEngine = () => defaultDataEngine;

export type ViewportEvents = {
  "row-selection": () => void;
};

const NO_SIZE = -1;

const pivotTooWide = () =>
  `pivot has more than ${DEFAULT_MAX_PIVOT_COLUMNS} columns`;

export class Viewport extends EventEmitter<ViewportEvents> {
  #clientSessionId: ClientSessionId;
  #enabled: boolean = true;
  #engine: ViewportEngine<ViewPortUpdate>;
  #id: string;
  #outboundQ: PublishQueue<ViewPortUpdate>;
  #permissionFilter: PermissionFilter | undefined;
  #permissionPredicate: RowPredicate | undefined;
  #requestId: string = "";
  #table: DataTable;
  #user: VuuUser;
  #viewPortDef: ViewPortDef;
  #viewPortVisualLink?: RuntimeViewPortVisualLink;
  /** the pivot columns the client has, from a reply or VP_PIVOT_COLUMNS */
  #announcedPivotColumns: readonly PivotColumn[];

  constructor(
    id: string,
    user: VuuUser,
    clientSessionId: ClientSessionId,
    outboundQ: PublishQueue<ViewPortUpdate>,
    _structuralFields: ViewPortStructuralFields,
    range: VuuRange,
    table: DataTable,
    config: ViewportCreateConfig,
    // in scala, this is passed with config as 'structural'
    viewPortDef: ViewPortDef,
    dataEngine: DataEngine = defaultDataEngine,
  ) {
    super();
    this.#id = id;
    this.#user = user;
    this.#clientSessionId = clientSessionId;
    this.#outboundQ = outboundQ;
    this.#viewPortDef = viewPortDef;
    this.#table = table;
    const tree = requestedTree(config.tree);
    validateTree(tree, table.schema, config.groupBy, config.aggregations);
    const pivot = requestedPivot(config.pivot);
    validatePivot(
      pivot,
      table.schema,
      config.groupBy,
      config.aggregations,
      tree,
    );
    const engineTable = table as unknown as Table;
    this.#engine = dataEngine.createViewport(engineTable, {
      id,
      aggregations: config.aggregations,
      columns: this.expandColumns(config.columns),
      filterSpec: config.filterSpec,
      groupBy: config.groupBy,
      sort: config.sort,
      tree,
      pivot,
      range: config.range ?? range,
      onPendingChanges: () => markDirty(this),
      rowWriter: {
        dataOffset: 0,
        treeColumnsInData: true,
        create: ({ rowIndex, rowKey, sel }, valueCount) =>
          ViewPortUpdate(
            this.#requestId,
            this,
            engineTable,
            rowIndex,
            "ROW",
            NO_SIZE,
            rowKey,
            sel,
            new Array(valueCount),
          ),
        values: (update) => update.data,
      },
    });
    if (pivot && this.#engine.isPivotTruncated) {
      this.#engine.destroy();
      throw new ClientRequestError(pivotTooWide());
    }
    // the CREATE_VP reply carries the pivot columns
    this.#announcedPivotColumns = this.#engine.pivotColumns;
  }

  /** The pivot columns, after the requested columns in each row. */
  get pivotColumns() {
    return this.#engine.pivotColumns;
  }

  private expandColumns(columns?: string[]) {
    if (columns && columns.length === 1 && columns[0] === "*") {
      return this.#table.schema.columns.map((c) => c.name);
    }
    return columns;
  }

  get id() {
    return this.#id;
  }

  get engine() {
    return this.#engine;
  }

  get table() {
    return this.#table;
  }

  get columns() {
    return this.#engine.config.columns;
  }

  get config() {
    return this.#engine.config;
  }

  get range() {
    return this.#engine.range;
  }

  get size() {
    return this.#engine.size;
  }

  get enabled() {
    return this.#enabled;
  }

  set enabled(enabled: boolean) {
    const wasEnabled = this.#enabled;
    this.#enabled = enabled;
    if (enabled && !wasEnabled) {
      // changes were not published whilst disabled, resend everything
      this.postDataForCurrentRange();
    }
  }

  get user() {
    return this.#user;
  }

  get permissionFilter() {
    return this.#permissionFilter;
  }

  set permissionFilter(permissionFilter: PermissionFilter | undefined) {
    this.#permissionFilter = permissionFilter;
    this.#permissionPredicate =
      permissionFilter === undefined ||
      permissionFilter === AllowAllPermissionFilter
        ? undefined
        : permissionFilter.createPredicate(this.#table.columnMap);
    this.post(this.#engine.setPermissionFilter(this.#permissionPredicate));
  }

  /**
   * false if key identifies a table row hidden by the permission filter. When
   * grouped, keys that are not table row keys are treated as tree keys, group
   * nodes only ever contain permitted rows.
   */
  isRowKeyPermitted(key: string) {
    const predicate = this.#permissionPredicate;
    if (predicate === undefined) return true;
    const row = this.#table.getRowAtKey(key, false);
    return row === undefined ? this.hasGroupBy : predicate(row);
  }

  get dataTable() {
    if (isDataTable(this.#table) || isSessionDataTable(this.#table)) {
      return this.#table;
    } else {
      throw Error(`[Viewport] table is not a DataTable`);
    }
  }

  get sessionId() {
    return this.#clientSessionId.sessionId;
  }

  get requestId() {
    return this.#requestId;
  }

  set requestId(requestId: string) {
    this.#requestId = requestId;
  }

  get viewPortDef() {
    return this.#viewPortDef;
  }

  get hasGroupBy() {
    return this.#engine.config.groupBy.length > 0;
  }

  /**
   * Keys of selected table rows. When grouped, a selected group row
   * contributes all of its leaf rows.
   */
  /**
   * Keys of the viewport's rows: filtered, in sort order, as Scala Vuu's
   * getKeys.
   */
  get rowKeys(): string[] {
    return this.#engine.getRowKeys();
  }

  get selectedKeys(): ReadonlySet<string> {
    const keys = this.hasGroupBy
      ? new Set(this.#engine.getSelectedRowKeys())
      : this.#engine.selectedKeys;
    const predicate = this.#permissionPredicate;
    if (predicate === undefined) return keys;
    // a selected row may since have been hidden by the permission filter
    const permittedKeys = new Set<string>();
    for (const key of keys) {
      const row = this.#table.getRowAtKey(key, false);
      if (row !== undefined && predicate(row)) permittedKeys.add(key);
    }
    return permittedKeys;
  }

  get selectedRowCount() {
    return this.#engine.selectedRowCount;
  }

  get visualLink() {
    return this.#viewPortVisualLink;
  }

  /** Apply queued table changes and publish resulting row updates */
  flush() {
    const batch = this.#engine.flush();
    this.post(batch);
    return batch;
  }

  getDataForCurrentRange() {
    return this.#engine.getCurrentRange();
  }

  postDataForCurrentRange() {
    this.post(this.#engine.getCurrentRange(), true);
  }

  setRange(range: VuuRange) {
    return this.post(this.#engine.setRange(range));
  }

  /**
   * A change request carries the whole config, so a request without tree
   * makes the viewport flat, one without pivot unpivots it. The
   * CHANGE_VP reply carries the pivot columns.
   */
  changeViewport({
    aggregations,
    columns,
    filterSpec,
    groupBy,
    sort,
    tree: requestedTreeConfig,
    pivot: requestedPivotConfig,
  }: WithPivot<
    WithTree<Partial<Omit<VuuViewportChangeRequest, "viewPortId" | "type">>>
  >) {
    const tree = requestedTree(requestedTreeConfig);
    validateTree(tree, this.#table.schema, groupBy, aggregations);
    const pivot = requestedPivot(requestedPivotConfig);
    validatePivot(pivot, this.#table.schema, groupBy, aggregations, tree);
    const previous = this.#engine.config;
    const batch = this.#engine.setConfig({
      aggregations,
      columns: this.expandColumns(columns),
      filterSpec,
      groupBy,
      sort,
      tree,
      pivot,
    });
    if (pivot && this.#engine.isPivotTruncated) {
      // the client keeps its viewport as it was
      this.post(this.#engine.setConfig({ ...previous }));
      throw new ClientRequestError(pivotTooWide());
    }
    if (batch.pivotColumns) this.#announcedPivotColumns = batch.pivotColumns;
    return this.post(batch);
  }

  openTreeNode(treeKey: string) {
    return this.post(this.#engine.openTreeNode(treeKey));
  }

  closeTreeNode(treeKey: string) {
    return this.post(this.#engine.closeTreeNode(treeKey));
  }

  selectRow(rowKey: string, preserveExistingSelection: boolean) {
    if (!this.isRowKeyPermitted(rowKey)) {
      // rows hidden by the permission filter cannot be selected
      return { ...this.flush(), selectedRowCount: this.selectedRowCount };
    }
    return this.selectionChanged(
      this.#engine.selectRow(rowKey, preserveExistingSelection),
    );
  }

  deselectRow(rowKey: string, preserveExistingSelection: boolean) {
    return this.selectionChanged(
      this.#engine.deselectRow(rowKey, preserveExistingSelection),
    );
  }

  selectAll() {
    return this.selectionChanged(this.#engine.selectAll());
  }

  deselectAll() {
    return this.selectionChanged(this.#engine.deselectAll());
  }

  selectRowRange(
    fromRowKey: string,
    toRowKey: string,
    preserveExistingSelection: boolean,
  ) {
    return this.selectionChanged(
      this.#engine.selectRowRange(
        fromRowKey,
        toRowKey,
        preserveExistingSelection,
      ),
    );
  }

  private selectionChanged(batch: ViewportBatch<ViewPortUpdate>) {
    this.post(batch);
    this.emit("row-selection");
    return { ...batch, selectedRowCount: this.selectedRowCount };
  }

  /** distinct values of column across the table rows selected in this viewport */
  getSelectedValues(column: string) {
    return this.#engine.getSelectedValues(column);
  }

  getUniqueValues(column: string, startsWith?: string, limit?: number) {
    return this.#engine.getUniqueValues(column, startsWith, limit);
  }

  setLinkFilter(linkFilter: Parameters<ViewportEngine["setLinkFilter"]>[0]) {
    return this.post(this.#engine.setLinkFilter(linkFilter));
  }

  get baseFilterSpec() {
    return this.#engine.baseFilterSpec;
  }

  /** A filter composed with, rather than replaced by, the client filter. */
  setBaseFilter(filterSpec: VuuFilter | undefined) {
    return this.post(this.#engine.setBaseFilter(filterSpec));
  }

  setVisualLink(link: RuntimeViewPortVisualLink) {
    if (this.#viewPortVisualLink) {
      this.#viewPortVisualLink.remove();
    }
    this.#viewPortVisualLink = link;
  }

  removeVisualLink() {
    if (this.#viewPortVisualLink) {
      this.#viewPortVisualLink.remove();
      this.#viewPortVisualLink = undefined;
    } else {
      throw Error(`[Viewport] removeVisualLink - no visual link in place`);
    }
  }

  destroy() {
    dirtyViewports.delete(this);
    if (this.#viewPortVisualLink) {
      this.#viewPortVisualLink.remove();
      this.#viewPortVisualLink = undefined;
    }
    this.#engine.destroy();
    this.removeAllListeners();
  }

  /** rows in the batch are ViewPortUpdates, created by the rowWriter */
  private post(batch: ViewportBatch<ViewPortUpdate>, forceSizeMessage = false) {
    if (!this.#enabled) {
      return batch;
    }
    const { rows, size, sizeChanged } = batch;
    const outboundQ = this.#outboundQ;

    // a full resend also catches up a change made while disabled
    const pivotColumns =
      batch.pivotColumns ??
      (forceSizeMessage ? this.#engine.pivotColumns : undefined);
    if (
      FEATURE_PIVOT &&
      pivotColumns &&
      pivotColumns !== this.#announcedPivotColumns
    ) {
      this.#announcedPivotColumns = pivotColumns;
      // queued rows have the old columns; the batch resends every row
      outboundQ.discardViewport(this);
      const update = ViewPortUpdate(
        this.#requestId,
        this,
        null,
        NO_SIZE,
        "PIVOT_COLUMNS",
        NO_SIZE,
        "PIVOT_COLUMNS",
      );
      update.pivotColumns = pivotColumns;
      outboundQ.pushHighPriority(update);
    }

    if (sizeChanged || forceSizeMessage) {
      outboundQ.pushHighPriority(
        ViewPortUpdate(
          this.#requestId,
          this,
          null,
          NO_SIZE,
          "SIZE",
          size,
          "SIZE",
        ),
      );
    }

    for (let i = 0; i < rows.length; i++) {
      outboundQ.pushHighPriority(rows[i]);
    }
    return batch;
  }
}
