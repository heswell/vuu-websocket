import type { RowSource, VuuDataRow } from "@heswell/vuu-table";
import type {
  VuuAggregation,
  VuuRowDataItemType,
  VuuSortCol,
} from "@vuu-ui/vuu-protocol-types";
import { FEATURE_PIVOT } from "./features.ts";
import {
  DEFAULT_MAX_PIVOT_COLUMNS,
  pivotColumnName,
  PivotSlots,
  type PivotColumn,
  type VuuPivot,
} from "./Pivot.ts";

export const ROOT_KEY = "$root";
const SEPARATOR = "|";

const SUM = 1;
const AVG = 2;
const COUNT = 3;
const HIGH = 4;
const LOW = 5;
const DISTINCT = 6;

interface AggDef {
  /** column index in table rows */
  col: number;
  /** column name */
  name: string;
  type: number;
}

/** A pivot column as the engine reads it: a slot and an aggregation. */
export interface PivotCell {
  slot: number;
  /** index into aggDefs */
  agg: number;
  type: number;
}

export interface GroupTreePivotOptions {
  pivot: VuuPivot;
  /** Most pivot columns, over all measures. Default 100. */
  maxPivotColumns?: number;
}

type DistinctSets = (Set<VuuRowDataItemType> | undefined)[] | undefined;

export class GroupNode {
  children: GroupNode[] | null = null;
  childMap: Map<VuuRowDataItemType, GroupNode> | null = null;
  /** row indices, only populated for the lowest level of group */
  leaves: number[] | null = null;
  leafCount = 0;
  /** primary agg value: sum / high / low / non-null count */
  agg: Float64Array;
  /** sample count, used by average */
  aggN: Int32Array;
  distinct: DistinctSets;
  /**
   * Pivot cells, indexed slot * aggCount + agg, laid out as agg, aggN and
   * distinct are. Null until the node has a row in a pivot slot.
   */
  pivotAgg: Float64Array | null = null;
  pivotAggN: Int32Array | null = null;
  pivotDistinct: DistinctSets;
  /** row count per pivot slot: a slot with no rows is an empty cell */
  pivotRows: Int32Array | null = null;
  /** incremented whenever node content (aggregates, child count) changes */
  version = 0;

  constructor(
    readonly key: string,
    readonly label: VuuRowDataItemType,
    readonly depth: number,
    readonly parent: GroupNode | null,
    aggCount: number,
  ) {
    this.agg = new Float64Array(aggCount);
    this.aggN = new Int32Array(aggCount);
  }

  get childCount() {
    return this.children !== null
      ? this.children.length
      : (this.leaves?.length ?? 0);
  }
}

const toNumber = (value: VuuRowDataItemType | undefined) => {
  if (typeof value === "number") return value;
  if (value === null || value === undefined || value === "") return NaN;
  return Number(value);
};

const initialValue = (type: number) =>
  type === HIGH ? -Infinity : type === LOW ? Infinity : 0;

function initAgg(node: GroupNode, defs: AggDef[]) {
  for (let i = 0; i < defs.length; i++) {
    const type = defs[i].type;
    node.agg[i] = initialValue(type);
    if (type === DISTINCT) {
      (node.distinct ??= [])[i] = new Set();
    }
  }
}

/** Accumulate row into the cells from offset: agg[offset + i] for def i */
function accumulate(
  agg: Float64Array,
  aggN: Int32Array,
  distinct: DistinctSets,
  offset: number,
  defs: AggDef[],
  row: VuuDataRow,
) {
  for (let i = 0; i < defs.length; i++) {
    const { col, type } = defs[i];
    const value = row[col];
    const cell = offset + i;
    if (type === DISTINCT) {
      if (value !== null && value !== undefined) {
        distinct![cell]!.add(value);
      }
      continue;
    }
    if (type === COUNT) {
      if (value !== null && value !== undefined) agg[cell] += 1;
      continue;
    }
    const n = toNumber(value);
    if (n !== n) continue; // NaN
    switch (type) {
      case SUM:
        agg[cell] += n;
        break;
      case AVG:
        agg[cell] += n;
        aggN[cell] += 1;
        break;
      case HIGH:
        if (n > agg[cell]) agg[cell] = n;
        break;
      case LOW:
        if (n < agg[cell]) agg[cell] = n;
        break;
    }
  }
}

