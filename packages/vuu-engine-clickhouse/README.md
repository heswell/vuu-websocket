# `@heswell/vuu-engine-clickhouse`

A Vuu data engine for virtualized tables held in ClickHouse. See
[docs/design/clickhouse-engine.md](../../docs/design/clickhouse-engine.md).

Work in progress. The package holds the SQL layer (step 1 of the design's
work breakdown), the gateway that runs it (step 2) and the viewport engine
(step 3). The SQL layer is pure, with no I/O:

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

## Running SQL

`SqlBackend` is what the engine sends statements to. `ClickHouseGateway`,
from the `./gateway` entry point, implements it over `@clickhouse/client`;
`FakeSqlBackend` implements it for tests.

```ts
import { ClickHouseGateway } from "@heswell/vuu-engine-clickhouse/gateway";

const gateway = new ClickHouseGateway({
  client: { url, username, password },
  maxConcurrentQueries: 8,
});
const rows = await gateway.query(pageStatement(request, mapping), {
  signal: controller.signal,
  tag: "vp-12-g3",
});
```

The gateway limits how many queries run at once, cancels a query on the
server when its signal aborts, and always runs read-only with 64-bit integers
quoted. See the design doc, §5.4.

## Viewport engine

`ClickHouseDataEngine` is the `DataEngine` of one virtualized table. Its
viewports, `ClickHouseViewportEngine`, implement `ViewportEngine`: each holds
a window of rows around the client's range (the range plus `prefetch` rows
either side) and fetches a new one when the range nears its edge, when the
filter, sort or columns change, and every `refreshRateMs`. The methods stay
synchronous; fetched rows reach the host through `onPendingChanges` and
`flush()`, which sends only the rows that changed.

```ts
const engine = new ClickHouseDataEngine(gateway, mapping, {
  prefetch: 100,
  refreshRateMs: 1000,
});
const viewport = engine.createViewport(table, {
  id: "vp-1",
  columns: ["ccy", "price"],
  range: { from: 0, to: 50 },
  onPendingChanges: () => queueMicrotask(() => publish(viewport.flush())),
});
```

Not wired into the server yet (step 4). See the design doc, §5.2 and §6.

## Integration tests

Tests named `*.integration.test.ts` run against a real ClickHouse and are
skipped unless `CLICKHOUSE_URL` is set:

```bash
docker run -d --name vuu-ch-test -p 18123:8123 -e CLICKHOUSE_USER=vuu -e CLICKHOUSE_PASSWORD=vuu-test clickhouse/clickhouse-server
```

```bash
CLICKHOUSE_URL=http://localhost:18123 CLICKHOUSE_USER=vuu CLICKHOUSE_PASSWORD=vuu-test bun test
```
