# `@heswell/vuu-engine-clickhouse`

A Vuu data engine for virtualized tables held in ClickHouse. See
[docs/design/clickhouse-engine.md](../../docs/design/clickhouse-engine.md).

Work in progress: this package so far holds only the SQL layer (step 1 of the
design's work breakdown). It is pure, with no I/O and no ClickHouse client:

| Export                            | Use                                                                                                 |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| `createTableMapping`              | Resolve a table's Vuu columns to ClickHouse columns, types and storage, once.                       |
| `filterToSql`, `filterSpecToSql`  | A Vuu filter (AST or query string) as a SQL condition with named parameters.                        |
| `orderBySql`                      | `VuuSort` as `ORDER BY`, with the key as the final tie-break.                                       |
| `projectionSql`, `valueSql`       | The select list, reading values in the form a Vuu row holds them.                                   |
| `countStatement`, `pageStatement` | The count and page statements for a viewport, with permission, link, base and client filters ANDed. |

```ts
const mapping = createTableMapping({
  remoteTable: "vuu.orders",
  keyField: "orderId",
  columns: [
    { name: "orderId", serverDataType: "string" },
    { name: "ccy", serverDataType: "string" },
    { name: "price", serverDataType: "double" },
  ],
  columnMapping: { ccy: "currency" },
});

const { sql, params } = pageStatement(
  {
    columns: ["ccy", "price"],
    filterSpec: 'ccy = "EUR"',
    sort: { sortDefs: [{ column: "price", sortType: "D" }] },
    offset: 0,
    limit: 100,
  },
  mapping,
);
// SELECT `currency`, `price`, toString(`orderId`) FROM `vuu`.`orders`
//   WHERE `currency` = {p0:String}
//   ORDER BY `price` DESC NULLS LAST, `orderId` ASC
//   LIMIT {p1:UInt64} OFFSET {p2:UInt64}
// params: { p0: "EUR", p1: 100, p2: 0 }
```

Values never appear in SQL text; pass `params` to `@clickhouse/client` as
`query_params`.
