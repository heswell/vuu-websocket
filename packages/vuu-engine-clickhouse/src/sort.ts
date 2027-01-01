import type { VuuSort } from "@vuu-ui/vuu-protocol-types";
import type { TableMapping } from "./mapping.ts";

/**
 * The ORDER BY list (without the keywords) for a sort. The key is always
 * the last sort column, so that the order is total and LIMIT/OFFSET pages
 * never repeat or skip a row. With no sort, the table's default sort, then
 * the key alone, is used.
 *
 * Nulls sort first ascending and last descending, as in the in-memory
 * engine. String order is byte order, the same as code unit order for
 * UTF-8.
 */
export const orderBySql = (
  sort: VuuSort | undefined,
  mapping: TableMapping,
): string => {
  const sortDefs = sort?.sortDefs.length
    ? sort.sortDefs
    : (mapping.defaultSort?.sortDefs ?? []);
  const terms: string[] = [];
  let hasKey = false;
  for (const { column: name, sortType } of sortDefs) {
    const column = mapping.columns.get(name);
    if (column === undefined) {
      console.warn(`[orderBySql] unknown sort column ${name}`);
      continue;
    }
    if (column === mapping.key) hasKey = true;
    terms.push(
      sortType === "D"
        ? `${column.sql} DESC NULLS LAST`
        : `${column.sql} ASC NULLS FIRST`,
    );
  }
  if (!hasKey) terms.push(`${mapping.key.sql} ASC`);
  return terms.join(", ");
};