/** Combine a child's cells from offset into the node's cells from offset */
function combine(
  agg: Float64Array,
  aggN: Int32Array,
  distinct: DistinctSets,
  childAgg: Float64Array,
  childAggN: Int32Array,
  childDistinct: DistinctSets,
  offset: number,
  defs: AggDef[],
) {
  for (let i = 0; i < defs.length; i++) {
    const cell = offset + i;
    switch (defs[i].type) {
      case SUM:
      case COUNT:
        agg[cell] += childAgg[cell];
        break;
      case AVG:
        agg[cell] += childAgg[cell];
        aggN[cell] += childAggN[cell];
        break;
      case HIGH:
        if (childAgg[cell] > agg[cell]) agg[cell] = childAgg[cell];
        break;
      case LOW:
        if (childAgg[cell] < agg[cell]) agg[cell] = childAgg[cell];
        break;
      case DISTINCT:
        for (const v of childDistinct![cell]!) distinct![cell]!.add(v);
        break;
    }
  }
}

function cellValue(
  agg: Float64Array,
  aggN: Int32Array,
  distinct: DistinctSets,
  cell: number,
  type: number,
): VuuRowDataItemType | null {
  switch (type) {
    case AVG:
      return aggN[cell] === 0 ? 0 : agg[cell] / aggN[cell];
    case HIGH:
    case LOW:
      return Number.isFinite(agg[cell]) ? agg[cell] : null;
    case DISTINCT:
      return Array.from(distinct![cell]!).join(",");
    default:
      return agg[cell];
  }
}

export function aggValue(node: GroupNode, i: number, type: number) {
  return cellValue(node.agg, node.aggN, node.distinct, i, type);
}

/**
 * Update one cell for a changed value. o and v are the old and new values as
 * numbers (NaN if not numeric), oPresent and vPresent whether they are
 * non-null. Returns false if the cell can't be updated incrementally.
 */
function updateCell(
  agg: Float64Array,
  aggN: Int32Array,
  cell: number,
  type: number,
  o: number,
  v: number,
  oPresent: boolean,
  vPresent: boolean,
): boolean {
  const oValid = o === o;
  const vValid = v === v;
  switch (type) {
    case COUNT:
      agg[cell] += (vPresent ? 1 : 0) - (oPresent ? 1 : 0);
      return true;
    case SUM:
      agg[cell] += (vValid ? v : 0) - (oValid ? o : 0);
      return true;
    case AVG:
      agg[cell] += (vValid ? v : 0) - (oValid ? o : 0);
      aggN[cell] += (vValid ? 1 : 0) - (oValid ? 1 : 0);
      return true;
    case HIGH:
    case LOW: {
      const isHigh = type === HIGH;
      const current = agg[cell];
      if (oValid && o === current && (!vValid || (isHigh ? v < o : v > o))) {
        // the extreme value has been reduced, must recompute
        return false;
      }
      if (vValid && (isHigh ? v > current : v < current)) {
        agg[cell] = v;
      }
      return true;
    }
    default:
      return false;
  }
}

/**
 * Entry in the flattened, visible list of a group tree. A GroupNode for a
 * group row, a number (table row index) for a leaf row.
 */
export type VisibleEntry = GroupNode | number;

