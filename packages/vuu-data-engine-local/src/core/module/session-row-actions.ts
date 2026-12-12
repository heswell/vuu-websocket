import type { SchemaColumn } from "@vuu-ui/vuu-data-types";
import type { Table, TableRow } from "../../Table";
import type { SessionTableAction } from "./edit-hooks";

/**
 * The vuuAction column. A session table has it only if its blueprint
 * declares it, as in Scala Vuu. It shows each row's {@link SessionTableAction}.
 */
export const VUU_ACTION_COLUMN: SchemaColumn = {
  name: "vuuAction",
  serverDataType: "string",
};

const rowActions = new WeakMap<Table, Map<string, SessionTableAction>>();

/**
 * The change made to a session table row, if any. Kept whether or not the
 * session table has a vuuAction column.
 */
export const getRowAction = (
  sessionTable: Table,
  key: string,
): SessionTableAction | undefined => rowActions.get(sessionTable)?.get(key);

/**
 * Records the change made to a session table row, or clears it when action
 * is undefined. The vuuAction column, if the session table has one, is
 * updated to match. A row not yet in the table, or no longer in it, only
 * has its action recorded.
 */
export const setRowAction = (
  sessionTable: Table,
  key: string,
  action: SessionTableAction | undefined,
) => {
  recordRowAction(sessionTable, key, action);
  if (sessionTable.map.vuuAction !== undefined) {
    sessionTable.update(key, "vuuAction", action ?? "");
  }
};

/**
 * Records the change made to a session table row, without updating the
 * table. For a caller that writes the row itself, see {@link setActionCell}.
 */
export const recordRowAction = (
  sessionTable: Table,
  key: string,
  action: SessionTableAction | undefined,
) => {
  let actions = rowActions.get(sessionTable);
  if (action === undefined) {
    actions?.delete(key);
  } else {
    if (actions === undefined) {
      actions = new Map();
      rowActions.set(sessionTable, actions);
    }
    actions.set(key, action);
  }
};

/** Sets vuuAction in a row of the session table, if it has the column. */
export const setActionCell = (
  sessionTable: Table,
  row: TableRow,
  action: SessionTableAction | undefined,
) => {
  const index = sessionTable.map.vuuAction;
  if (index !== undefined) row[index] = action ?? "";
};
