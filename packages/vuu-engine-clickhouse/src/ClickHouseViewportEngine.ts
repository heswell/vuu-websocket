import type { RowSource } from "@heswell/vuu-table";
import {
  viewportRowWriter,
  type DataEngine,
  type LinkFilter,
  type RowHeader,
  type RowPredicate,
  type RowWriter,
  type ViewportBatch,
  type ViewportConfig,
  type ViewportEngine,
  type ViewportOptions,
  type ViewportRow,
} from "@heswell/vuu-viewport";
import type { Filter } from "@vuu-ui/vuu-filter-types";
import type {
  VuuFilter,
  VuuRange,
  VuuRowDataItemType,
  VuuSort,
} from "@vuu-ui/vuu-protocol-types";
import { isAbortError, type SqlBackend } from "./backend.ts";
import { decoderFor, type CellValue, type Decoder } from "./decode.ts";
import type { TableMapping } from "./mapping.ts";
import {
  countStatement,
  pageStatement,
  type ViewportRestrictions,
} from "./queries.ts";

const TS_COLUMN = "vuuUpdatedTimestamp";
const EMPTY_FILTER: VuuFilter = { filter: "" };
const EMPTY_SORT: VuuSort = { sortDefs: [] };
const NULL_RANGE: VuuRange = { from: 0, to: 0 };

export const DEFAULT_PREFETCH = 100;
export const DEFAULT_REFRESH_RATE_MS = 1000;
export const MIN_RETRY_MS = 1000;
export const MAX_RETRY_MS = 30_000;