/**
 * Group-by tree over the filtered, sorted rows of a viewport. The tree is
 * rebuilt in O(n * depth) when the row set changes structurally. Updates to
 * aggregated columns are applied incrementally where the aggregation type
 * allows (sum, average, count, and high/low when the extreme is not
 * reduced).
 *
 * A pivoted tree also aggregates each group by the values of its pivotBy
 * columns, one cell per combination of values and aggregation. Its lowest
 * groups are leaves: table rows are not shown.
 */
export class GroupTree {
  readonly root: GroupNode;
  readonly groupCols: number[];
  /** groupBy and pivotBy columns: a change to one restructures the tree */
  readonly structuralCols: number[];
  readonly aggDefs: AggDef[];
  /** table column index -> agg def indices for that column */
  readonly aggsByColumn: Map<number, number[]>;
  /** expanded tree keys, preserved across rebuilds */
  readonly expanded: Set<string>;
  readonly nodesByKey = new Map<string, GroupNode>();
  /** leaf row index -> lowest level group node */
  leafParent: (GroupNode | undefined)[] = [];
  visible: VisibleEntry[] = [];
  /** the pivot values seen, undefined when the tree isn't pivoted */
  readonly pivot: PivotSlots | undefined;
  #pivotResetPending = false;
  #pivotCells: PivotCell[] = [];
  #pivotColumns: PivotColumn[] = [];
  #pivotCellsByName = new Map<string, PivotCell>();
  #pivotVersion = -1;

  constructor(
    private table: RowSource,
    groupBy: string[],
    aggregations: VuuAggregation[],
    expanded: Set<string> = new Set(),
    pivotOptions?: GroupTreePivotOptions,
  ) {
    const { columnMap } = table;
    this.groupCols = groupBy.map((name) => {
      const idx = columnMap[name];
      if (idx === undefined) {
        throw Error(`[GroupTree] unknown groupBy column ${name}`);
      }
      return idx;
    });
    this.aggDefs = [];
    this.aggsByColumn = new Map();
    for (const { column, aggType } of aggregations) {
      const col = columnMap[column];
      if (col !== undefined) {
        const i = this.aggDefs.push({ col, name: column, type: aggType }) - 1;
        const existing = this.aggsByColumn.get(col);
        if (existing) existing.push(i);
        else this.aggsByColumn.set(col, [i]);
      }
    }
    if (FEATURE_PIVOT && pivotOptions) {
      const {
        pivot: { pivotBy },
        maxPivotColumns = DEFAULT_MAX_PIVOT_COLUMNS,
      } = pivotOptions;
      const pivotCols = pivotBy.map((name) => {
        const idx = columnMap[name];
        if (idx === undefined) {
          throw Error(`[GroupTree] unknown pivotBy column ${name}`);
        }
        return idx;
      });
      const maxSlots = Math.floor(
        maxPivotColumns / Math.max(1, this.aggDefs.length),
      );
      this.pivot = new PivotSlots(pivotCols, maxSlots);
      this.structuralCols = this.groupCols.concat(pivotCols);
    } else {
      this.structuralCols = this.groupCols;
    }
    this.expanded = expanded;
    this.root = new GroupNode(ROOT_KEY, "", 0, null, this.aggDefs.length);
  }

  get leafDepth() {
    return this.groupCols.length + 1;
  }

  /** The next build forgets pivot values, keeping only those that occur. */
  resetPivot() {
    if (this.pivot) this.#pivotResetPending = true;
  }

  /** Whether pivot values over the column cap were left out. */
  get isPivotTruncated() {
    return this.pivot?.truncated ?? false;
  }

  /** Pivot columns in order: pivot values ascending, measure innermost. */
  get pivotColumns(): readonly PivotColumn[] {
    this.refreshPivotColumns();
    return this.#pivotColumns;
  }

  /** The cells of pivotColumns, in the same order. */
  get pivotCells(): readonly PivotCell[] {
    this.refreshPivotColumns();
    return this.#pivotCells;
  }

  private refreshPivotColumns() {
    const { pivot } = this;
    if (pivot === undefined || pivot.version === this.#pivotVersion) return;
    const cells: PivotCell[] = [];
    const columns: PivotColumn[] = [];
    const byName = new Map<string, PivotCell>();
    for (const slot of pivot.order()) {
      const pivotValues = pivot.values[slot];
      for (let agg = 0; agg < this.aggDefs.length; agg++) {
        const { name: column, type } = this.aggDefs[agg];
        const name = pivotColumnName(pivotValues, column, type);
        const cell = { slot, agg, type };
        cells.push(cell);
        columns.push({ name, pivotValues, column, aggType: type });
        byName.set(name, cell);
      }
    }
    this.#pivotCells = cells;
    this.#pivotColumns = columns;
    this.#pivotCellsByName = byName;
    this.#pivotVersion = pivot.version;
  }

  /** Value of a pivot cell of node, "" when the node has no rows in the slot. */
  pivotValue(node: GroupNode, { slot, agg, type }: PivotCell) {
    const rows = node.pivotRows;
    if (rows === null || slot >= rows.length || rows[slot] === 0) return "";
    return cellValue(
      node.pivotAgg!,
      node.pivotAggN!,
      node.pivotDistinct,
      slot * this.aggDefs.length + agg,
      type,
    );
  }

  /** Whether a group can be opened: a pivot's lowest groups can't. */
  isExpandable(treeKey: string) {
    const node = this.nodesByKey.get(treeKey);
    return node !== undefined && !(this.pivot && node.leaves !== null);
  }

  private ensurePivotCapacity(node: GroupNode, slot: number) {
    const capacity = node.pivotRows?.length ?? 0;
    if (slot < capacity) return;
    const defs = this.aggDefs;
    const aggCount = defs.length;
    const newCapacity = Math.max(slot + 1, capacity * 2, 4);
    const agg = new Float64Array(newCapacity * aggCount);
    const aggN = new Int32Array(newCapacity * aggCount);
    const rows = new Int32Array(newCapacity);
    if (node.pivotRows !== null) {
      agg.set(node.pivotAgg!);
      aggN.set(node.pivotAggN!);
      rows.set(node.pivotRows);
    }
    for (let s = capacity; s < newCapacity; s++) {
      for (let i = 0; i < aggCount; i++) {
        const type = defs[i].type;
        agg[s * aggCount + i] = initialValue(type);
        if (type === DISTINCT) {
          (node.pivotDistinct ??= [])[s * aggCount + i] = new Set();
        }
      }
    }
    node.pivotAgg = agg;
    node.pivotAggN = aggN;
    node.pivotRows = rows;
  }

  /**
   * Build tree from a sorted index of row positions. Leaves within each
   * group retain index order.
   */
  build(index: Int32Array, len: number) {
    const rows = this.table.rows;
    const { groupCols, aggDefs, root, nodesByKey } = this;
    const pivot = FEATURE_PIVOT ? this.pivot : undefined;
    const depth = groupCols.length;
    const aggCount = aggDefs.length;
    const leafParent: (GroupNode | undefined)[] = new Array(rows.length);

    if (pivot && this.#pivotResetPending) {
      pivot.reset();
      this.#pivotResetPending = false;
    }

    nodesByKey.clear();
    root.children = [];
    root.childMap = new Map();
    root.leafCount = 0;
    root.agg.fill(0);
    root.aggN.fill(0);
    root.distinct = undefined;
    root.pivotAgg = null;
    root.pivotAggN = null;
    root.pivotDistinct = undefined;
    root.pivotRows = null;
    initAgg(root, aggDefs);
    root.version += 1;

    for (let i = 0; i < len; i++) {
      const rowIdx = index[i];
      const row = rows[rowIdx];
      let node = root;
      for (let level = 0; level < depth; level++) {
        const value = row[groupCols[level]];
        let child = node.childMap!.get(value);
        if (child === undefined) {
          child = new GroupNode(
            node.key + SEPARATOR + String(value),
            value,
            level + 1,
            node,
            aggCount,
          );
          initAgg(child, aggDefs);
          if (level < depth - 1) {
            child.children = [];
            child.childMap = new Map();
          } else {
            child.leaves = [];
          }
          node.childMap!.set(value, child);
          node.children!.push(child);
          nodesByKey.set(child.key, child);
        }
        node.leafCount += 1;
        node = child;
      }
      node.leafCount += 1;
      node.leaves!.push(rowIdx);
      leafParent[rowIdx] = node;
      if (aggCount > 0) {
        accumulate(node.agg, node.aggN, node.distinct, 0, aggDefs, row);
        if (pivot) {
          const slot = pivot.slotOf(row);
          if (slot !== -1) {
            this.ensurePivotCapacity(node, slot);
            node.pivotRows![slot] += 1;
            accumulate(
              node.pivotAgg!,
              node.pivotAggN!,
              node.pivotDistinct,
              slot * aggCount,
              aggDefs,
              row,
            );
          }
        }
      }
    }

    if (aggCount > 0 && depth > 0) {
      this.rollUp(root);
    }
    this.leafParent = leafParent;
  }

  private rollUp(node: GroupNode) {
    if (node.children) {
      const defs = this.aggDefs;
      for (const child of node.children) {
        this.rollUp(child);
        combine(
          node.agg,
          node.aggN,
          node.distinct,
          child.agg,
          child.aggN,
          child.distinct,
          0,
          defs,
        );
        if (FEATURE_PIVOT && child.pivotRows !== null) {
          this.combinePivot(node, child);
        }
      }
    }
  }

  private combinePivot(node: GroupNode, child: GroupNode) {
    const defs = this.aggDefs;
    const aggCount = defs.length;
    const childRows = child.pivotRows!;
    for (let slot = 0; slot < childRows.length; slot++) {
      if (childRows[slot] === 0) continue;
      this.ensurePivotCapacity(node, slot);
      node.pivotRows![slot] += childRows[slot];
      combine(
        node.pivotAgg!,
        node.pivotAggN!,
        node.pivotDistinct,
        child.pivotAgg!,
        child.pivotAggN!,
        child.pivotDistinct,
        slot * aggCount,
        defs,
      );
    }
  }

  /**
   * Order group nodes. A sort column that is a groupBy column orders groups
   * at that level by value, a sort column that is aggregated orders groups
   * by aggregate value, a pivot column orders them by the column's value.
   * Otherwise groups are ordered by value ascending.
   */
  sortGroups(sortDefs: readonly VuuSortCol[]) {
    const { columnMap } = this.table;
    if (FEATURE_PIVOT) this.refreshPivotColumns();
    type LevelSort = {
      dir: number;
      agg: number;
      aggType: number;
      pivotCell?: PivotCell;
    };
    const levelSort: LevelSort[] = [];
    for (let level = 0; level < this.groupCols.length; level++) {
      const groupCol = this.groupCols[level];
      let entry: LevelSort = { dir: 1, agg: -1, aggType: 0 };
      for (const { column, sortType } of sortDefs) {
        const col = columnMap[column];
        const dir = sortType === "D" ? -1 : 1;
        if (col === undefined) {
          const pivotCell = FEATURE_PIVOT
            ? this.#pivotCellsByName.get(column)
            : undefined;
          if (pivotCell) {
            entry = { dir, agg: -1, aggType: 0, pivotCell };
            break;
          }
          continue;
        }
        if (col === groupCol) {
          entry = { dir, agg: -1, aggType: 0 };
          break;
        }
        const aggIndices = this.aggsByColumn.get(col);
        if (aggIndices) {
          const agg = aggIndices[0];
          entry = { dir, agg, aggType: this.aggDefs[agg].type };
          break;
        }
      }
      levelSort.push(entry);
    }

    const sortChildren = (node: GroupNode, level: number) => {
      if (node.children === null) return;
      const { dir, agg, aggType, pivotCell } = levelSort[level];
      if (pivotCell) {
        // empty cells first, as nulls are
        node.children.sort((n1, n2) => {
          const v1 = this.pivotValue(n1, pivotCell);
          const v2 = this.pivotValue(n2, pivotCell);
          if (v1 === v2) return 0;
          if (v1 === "" || v1 === null) return -dir;
          if (v2 === "" || v2 === null) return dir;
          return v1 < v2 ? -dir : dir;
        });
      } else if (agg === -1) {
        node.children.sort((n1, n2) => {
          const v1 = n1.label;
          const v2 = n2.label;
          if (v1 === v2) return 0;
          if (v1 === null || v1 === undefined) return -dir;
          if (v2 === null || v2 === undefined) return dir;
          return v1 < v2 ? -dir : dir;
        });
      } else {
        node.children.sort((n1, n2) => {
          const v1 = aggValue(n1, agg, aggType) as number;
          const v2 = aggValue(n2, agg, aggType) as number;
          return v1 < v2 ? -dir : v1 > v2 ? dir : 0;
        });
      }
      for (const child of node.children) sortChildren(child, level + 1);
    };
    sortChildren(this.root, 0);
  }

  flatten() {
    const visible: VisibleEntry[] = [];
    const { expanded } = this;
    const showLeaves = !(FEATURE_PIVOT && this.pivot);
    const visit = (node: GroupNode) => {
      if (node.children) {
        for (const child of node.children) {
          visible.push(child);
          if (expanded.has(child.key)) visit(child);
        }
      } else if (node.leaves && showLeaves) {
        for (const leaf of node.leaves) visible.push(leaf);
      }
    };
    visit(this.root);
    this.visible = visible;
  }

  /**
   * Apply an update to an aggregated column for a single leaf row.
   * Returns false if the change cannot be applied incrementally, in which
   * case the tree must be rebuilt.
   */
  updateAggregates(
    rowIdx: number,
    previous: VuuDataRow,
    row: VuuDataRow,
  ): boolean {
    const leafNode = this.leafParent[rowIdx];
    if (leafNode === undefined) return true;
    const aggCount = this.aggDefs.length;
    // the row's pivotBy values are unchanged: a change to one rebuilds
    const slot = FEATURE_PIVOT && this.pivot ? this.pivot.lookup(row) : -1;
    for (const [col, aggIndices] of this.aggsByColumn) {
      const oldValue = previous[col];
      const newValue = row[col];
      if (oldValue === newValue) continue;
      const o = toNumber(oldValue);
      const v = toNumber(newValue);
      const oPresent = oldValue !== null && oldValue !== undefined;
      const vPresent = newValue !== null && newValue !== undefined;
      for (const i of aggIndices) {
        const type = this.aggDefs[i].type;
        if (type === DISTINCT) return false;
        const pivotCell = slot * aggCount + i;
        for (let n: GroupNode | null = leafNode; n; n = n.parent) {
          if (!updateCell(n.agg, n.aggN, i, type, o, v, oPresent, vPresent)) {
            return false;
          }
          if (
            slot !== -1 &&
            !updateCell(
              n.pivotAgg!,
              n.pivotAggN!,
              pivotCell,
              type,
              o,
              v,
              oPresent,
              vPresent,
            )
          ) {
            return false;
          }
        }
      }
    }
    for (let n: GroupNode | null = leafNode; n; n = n.parent) {
      n.version += 1;
    }
    return true;
  }

  get hasAggregates() {
    return this.aggDefs.length > 0;
  }

  isGroupColumn(col: number) {
    return this.groupCols.includes(col);
  }
}

export const AggregationType = {
  Sum: SUM,
  Average: AVG,
  Count: COUNT,
  High: HIGH,
  Low: LOW,
  Distinct: DISTINCT,
} as const;