/** Time source for the engine, replaced in tests */
export interface EngineTimers {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const systemTimers: EngineTimers = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Settings shared by the viewports of one virtualized table */
export interface ClickHouseEngineSettings {
  /** rows fetched either side of the range, default 100 */
  prefetch?: number;
  /** how often the window is refetched, default 1000; 0 disables refresh */
  refreshRateMs?: number;
  /** called when a fetch fails, with the number of failures in a row */
  onFetchError?: (err: unknown, consecutiveFailures: number) => void;
  timers?: EngineTimers;
}

export interface ClickHouseViewportOptions<R = ViewportRow>
  extends ViewportOptions<R>, ClickHouseEngineSettings {
  /** the permission filter as a filter AST, applied in the SQL */
  permission?: Filter;
}

/** The rows held for one generation: positions [from, from + keys.length) */
interface Window {
  readonly generation: number;
  readonly from: number;
  readonly keys: readonly string[];
  /** values in the order of columns, in protocol form */
  readonly values: readonly (readonly CellValue[])[];
  readonly ts: readonly number[];
  readonly columns: readonly string[];
  /** key → position in keys, built on demand */
  positions?: Map<string, number>;
}

interface FetchResult {
  window: Window;
  size: number;
}

interface InFlight {
  readonly generation: number;
  readonly controller: AbortController;
}

/** The values of a selected row, captured when it was selected (§10.1) */
interface CapturedRow {
  columns: readonly string[];
  values: readonly CellValue[] | undefined;
}

const sameValues = (
  a: readonly unknown[] | undefined,
  b: readonly unknown[],
) => {
  if (a === b) return true;
  if (a === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

const sameSort = (a: VuuSort, b: VuuSort) =>
  a.sortDefs.length === b.sortDefs.length &&
  a.sortDefs.every(
    (def, i) =>
      def.column === b.sortDefs[i].column &&
      def.sortType === b.sortDefs[i].sortType,
  );

const sameColumns = (a: readonly string[], b: readonly string[]) =>
  sameValues(a, b);

const positionOf = (window: Window, key: string) => {
  if (window.positions === undefined) {
    const positions = new Map<string, number>();
    window.keys.forEach((k, i) => positions.set(k, i));
    window.positions = positions;
  }
  return window.positions.get(key) ?? -1;
};

/**
 * A viewport over a virtualized ClickHouse table. It holds one window of
 * rows around the client's range and fetches a new one when the range
 * leaves it, when the query changes, or on refresh. The ViewportEngine
 * methods stay synchronous: they answer from the window and let a fetch
 * deliver the rest, through onPendingChanges and flush (§6).
 */
export class ClickHouseViewportEngine<
  R = ViewportRow,
> implements ViewportEngine<R> {
  readonly id: string;
  readonly table: RowSource;
  onSelectionChange?: () => void;

  readonly #backend: SqlBackend;
  readonly #mapping: TableMapping;
  readonly #prefetch: number;
  readonly #refreshRateMs: number;
  readonly #timers: EngineTimers;
  readonly #onFetchError: ClickHouseEngineSettings["onFetchError"];
  #onPendingChanges: (() => void) | undefined;
  #notified = false;

  #config: ViewportConfig;
  #range: VuuRange;
  #baseFilterSpec: VuuFilter;
  #permission: Filter | undefined;
  /** a permission predicate that cannot be pushed down: show no rows */
  #failClosed = false;
  #link: LinkFilter | undefined;

  // projection of the current generation
  #fetchColumns: string[] = [];
  #decoders: Decoder[] = [];
  /** output column → index in a fetched row, -1 for an unknown column */
  #bindings: number[] = [];
  #tsIndex = -1;

  #generation = 0;
  #window: Window | undefined;
  #size = 0;
  #pending: FetchResult | undefined;
  #countGeneration = -1;
  #countAt = Number.NEGATIVE_INFINITY;

  #inFlight: InFlight | undefined;
  #dirtyAfterFlight = false;
  #fetchScheduled = false;
  #forceCount = false;

  #enabled = true;
  #destroyed = false;
  #refreshTimer: unknown;
  #retryTimer: unknown;
  #failures = 0;

  #selected = new Map<string, CapturedRow>();

  // client snapshot
  #sentKey: (string | undefined)[] = [];
  #sentValues: (readonly CellValue[] | undefined)[] = [];
  #sentSel: number[] = [];
  #sentSize = -1;

  #writer: RowWriter<R>;
  #header: RowHeader = {
    rowIndex: 0,
    rowKey: "",
    sel: 0,
    ts: 0,
    depth: 0,
    isExpanded: false,
    treeKey: "",
    isLeaf: true,
    label: "",
    childCount: 0,
  };

  constructor(
    backend: SqlBackend,
    mapping: TableMapping,
    table: RowSource,
    {
      id,
      columns = [],
      sort = EMPTY_SORT,
      filterSpec = EMPTY_FILTER,
      groupBy = [],
      aggregations = [],
      tree,
      range = NULL_RANGE,
      permissionFilter,
      permission,
      baseFilterSpec = EMPTY_FILTER,
      onPendingChanges,
      rowWriter,
      prefetch = DEFAULT_PREFETCH,
      refreshRateMs = DEFAULT_REFRESH_RATE_MS,
      onFetchError,
      timers = systemTimers,
    }: ClickHouseViewportOptions<R>,
  ) {
    this.id = id;
    this.table = table;
    this.#backend = backend;
    this.#mapping = mapping;
    this.#prefetch = Math.max(0, Math.floor(prefetch));
    this.#refreshRateMs = refreshRateMs;
    this.#timers = timers;
    this.#onFetchError = onFetchError;
    this.#onPendingChanges = onPendingChanges;
    this.#writer = rowWriter ?? (viewportRowWriter as unknown as RowWriter<R>);
    this.warnUnsupported(groupBy, aggregations, tree);
    this.#config = {
      columns,
      sort,
      filterSpec,
      groupBy: [],
      aggregations: [],
    };
    this.#range = { from: range.from, to: range.to };
    this.#baseFilterSpec = baseFilterSpec;
    this.#permission = permission;
    if (permissionFilter) this.failClosed();
    this.bindColumns();
    this.resetSnapshot();
    this.scheduleFetch();
    this.scheduleRefresh();
  }

  get config(): Readonly<ViewportConfig> {
    return this.#config;
  }

  get range() {
    return this.#range;
  }

  get size() {
    return this.#size;
  }

  get baseFilterSpec(): VuuFilter {
    return this.#baseFilterSpec;
  }

  get linkFilter() {
    return this.#link;
  }

  get selectedKeys(): ReadonlySet<string> {
    return new Set(this.#selected.keys());
  }

  get selectedRowCount() {
    return this.#selected.size;
  }

  get isSelectAll() {
    return false;
  }

  /** the generation of the current query, for tests and tracing */
  get generation() {
    return this.#generation;
  }

  /** a fetch is running */
  get isFetching() {
    return this.#inFlight !== undefined;
  }

  get enabled() {
    return this.#enabled;
  }

  /**
   * A disabled viewport (DISABLE_VP) stops refreshing. Re-enabling
   * refreshes at once.
   */
  setEnabled(enabled: boolean) {
    if (enabled === this.#enabled) return;
    this.#enabled = enabled;
    if (enabled) {
      this.#forceCount = true;
      this.scheduleFetch();
    }
  }

  destroy() {
    this.#destroyed = true;
    this.#timers.clearTimeout(this.#refreshTimer);
    this.#timers.clearTimeout(this.#retryTimer);
    this.#inFlight?.controller.abort();
    this.#inFlight = undefined;
    this.#pending = undefined;
    this.#onPendingChanges = undefined;
    this.onSelectionChange = undefined;
  }

  flush(): ViewportBatch<R> {
    this.applyPending();
    return this.collect();
  }

  getCurrentRange(): ViewportBatch<R> {
    this.applyPending();
    this.resetSnapshot();
    return this.collect(true);
  }

  setRange(range: VuuRange): ViewportBatch<R> {
    this.applyPending();
    const { from, to } = this.#range;
    if (range.from !== from || range.to !== to) {
      const len = Math.max(0, range.to - range.from);
      const sentKey = new Array<string | undefined>(len);
      const sentValues = new Array<readonly CellValue[] | undefined>(len);
      const sentSel = new Array<number>(len).fill(-1);
      const overlapFrom = Math.max(from, range.from);
      const overlapTo = Math.min(to, range.to);
      for (let pos = overlapFrom; pos < overlapTo; pos++) {
        sentKey[pos - range.from] = this.#sentKey[pos - from];
        sentValues[pos - range.from] = this.#sentValues[pos - from];
        sentSel[pos - range.from] = this.#sentSel[pos - from];
      }
      this.#sentKey = sentKey;
      this.#sentValues = sentValues;
      this.#sentSel = sentSel;
      this.#range = { from: range.from, to: range.to };
      if (this.needsFetch()) this.scheduleFetch();
    }
    return this.collect();
  }

  setConfig(config: Partial<ViewportConfig>): ViewportBatch<R> {
    this.applyPending();
    const current = this.#config;
    this.warnUnsupported(config.groupBy, config.aggregations, config.tree);
    const next: ViewportConfig = {
      columns: config.columns ?? current.columns,
      sort: config.sort ?? current.sort,
      filterSpec: config.filterSpec ?? current.filterSpec,
      groupBy: [],
      aggregations: [],
    };
    this.#config = next;
    const columnsChanged = !sameColumns(next.columns, current.columns);
    if (
      columnsChanged ||
      !sameSort(next.sort, current.sort) ||
      next.filterSpec.filter !== current.filterSpec.filter
    ) {
      if (columnsChanged) this.bindColumns();
      this.newGeneration();
    }
    return this.collect();
  }

  /**
   * A predicate cannot be translated to SQL, so any permission predicate
   * fails closed: the viewport shows no rows. Use setPermissionFilterSpec.
   */
  setPermissionFilter(predicate: RowPredicate | undefined) {
    this.applyPending();
    if (predicate) {
      if (!this.#failClosed) {
        this.failClosed();
        this.newGeneration();
      }
    } else if (this.#failClosed) {
      this.#failClosed = false;
      this.newGeneration();
    }
    return this.collect();
  }

  /** The permission filter as a filter AST, undefined for none */
  setPermissionFilterSpec(filter: Filter | undefined) {
    this.applyPending();
    this.#permission = filter;
    this.#failClosed = false;
    this.newGeneration();
    return this.collect();
  }

  setLinkFilter(linkFilter: LinkFilter | undefined) {
    this.applyPending();
    this.#link = linkFilter;
    this.newGeneration();
    return this.collect();
  }

  setBaseFilter(filterSpec: VuuFilter = EMPTY_FILTER) {
    this.applyPending();
    const changed = filterSpec.filter !== this.#baseFilterSpec.filter;
    this.#baseFilterSpec = filterSpec;
    if (changed) this.newGeneration();
    return this.collect();
  }

  openTreeNode(_treeKey: string) {
    return this.flush();
  }

  closeTreeNode(_treeKey: string) {
    return this.flush();
  }

  selectRow(rowKey: string, preserveExistingSelection: boolean) {
    this.applyPending();
    if (!preserveExistingSelection) this.#selected.clear();
    this.capture(rowKey);
    this.onSelectionChange?.();
    return this.collect();
  }

  deselectRow(rowKey: string, preserveExistingSelection: boolean) {
    this.applyPending();
    if (preserveExistingSelection) {
      this.#selected.delete(rowKey);
    } else {
      this.#selected.clear();
    }
    this.onSelectionChange?.();
    return this.collect();
  }

  /**
   * Selects the rows between two keys held in the window. A span wider than
   * the window selects only its ends, until step 7 fetches the keys between.
   */
  selectRowRange(
    fromRowKey: string,
    toRowKey: string,
    preserveExistingSelection: boolean,
  ) {
    this.applyPending();
    if (!preserveExistingSelection) this.#selected.clear();
    const window = this.currentWindow();
    let fromPos = window ? positionOf(window, fromRowKey) : -1;
    let toPos = window ? positionOf(window, toRowKey) : -1;
    if (window && fromPos !== -1 && toPos !== -1) {
      if (fromPos > toPos) [fromPos, toPos] = [toPos, fromPos];
      for (let i = fromPos; i <= toPos; i++) this.capture(window.keys[i]);
    } else {
      console.warn(
        `[ClickHouseViewportEngine] ${this.id} selectRowRange beyond the fetched window selects only its ends`,
      );
      this.capture(fromRowKey);
      this.capture(toRowKey);
    }
    this.onSelectionChange?.();
    return this.collect();
  }

  /** Not supported for a virtualized table (§10.2): leaves the selection as it is */
  selectAll() {
    console.warn(
      `[ClickHouseViewportEngine] ${this.id} select all is not supported`,
    );
    return this.flush();
  }

  deselectAll() {
    return this.deselectRow("", false);
  }

  /** From the values captured when each row was selected (§10.1) */
  getSelectedValues(column: string) {
    const values = new Set<VuuRowDataItemType>();
    for (const { columns, values: rowValues } of this.#selected.values()) {
      const idx = columns.indexOf(column);
      if (rowValues !== undefined && idx !== -1) {
        values.add(rowValues[idx] as VuuRowDataItemType);
      }
    }
    return values;
  }

  getSelectedRowKeys(): string[] {
    return Array.from(this.#selected.keys());
  }

  /** Only the keys of the fetched window: the viewport's rows are remote */
  getRowKeys(): string[] {
    this.applyPending();
    console.warn(
      `[ClickHouseViewportEngine] ${this.id} getRowKeys returns only the fetched window`,
    );
    return Array.from(this.currentWindow()?.keys ?? []);
  }

  /** Distinct values within the fetched window, the synchronous fallback (§11) */
  getUniqueValues(column: string, startsWith?: string, limit = 10) {
    this.applyPending();
    const window = this.currentWindow();
    const idx = window ? window.columns.indexOf(column) : -1;
    if (window === undefined || idx === -1) return [];
    const pattern = startsWith?.toLowerCase();
    const values = new Set<string>();
    for (const row of window.values) {
      const value = row[idx];
      if (value === null || value === undefined) continue;
      const str = String(value);
      if (pattern === undefined || str.toLowerCase().startsWith(pattern)) {
        values.add(str);
      }
    }
    return Array.from(values).sort().slice(0, limit);
  }

  /** There are no table rows: always -1 */
  rowIndexAt(_position: number) {
    return -1;
  }

  // ---------------------------------------------------------------------

  private warnUnsupported(
    groupBy?: readonly string[],
    aggregations?: readonly unknown[],
    tree?: unknown,
  ) {
    if ((groupBy?.length ?? 0) > 0 || (aggregations?.length ?? 0) > 0 || tree) {
      console.warn(
        `[ClickHouseViewportEngine] ${this.id} groupBy, aggregations and tree are not supported, ignored`,
      );
    }
  }

  private failClosed() {
    this.#failClosed = true;
    console.error(
      `[ClickHouseViewportEngine] ${this.id} a permission predicate on ${this.#mapping.table} cannot be applied in SQL, the viewport shows no rows`,
    );
  }

  private bindColumns() {
    const { columns } = this.#config;
    const mapping = this.#mapping;
    const fetchColumns: string[] = [];
    const bindings: number[] = [];
    for (const name of columns) {
      if (mapping.columns.has(name)) {
        let idx = fetchColumns.indexOf(name);
        if (idx === -1) idx = fetchColumns.push(name) - 1;
        bindings.push(idx);
      } else {
        console.warn(
          `[ClickHouseViewportEngine] ${this.id} unknown column ${name}`,
        );
        bindings.push(-1);
      }
    }
    let tsIndex = -1;
    if (mapping.columns.has(TS_COLUMN)) {
      tsIndex = fetchColumns.indexOf(TS_COLUMN);
      if (tsIndex === -1) tsIndex = fetchColumns.push(TS_COLUMN) - 1;
    }
    this.#fetchColumns = fetchColumns;
    this.#bindings = bindings;
    this.#tsIndex = tsIndex;
    this.#decoders = fetchColumns.map((name) =>
      decoderFor(mapping.columns.get(name)!),
    );
  }

  private restrictions(): ViewportRestrictions {
    return {
      permission: this.#permission,
      link: this.#link,
      baseFilterSpec: this.#baseFilterSpec,
      filterSpec: this.#config.filterSpec,
    };
  }

  /** The query changed: what is held no longer describes it */
  private newGeneration() {
    this.#generation += 1;
    this.#pending = undefined;
    this.#dirtyAfterFlight = false;
    this.#inFlight?.controller.abort();
    this.#inFlight = undefined;
    this.#timers.clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#failures = 0;
    this.scheduleFetch();
  }

  /** the window, if it belongs to the current generation */
  private currentWindow() {
    const window = this.#window;
    return window?.generation === this.#generation ? window : undefined;
  }

  /** The range is not inside the window, or is close to an edge that has more rows */
  private needsFetch() {
    const window = this.#pending?.window ?? this.currentWindow();
    if (window === undefined || window.generation !== this.#generation) {
      return true;
    }
    const size = this.#pending?.size ?? this.#size;
    const { from, to } = this.#range;
    const end = Math.min(to, size);
    const lo = window.from;
    const hi = window.from + window.keys.length;
    if (from < lo || end > hi) return true;
    const margin = this.#prefetch / 2;
    if (lo > 0 && from - lo < margin) return true;
    if (hi < size && hi - to < margin) return true;
    return false;
  }

  /** Coalesces the triggers of one tick into one fetch */
  private scheduleFetch() {
    if (this.#fetchScheduled || this.#destroyed) return;
    this.#fetchScheduled = true;
    queueMicrotask(() => {
      this.#fetchScheduled = false;
      this.startFetch();
    });
  }

  private scheduleRefresh() {
    const rate = this.#refreshRateMs;
    if (rate <= 0 || this.#destroyed) return;
    // aligned to a shared tick, so the viewports of a table refresh together
    const delay = rate - (this.#timers.now() % rate);
    this.#refreshTimer = this.#timers.setTimeout(() => {
      this.#refreshTimer = undefined;
      if (
        this.#enabled &&
        this.#inFlight === undefined &&
        this.#retryTimer === undefined
      ) {
        this.#forceCount = true;
        this.startFetch();
      }
      this.scheduleRefresh();
    }, delay);
  }

  private startFetch() {
    if (this.#destroyed) return;
    const generation = this.#generation;
    if (this.#inFlight) {
      // at most one fetch in flight: fetch again when it settles
      this.#dirtyAfterFlight = true;
      return;
    }
    if (this.#failClosed) {
      this.deliver(generation, {
        window: {
          generation,
          from: 0,
          keys: [],
          values: [],
          ts: [],
          columns: this.#config.columns,
        },
        size: 0,
      });
      return;
    }

    const { from, to } = this.#range;
    const prefetch = this.#prefetch;
    const offset = Math.max(0, from - prefetch);
    const limit = Math.max(0, to - from) + 2 * prefetch;
    const now = this.#timers.now();
    const needCount =
      this.#forceCount ||
      this.#countGeneration !== generation ||
      now - this.#countAt >= this.#refreshRateMs;
    this.#forceCount = false;

    const restrictions = this.restrictions();
    const columns = this.#config.columns;
    const fetchColumns = this.#fetchColumns;
    const decoders = this.#decoders;
    const bindings = this.#bindings;
    const tsIndex = this.#tsIndex;
    const mapping = this.#mapping;
    const controller = new AbortController();
    const { signal } = controller;
    const tag = `vp-${this.id}-g${generation}`;
    this.#inFlight = { generation, controller };

    const count = needCount
      ? this.#backend.query<[unknown]>(countStatement(restrictions, mapping), {
          signal,
          tag: `${tag}-count`,
        })
      : undefined;
    const page = this.#backend.query(
      pageStatement(
        {
          ...restrictions,
          columns: fetchColumns,
          sort: this.#config.sort,
          offset,
          limit,
        },
        mapping,
      ),
      { signal, tag: `${tag}-page` },
    );

    Promise.all([count, page]).then(
      ([countRows, pageRows]) => {
        if (this.#inFlight?.controller === controller)
          this.#inFlight = undefined;
        if (this.#destroyed || generation !== this.#generation) return;
        const keys: string[] = new Array(pageRows.length);
        const values: CellValue[][] = new Array(pageRows.length);
        const ts: number[] = new Array(pageRows.length);
        const keyIdx = fetchColumns.length;
        for (let i = 0; i < pageRows.length; i++) {
          const raw = pageRows[i];
          keys[i] = String(raw[keyIdx]);
          const decoded = fetchColumns.map((_, c) => decoders[c](raw[c]));
          values[i] = bindings.map((b) => (b === -1 ? null : decoded[b]));
          const t = tsIndex === -1 ? 0 : decoded[tsIndex];
          ts[i] = typeof t === "number" ? t : Number(t ?? 0);
        }
        let size = this.#pending?.size ?? this.#size;
        if (countRows) {
          size = Number(countRows[0]?.[0] ?? 0);
          this.#countGeneration = generation;
          this.#countAt = now;
        }
        this.#failures = 0;
        this.deliver(generation, {
          window: { generation, from: offset, keys, values, ts, columns },
          size,
        });
        if (this.#dirtyAfterFlight) {
          this.#dirtyAfterFlight = false;
          if (this.needsFetch()) this.startFetch();
        }
      },
      (err: unknown) => {
        if (this.#inFlight?.controller === controller)
          this.#inFlight = undefined;
        if (this.#destroyed || generation !== this.#generation) return;
        if (isAbortError(err)) return;
        // the other statement of the pair may still be running
        controller.abort();
        this.#failures += 1;
        this.#dirtyAfterFlight = false;
        console.error(
          `[ClickHouseViewportEngine] ${this.id} fetch failed (${this.#failures} in a row)`,
          err,
        );
        this.#onFetchError?.(err, this.#failures);
        const delay = Math.min(
          MAX_RETRY_MS,
          MIN_RETRY_MS * 2 ** (this.#failures - 1),
        );
        this.#retryTimer = this.#timers.setTimeout(() => {
          this.#retryTimer = undefined;
          this.#forceCount = true;
          this.startFetch();
        }, delay);
      },
    );
  }

  private deliver(generation: number, result: FetchResult) {
    if (generation !== this.#generation) return;
    this.#pending = result;
    if (!this.#notified) {
      this.#notified = true;
      this.#onPendingChanges?.();
    }
  }

  private applyPending() {
    this.#notified = false;
    const pending = this.#pending;
    if (pending === undefined) return;
    this.#pending = undefined;
    if (pending.window.generation !== this.#generation) return;
    this.#window = pending.window;
    this.#size = pending.size;
    // refresh the captured values of selected rows in the new window
    if (this.#selected.size > 0) {
      for (const key of this.#selected.keys()) this.capture(key);
    }
  }

  /** Select key, with its values if the window holds it */
  private capture(key: string) {
    const window = this.currentWindow();
    const pos = window ? positionOf(window, key) : -1;
    if (window && pos !== -1) {
      this.#selected.set(key, {
        columns: window.columns,
        values: window.values[pos],
      });
    } else if (!this.#selected.has(key)) {
      this.#selected.set(key, { columns: [], values: undefined });
    }
  }

  private resetSnapshot() {
    const len = Math.max(0, this.#range.to - this.#range.from);
    this.#sentKey = new Array(len);
    this.#sentValues = new Array(len);
    this.#sentSel = new Array(len).fill(-1);
    this.#sentSize = -1;
  }

  private collect(forceSize = false): ViewportBatch<R> {
    const size = this.#size;
    const sizeChanged = forceSize || size !== this.#sentSize;
    this.#sentSize = size;
    const { from, to } = this.#range;
    const end = Math.min(to, size);
    const rows: R[] = [];
    const window = this.currentWindow();
    if (window) {
      const writer = this.#writer;
      const header = this.#header;
      const dataOffset = writer.dataOffset;
      const selected = this.#selected;
      const sentKey = this.#sentKey;
      const sentValues = this.#sentValues;
      const sentSel = this.#sentSel;
      const lo = Math.max(from, window.from);
      const hi = Math.min(end, window.from + window.keys.length);
      for (let pos = lo; pos < hi; pos++) {
        const slot = pos - from;
        const i = pos - window.from;
        const key = window.keys[i];
        const values = window.values[i];
        const sel = selected.has(key) ? 1 : 0;
        if (
          key !== sentKey[slot] ||
          sel !== sentSel[slot] ||
          !sameValues(sentValues[slot], values)
        ) {
          sentKey[slot] = key;
          sentValues[slot] = values;
          sentSel[slot] = sel;
          header.rowIndex = pos;
          header.rowKey = key;
          header.sel = sel;
          header.ts = window.ts[i];
          header.treeKey = key;
          header.label = key;
          const out = writer.create(header, values.length);
          const target = writer.values(out);
          for (let c = 0; c < values.length; c++) {
            target[dataOffset + c] = values[c];
          }
          rows.push(out);
        }
      }
    }
    for (let pos = Math.max(from, end); pos < to; pos++) {
      const slot = pos - from;
      this.#sentKey[slot] = undefined;
      this.#sentValues[slot] = undefined;
      this.#sentSel[slot] = -1;
    }
    return { size, sizeChanged, rows };
  }
}

/**
 * The DataEngine of one virtualized table: it carries the table's mapping,
 * and the backend its viewports query (§5.1).
 */
export class ClickHouseDataEngine implements DataEngine {
  readonly name = "clickhouse";
  readonly #backend: SqlBackend;
  readonly #mapping: TableMapping;
  readonly #settings: ClickHouseEngineSettings;

  constructor(
    backend: SqlBackend,
    mapping: TableMapping,
    settings: ClickHouseEngineSettings = {},
  ) {
    this.#backend = backend;
    this.#mapping = mapping;
    this.#settings = settings;
  }

  createViewport<R = ViewportRow>(
    table: RowSource,
    options: ClickHouseViewportOptions<R>,
  ): ClickHouseViewportEngine<R> {
    return new ClickHouseViewportEngine<R>(
      this.#backend,
      this.#mapping,
      table,
      {
        ...this.#settings,
        ...options,
      },
    );
  }
}
