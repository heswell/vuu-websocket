# ClickHouse data engine (virtualized tables)

Status: **proposal**. Nothing here is implemented yet.

> Read [data-engine.md](./data-engine.md) and
> [data-engine-internals.md](./data-engine-internals.md) first. This document
> assumes the `DataEngine` / `ViewportEngine` contract
> ([§5](./data-engine-internals.md#5-viewport-engine-contract)) and the
> snapshot diff ([§15](./data-engine-internals.md#15-producing-client-updates)).

## 1. Summary

Some tables are too big to hold in memory: tens or hundreds of millions
of orders, fills or ticks. Scala Vuu serves them as **virtualized tables**.
The server never holds the whole table. For each viewport it asks the
database for the row count and for the rows in the visible window, then
publishes them as ordinary viewport rows.

This proposal adds the same capability to the Bun server. It adds a
`ClickHouseDataEngine`, an implementation of `DataEngine` that talks to a
ClickHouse server through the official HTTP client,
[`@clickhouse/client`](https://clickhouse.com/docs/integrations/javascript).
A module declares a table as virtualized. Viewports on that table get a
`ClickHouseViewportEngine` instead of `InMemoryViewport`. The UI client sees
the normal Vuu protocol.

### Goals

- Parity with Scala's `clickhouse-plugin` and `virtualized-table-plugin`:
  - windowed fetch;
  - total size from `count()`;
  - sort and filter pushed down to SQL;
  - the permission filter pushed down to SQL;
  - typeahead from `SELECT DISTINCT`;
  - periodic refresh.
- Visual links where this table is the **child**. The link filter becomes
  `col IN (…)`. Scala does not do this.
- Keep the Bun event loop free. All database work is asynchronous, and no
  viewport blocks another.
- Need no changes in the UI client.

### Non-goals (first version)

- Group by, aggregations and parent-key trees. These are rejected at
  `CREATE_VP` / `CHANGE_VP`, as in Scala. §13 sketches how `GROUP BY` could
  be added later.
- Joins on the Vuu side. Use a ClickHouse `VIEW` or dictionary instead, as
  Scala's join example does.
- Edits, session tables (`createSessionTable`) and providers writing rows.
- Push notification of changes. Updates come from polling.
- chDB, or embedding ClickHouse in the process. The SQL layer is kept behind a
  small interface (§5.4), so an embedded backend could be added later, but it
  is out of scope here.

## 2. How Scala Vuu does it

This section summarises `plugin/virtualized-table-plugin` and
`plugin/clickhouse-plugin` in finos/vuu.

- A `VirtualizedSessionTableDef` names the remote table, the remote key and a
  column mapping from local to remote names. It also holds a
  `remotePermissionFilterSpecFunction: ViewPort => FilterSpec` and a
  `refreshRate`, 250ms by default.
- On `CREATE_VP` a per-viewport `VirtualizedSessionTable` is created. It
  holds only the rows of the current window, in an LRU cache keyed by row key,
  plus a moving window of keys indexed by absolute position. The table reports
  the full count as its length.
- Each refresh runs on a normal viewport runner thread, as a blocking call.
  A refresh happens when the range or the structure changes, or when the
  refresh interval has passed. It runs these queries:
  ```sql
  SELECT count() FROM t WHERE <perm> AND <filter>
  SELECT cols FROM t WHERE … ORDER BY <sort>, key LIMIT (to - from) OFFSET from
  ```
  It then compares each row with the cache and publishes only the changed
  rows.
- Filters go through an ANTLR visitor over the Vuu filter grammar that emits
  ClickHouse SQL with named parameters (`{p0: String}`).
- Typeahead runs `SELECT DISTINCT col … WHERE <vp filter> AND
  startsWith(lowerUTF8(col), …) LIMIT 10`.
- Not supported: group by, tree views, aggregates, Vuu joins and deletes.
  Select-all and visual links are effectively unsupported, because only the
  keys in the window are known.

This design keeps the query model. It changes the execution model, because
Bun has one event loop where Scala has a pool of viewport threads.

## 3. Overview

```mermaid
flowchart LR
  C[Client] -->|CREATE_VP / CHANGE_VP_RANGE| S[server Viewport]
  S -->|setRange / setConfig| E[ClickHouseViewportEngine]
  E -->|returns cached rows now| S
  E -->|schedule fetch| G[ClickHouseGateway<br/>concurrency limit, abort]
  G -->|HTTP query| CH[(ClickHouse)]
  G -->|rows + count| E
  T[refresh timer] --> E
  E -->|onPendingChanges| S
  S -->|flush| E
  E -->|ViewportBatch| S
  S -->|TABLE_ROW| C
```

The key idea: **queries finish asynchronously, and their results enter the
engine like table events do**. When a fetch completes, the engine stores the
result and calls `onPendingChanges`. The server's flush scheduler then calls
`flush()`, which compares the new page with the snapshot and returns the
changed rows. Everything after the query, including the scheduler, the
publish queue and flow control, is unchanged.

## 4. Declaring a virtualized table

A new table-definition variant, registered with a new `ModuleFactory` method:

```ts
interface ClickHouseTableDefConfig extends TableDefConfig {
  /** ClickHouse table, view or subquery name (database-qualified if needed) */
  remoteTable: string;
  /** remote column for keyField, when it differs */
  remoteKeyField?: string;
  /** local column name → remote column name or SQL expression, default identity */
  columnMapping?: Record<string, string>;
  /** default 1000ms; 0 disables periodic refresh */
  refreshRateMs?: number;
  /** used when the client sends no sort; the key is always appended */
  defaultSort?: VuuSort;
  /** rows fetched beyond each edge of the range, default = range width */
  prefetch?: number;
  /** cap on range.to; default 1_000_000 (OFFSET cost grows with depth) */
  maxRangeEnd?: number;
  /**
   * Permission filter evaluated in ClickHouse. See §9.3: a
   * permissionFunction whose filter cannot be expressed in SQL is rejected.
   */
  permissionFunction?: PermissionFunction;
}

ModuleFactory.withNameSpace("CLICKHOUSE")
  .addClickHouseTable(
    {
      name: "bigOrders",
      keyField: "orderId",
      remoteTable: "vuu.orders",
      columns: [/* … */],
      links: VisualLinks(),
    },
    clickHouseConnection, // a ClickHouseGateway, shared by the module's tables
  );
```

The module creates a **`ClickHouseTable`** for it. This is a schema-only
`DataTable` / `RowSource`:

| Member                           | Behaviour                                                                |
| -------------------------------- | ------------------------------------------------------------------------ |
| `schema`, `columnMap`, `name`    | from the definition                                                      |
| `rows`, `rowCount`               | `[]`, `0`: there are no local rows                                       |
| `addListener` / `removeListener` | no-ops: nothing is ever emitted                                          |
| `insert` / `update` / `delete`   | throw: the table is read-only                                            |
| `getRowAtKey`                    | `undefined`; callers that need a row go through the engine (§10)         |
| `dataEngine`                     | **new field**: the `ClickHouseDataEngine` viewports on this table must use |
| `provider`                       | `NullProvider`                                                           |

`ViewportContainer.createViewport` currently always passes the default
engine. The one change there: use `table.dataEngine ?? defaultDataEngine`.
`Viewport`'s constructor already accepts a `DataEngine`
(`packages/vuu-server/src/viewport/Viewport.ts:275`).

Schema data types map to ClickHouse types as follows. The mapping is used
when building parameters and converting values:

| Vuu `dataType`                  | ClickHouse                       | Selected as                                     | JS value              |
| ------------------------------- | -------------------------------- | ----------------------------------------------- | --------------------- |
| `string`, `char`                | `String`, `LowCardinality(String)`, `Enum*` | `col`                                  | `string`              |
| `int`                           | `Int8…Int32`, `UInt8…UInt32`     | `col`                                           | `number`              |
| `long`                          | `Int64`, `UInt64`                | `col`                                           | `number` or `bigint` (§8.3) |
| `double`                        | `Float32/64`, `Decimal(…)`       | `toFloat64(col)` for Decimal                    | `number`              |
| `boolean`                       | `Bool`, `UInt8`                  | `col`                                           | `boolean`             |
| `epochtimestamp`                | `DateTime`, `DateTime64(n)`      | `toUnixTimestamp64Milli(toDateTime64(col, 3))`  | `number` (ms)         |

`ClickHouseTable` checks the schema against `DESCRIBE TABLE` once, at
module start. A missing column or an incompatible type fails startup
instead of failing the first query.

## 5. Components

### 5.1 `ClickHouseDataEngine`

```ts
class ClickHouseDataEngine implements DataEngine {
  readonly name = "clickhouse";
  constructor(gateway: ClickHouseGateway, def: ClickHouseTableDef) {}
  createViewport<R>(table: RowSource, options: ViewportOptions<R>) {
    return new ClickHouseViewportEngine(this.#gateway, this.#def, table, options);
  }
}
```

There is one engine per virtualized table, because the engine carries that
table's definition, including the remote name and column mapping.

### 5.2 `ClickHouseViewportEngine`

This implements `ViewportEngine`. Its state:

| Field                        | Purpose                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------- |
| `config`, `range`            | as in `InMemoryViewport`                                                                     |
| `#query: CompiledQuery`      | SQL fragments and params built from config + permission + base + link filters (§9)          |
| `#generation: number`        | incremented whenever `#query` changes; results from an older generation are discarded      |
| `#window: {from, rows, keys}`| the last page fetched: rows for `[from, from + rows.length)`, covering the range + prefetch |
| `#size`                      | last `count()` result                                                                        |
| `#pending: PageResult?`      | a completed fetch not yet applied by `flush()`                                               |
| `#inFlight: AbortController?`| the running fetch, if any                                                                    |
| `#dirtyAfterFlight`          | the range or query changed while a fetch was running, so fetch again when it settles        |
| `#sentKey / #sentRow / #sentSel` | the snapshot of what the client holds (§7)                                              |
| selection state              | §10                                                                                          |
| `#timer`                     | the periodic refresh                                                                         |

Implemented in `packages/vuu-engine-clickhouse/src/ClickHouseViewportEngine.ts`,
with `ClickHouseDataEngine` (§5.1) in the same module. Where it settles
details this document left open, or differs from it:

- **Options.** `ClickHouseViewportOptions` extends `ViewportOptions` with
  `permission` (the permission filter as a `Filter` AST), `prefetch`
  (default 100 rows either side of the range), `refreshRateMs` (default
  1000; `0` turns refresh off), `onFetchError(err, failuresInARow)` and
  `timers` (a clock, replaced in tests). `ClickHouseDataEngine` takes the
  shared settings once and passes them to each viewport.
- **Coalescing.** Triggers schedule the fetch on a microtask, so a
  `CHANGE_VP` and the `CHANGE_VP_RANGE` that follows it in the same tick cost
  one fetch, not two.
- **Columns.** A change of columns starts a new generation, like a change of
  sort or filter. A column the mapping does not know is sent as `null`, as
  the in-memory engine does, instead of failing the query.
- **Decoding** (§8) is in `src/decode.ts`: one converter per column, chosen
  from its kind.
- **Permissions.** `setPermissionFilterSpec(filter)` is the engine method of
  §9.3. A `RowPredicate`, from `permissionFilter` or `setPermissionFilter`,
  cannot be pushed down, so it **fails closed**: no query is sent, the size
  is 0 and an error is logged. Wiring `Viewport` to pass the AST is step 6.
- **Disable.** `setEnabled(false)` stops refreshes, `setEnabled(true)`
  refreshes at once. `Viewport` does not call it yet (step 4).
- **Unsupported.** `groupBy`, `aggregations` and `tree` are ignored with a
  warning, and `config` reports them empty, until step 5 rejects them.
  `selectAll()` leaves the selection unchanged with a warning (§10.2).
  `selectRowRange` across more than the window selects only its two ends,
  until step 7. `rowIndexAt` is always `-1`, and `getRowKeys()` returns the
  window's keys only.
- **Errors.** A failed fetch aborts the other statement of the pair, keeps
  the last window and retries after 1s, 2s, 4s… up to 30s. Refreshes are
  skipped while a retry is due. The user notification after three failures
  (§11) is left to the host, through `onFetchError`.
- **Not checked yet**: how vuu-ui shows rows of a range that arrive after
  `CHANGE_VP_RANGE_SUCCESS` (§6.4). That needs the engine behind a real
  server, from step 4.

### 5.3 `SqlBuilder`

This is a pure module with no I/O, so it is easy to unit test. It turns:

- a filter AST into `{ sql, params }`, with named parameters (§9.1);
- `VuuSort` into `ORDER BY` (§9.2);
- the column list into a `SELECT` projection, with the conversions in §4;
- `(query, offset, limit)` into the page and count statements.

### 5.4 `ClickHouseGateway`

This is a thin wrapper around one `@clickhouse/client` instance, shared by every
virtualized table that uses the same connection. It is implemented in
`packages/vuu-engine-clickhouse/src/ClickHouseGateway.ts`, exported from the
package's `./gateway` entry point so that only code that opens a connection
depends on `@clickhouse/client`. The engine depends on `SqlBackend` alone:

```ts
interface SqlBackend {
  query<Row extends unknown[] = unknown[]>(
    statement: Statement, // { sql, params } from the SQL builder
    options?: {
      signal?: AbortSignal;
      tag?: string; // names the caller in the query id, e.g. "vp-12-g3"
      settings?: SqlSettings;
    },
  ): Promise<Row[]>;
}
```

- The gateway takes either connection options, for a client it creates and
  closes, or a client shared with other code, which it leaves open. The
  connection details come from server configuration or environment
  variables, never from a module's source.
- Every call uses `format: "JSONCompactEachRow"`, so each row is a positional
  array that matches the projection order without re-mapping keys. It also
  passes `query_params` and `abort_signal`.
- A **concurrency limit** (`maxConcurrentQueries`, default 8) protects
  ClickHouse and the HTTP agent. A query is sent at once when a slot is free.
  Otherwise it waits, first come first served. A query whose signal aborts
  while it waits is dropped without being sent.
- Each query gets a `query_id` of the form
  `vuu-<gateway>-<tag>-<n>`, so slow queries can be traced in
  `system.query_log`. `<gateway>` is unique per gateway instance, because
  ClickHouse rejects a query id that is already running.
- **Cancelling.** Aborting the HTTP request does not stop the query on the
  server by default: ClickHouse runs it to the end. The gateway sends
  `cancel_http_readonly_queries_on_client_close = 1`, which makes ClickHouse
  cancel a read-only query when its connection closes. This was checked on
  26.12 (the query leaves `system.processes` within a second), so no
  `KILL QUERY` is needed.
- **Settings.** Defaults of `max_execution_time: 10` and
  `max_result_rows: 100000` can be overridden per gateway or per query. Three
  settings are always sent and cannot be overridden: `readonly: 1`,
  `output_format_json_quote_64bit_integers: 1` (§8.3) and the cancel setting
  above. `readonly: 1` still lets a request set other settings.
- **Errors.** A ClickHouse error becomes a `SqlQueryError` with its `code`,
  `type` (for example `SYNTAX_ERROR`, `READONLY`, `TIMEOUT_EXCEEDED`) and the
  query id. A connection error becomes a `SqlQueryError` with no code. An
  aborted query rejects with an `AbortError`; `isAbortError` tells them
  apart.
- **Logging.** `@clickhouse/client` logs every aborted request at ERROR
  level, and the engine aborts superseded queries routinely. A client the
  gateway creates therefore has its own log off, unless the connection
  options configure one. Every failure still reaches the caller.
- `close()` rejects waiting queries and new ones, lets running ones finish,
  and closes the client if the gateway created it.

`FakeSqlBackend` (exported from the package) is the seam for tests. It
records every query, and either answers it from a responder or leaves it
pending for the test to resolve or reject, so a test decides the order in
which queries finish. An abort rejects a pending query, as the gateway does.

## 6. Query lifecycle

### 6.1 What a fetch does

A fetch runs two statements **concurrently** and waits for both:

```sql
-- count
SELECT count() FROM {remoteTable}
WHERE <where>

-- page
SELECT <projection>, <key> FROM {remoteTable}
WHERE <where>
ORDER BY <sort>, <key> ASC
LIMIT {limit: UInt32} OFFSET {offset: UInt32}
```

Here `<where>` is `(perm) AND (link) AND (base) AND (client)`, leaving out the
empty parts. `offset` is `max(0, range.from - prefetch)`, and `limit` is
`range.to - range.from + 2 * prefetch`.

The alternative is a single statement with `count() OVER ()`. It saves a round
trip, but returns no count when the offset is past the end, and it makes
ClickHouse compute the window over the whole filtered set anyway. Two
statements are simpler. This can be revisited with benchmarks (§14).

If only the range changed, and the count is less than `refreshRateMs` old,
the count query is skipped.

### 6.2 When a fetch is triggered

| Trigger                                                                                    | Generation | Notes                                                              |
| ------------------------------------------------------------------------------------------ | ---------- | ------------------------------------------------------------------ |
| create                                                                                     | new        | the first fetch                                                    |
| `setConfig` changing columns, sort or filter; `setBaseFilter`; `setLinkFilter`; `setPermissionFilter` | new | aborts any fetch in flight                                  |
| `setRange`, when the new range is not inside `#window`, or is within `prefetch / 2` of its edge | same | a running fetch for the same generation is left to finish, then re-evaluated |
| refresh timer                                                                              | same       | skipped if a fetch is in flight or the viewport is disabled        |

A viewport has **at most one fetch in flight**. A trigger that arrives
during a fetch of the same generation sets `#dirtyAfterFlight`. When the fetch
settles, the engine fetches once more for the latest range. A fast scroll
therefore produces one trailing query, not one per `CHANGE_VP_RANGE`.

### 6.3 Applying results

```
fetch settles
  ├─ generation stale → discard
  ├─ error → log, keep the previous window, schedule a retry with backoff (§11)
  └─ ok → #pending = { window, size }
          call onPendingChanges (at most once between flushes)
flush()
  ├─ #pending → #window = pending.window, #size = pending.size
  └─ collect() against the snapshot (§7)
```

### 6.4 Synchronous methods and the contract

The `ViewportEngine` methods are synchronous and return a `ViewportBatch`. The
engine answers from what it already has and lets a fetch deliver the rest:

- `setRange(r)`:
  - if `r` is inside `#window`, return the rows straight away (with the snapshot
    shift from [§15](./data-engine-internals.md#15-producing-client-updates)).
    Because of the prefetch, most scrolls of a page or so are served at once,
    with no database round trip. That is better than Scala, which queries on
    every range change.
  - otherwise, return the overlap that is held, with `size` unchanged, and
    schedule a fetch. Rows arriving after `CHANGE_VP_RANGE_SUCCESS`
    is already normal for the server (flushes are deferred), so the client
    handles it. Confirm the placeholder-row behaviour in vuu-ui during step 3.
- `setConfig`, `setBaseFilter`, `setLinkFilter`, `setPermissionFilter`: the
  current window no longer describes the query. These return an empty batch
  with the previous `size`, keep the snapshot as it is, and start a fetch of
  the new generation. When it lands, `flush()` replaces every row that changed,
  so the client sees one clean update rather than an empty grid that then
  flickers back.
- `getCurrentRange()` returns everything in the window that overlaps the range.
  On create this is empty. The first fetch fills it, which takes one round trip.
- `size` is the last count, or `0` before the first fetch.

This makes the engine asynchronous **in practice** without changing the
contract. The only visible difference is latency, and the server already
copes with data arriving later, through `onPendingChanges`.

### 6.5 Refresh

`refreshRateMs` defaults to 1000, not Scala's 250. Each viewport costs two
queries per refresh, and the client is usually showing 30–100 rows, so a
slower default is safer. It can be set per table.

- Timers are per viewport but aligned to a shared tick (`Math.ceil(now /
  rate)`), so N viewports on one table make their requests in a burst that the
  gateway semaphore smooths, not N uncoordinated streams.
- A disabled viewport (`DISABLE_VP`) stops its timer. On re-enable, the
  server calls `getCurrentRange()` as it does today, and the engine starts a
  refresh.
- `destroy()` clears the timer and aborts any fetch in flight.

An optional **change probe** could make idle tables cheaper: a cheap query
such as `SELECT max(vuuUpdatedTimestamp)` or a row count on a
`ReplacingMergeTree` version column, run before the page query. The page would
then be refetched only when the probe changed. This is listed as future work
(§14).

## 7. Producing client updates

The snapshot approach of `InMemoryViewport` is reused. It compares, for each
position in the range, what the client holds with what the window now
holds. The difference is that a fetch always produces **new row arrays**, so
comparing references would send every row on every refresh. Instead:

- a position is emitted if its key differs, its `sel` differs, or its values
  differ (`shallowEqual` over the projected values);
- to keep this cheap, each fetched row keeps its decoded value array, and the
  comparison runs only over positions inside the range, not the prefetch
  margin. That is `O(range × columns)` per refresh, about 100 × 20
  comparisons, which is negligible next to the HTTP round trip.

`ts` comes from the `vuuUpdatedTimestamp` column when the definition maps one
(fetched even when it is not projected), otherwise `0`, following
[§16](./data-engine-internals.md#row-timestamp).

`rowIndex` is the absolute position, `from + i`. `rowKey` is `String(key)`.

## 8. Decoding results

### 8.1 Format

`JSONCompactEachRow` with `resultSet.json()` returns `unknown[][]`. The last
element of each row is the key. Column positions are fixed by the projection, so
decoding is a loop of per-column converters that `SqlBuilder` chooses from the
schema.

For large pages, `resultSet.stream()` could decode while rows arrive, but
pages are small (about 100–3000 rows), so `json()` is enough.

### 8.2 Nulls

Nullable columns come back as `null`. The in-memory engine and the client
already handle `null` cell values.

### 8.3 64-bit integers

Recent ClickHouse versions do not quote 64-bit integers in JSON output:
`output_format_json_quote_64bit_integers` is `0` by default (checked on
26.12). `JSON.parse` would then round values beyond 2^53. The gateway
therefore **always** sets it to `1`, and the decoder converts the quoted
values itself:

- a value within ±(2^53−1) becomes a `number`;
- otherwise it becomes a `bigint` internally, and is emitted through
  `toProtocolValue` as a decimal string, exactly as
  [§16 BigInt values](./data-engine-internals.md#bigint-values) describes.

Keys are always handled as strings, so 64-bit keys need no special care.

## 9. Pushing the query down to SQL

### 9.1 Filter AST to SQL

The client filter, the base filter and the filter form of the permission
filter are all `Filter` ASTs from `@vuu-ui/vuu-filter-parser`. This is the same
input `compileFilter` (`packages/vuu-viewport/src/filter.ts`) works from.
`SqlBuilder.filterToSql(ast, mapping, schema)` walks it:

| Vuu op     | SQL                                                                   | Notes                                                              |
| ---------- | --------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `and`/`or` | `(a) AND (b)` / `(a) OR (b)`                                          |                                                                    |
| `=` / `!=` | `c = {p:T}` / `c != {p:T}`                                            | `T` from the column's ClickHouse type                              |
| `> >= < <=`| `c > {p:T}` …                                                         | SQL comparison is false for `NULL`, as `compileFilter` is          |
| `in`       | `has({p:Array(T)}, c)`                                                | one array parameter, whatever the number of values; values of the wrong type are dropped |
| `starts`   | `startsWith(lowerUTF8(c), {p:String})`                                | the value is lowercased in JS, to match `compileFilter`            |
| `ends`     | `endsWith(lowerUTF8(c), {p:String})`                                  |                                                                    |
| `contains` | `position(lowerUTF8(c), {p:String}) > 0`                              | avoids escaping `%` and `_` for `ILIKE`                            |
| unknown column or op | the whole filter becomes `0` (no rows) and a warning is logged | matches `rejectAll`                                           |

- Values are never put into the SQL text. They always travel as `query_params`.
  Column names come only from the table definition's mapping, never from the
  client, so the generated SQL contains no client-supplied identifiers.
- `{ asLong }` literals are unwrapped, as `normalizeValue` does.
- A value of the wrong type for its column (a number against a string
  column, say) makes `=`, relational and pattern clauses match nothing and
  `!=` match everything, as strict equality does in `compileFilter`. On a
  `Nullable` column, `!=` also matches `NULL`.
- Implemented in `packages/vuu-engine-clickhouse/src/filterToSql.ts`.
- Timestamps: a filter on an `epochtimestamp` column compares numbers
  (epoch ms) with `fromUnixTimestamp64Milli({p:Int64})`.
- The output matches `compileFilter` on the same data. This is checked by a
  cross-engine property test (§12).

### 9.2 Sort

`ORDER BY` uses the mapped column for each `sortDef`, `ASC` or `DESC`. Then
comes the key, `ASC`, as a tie-break **always**. Without it, `LIMIT/OFFSET` pages
are not stable and rows can repeat or go missing between pages. With no
sort, the engine uses `defaultSort` if set, otherwise the key alone.

Nulls sort first ascending and last descending (`NULLS FIRST` / `NULLS
LAST`), as in the in-memory engine. ClickHouse compares strings by bytes,
which for UTF-8 gives the same order as the in-memory engine's code unit
comparison, except for characters outside the Basic Multilingual Plane. Sorting by
an `Enum` column sorts by the enum's numeric value, so enum columns are
selected and sorted as `toString(c)`.

### 9.3 Permission filter

This is the one structural change outside the engine. Today a
`PermissionFilter` produces only a `RowPredicate`
(`packages/vuu-server/src/core/filter/PermissionFilter.ts`), and a closure
cannot be translated to SQL. The proposal adds an optional method:

```ts
interface PermissionFilter {
  createPredicate(columnMap: ColumnMap): RowPredicate;
  /** The same restriction as a filter AST, if it can be expressed as one. */
  toFilter?(): Filter | undefined;
}
```

- `ContainsPermissionFilter(column, values)` → `{ op: "in", column, values }`;
  an empty set → a filter that matches nothing.
- `PermissionFilterChain` → `and` of its parts; `undefined` if any part
  returns `undefined`.
- `RowPermissionFilter(predicate)` → `undefined`.
- `AllowAll` → no filter; `DenyAll` → matches nothing.

In `Viewport`, when the engine is a ClickHouse engine, the permission filter
is passed as an AST through a new engine method,
`setPermissionFilterSpec(filter)`, instead of as a predicate. If `toFilter()`
returns `undefined`, the viewport **fails closed**: it is created but sees no
rows, and an error is logged that names the table. A permission filter must
never be ignored silently.

`Viewport.isRowKeyPermitted` and `Viewport.selectedKeys` re-check rows
against the predicate through `table.getRowAtKey`
(`Viewport.ts:392`, `Viewport.ts:440`). For a virtualized table there are no
rows to check, and every row the engine returns has already passed the SQL
permission filter. So both short-circuit when the engine reports
`capabilities.permissionFilteredAtSource` (§10.3).

### 9.4 Link filter

`setLinkFilter({ column, values })` becomes `c IN {link:Array(T)}`, a new
generation, and a refetch. This gives visual links where the ClickHouse table
is the **child**, for example an in-memory `parentOrders` table driving a
ClickHouse `fills` table. Values are passed as one array parameter, so a large
selection does not make the SQL text large. However, `@clickhouse/client`
sends `query_params` in the request URL, so a very large selection could
exceed URL length limits. Above a threshold (e.g. 1,000 values) the engine
sends the values as an external-data table (`… IN link_values`) in the
request body, or rejects the link.

## 10. Selection

### 10.1 Explicit selection

Selection is a set of keys, as in the in-memory engine. The only rows a client
can click on are rows it has been sent, and those are all in `#window`. So
when a key is selected, the engine **captures that row's values** into a
`#selectedRows: Map<key, row>`.

- `getSelectedRowKeys()` / `selectedKeys` come from the map.
- `getSelectedValues(column)` is synchronous in the contract. It is answered
  from the captured rows. This is what a parent-side visual link needs, so the
  ClickHouse table can also be the **parent** of a link.
- `selectRowRange(from, to)` needs every key between two positions. If both
  ends are inside `#window`, it is synchronous. If the span is wider than the
  window, it is still applied to the keys in the window, and a fetch of the
  keys and linked values over the full span (capped at 10,000 keys)
  completes the selection asynchronously and raises `onSelectionChange` again.
- A refresh updates the captured values of selected rows that appear in the
  new window. A selected row that no longer matches the filter stays selected
  until the selection changes. This is documented behaviour.

### 10.2 Select all

`SELECT_ALL` is **rejected** in the first version, and the server replies
`SELECT_ALL_REJECT` with a reason. A live select-all over millions of
rows cannot give a synchronous `getSelectedValues`, and most RPCs that act on
a selection would then need the whole table. A later version could support it
in a limited way:

- `selectedRowCount` = `size` − exceptions;
- `getSelectedValues` backed by `SELECT DISTINCT col … WHERE <where> LIMIT n`;
- RPC handlers given the filter instead of a list of keys.

### 10.3 Capabilities

The server needs to know what an engine can do, so that it can reject
requests cleanly instead of failing deep inside. This adds an optional field to
`ViewportEngine`:

```ts
interface EngineCapabilities {
  groupBy: boolean;           // false → CREATE_VP/CHANGE_VP with groupBy rejected
  tree: boolean;              // false → tree rejected
  selectAll: boolean;         // false → SELECT_ALL_REJECT
  permissionFilteredAtSource: boolean; // Viewport skips predicate re-checks
  asyncUniqueValues: boolean; // typeahead uses getUniqueValuesAsync
}
```

`InMemoryViewport` leaves it undefined, which means "everything, synchronous".
`validateTree` (`packages/vuu-server/src/viewport/ViewportTree.ts`) and the
`CREATE_VP` / `CHANGE_VP` / `SELECT_ALL` handlers read it.

## 11. Other server interactions

- **Typeahead.** RPC handlers may already return a `Promise<RpcResult>`
  (`packages/vuu-server/src/net/rpc/Rpc.ts:28`). `ViewPortTypeaheadRpcHandler`
  gains an async path: if the engine has `asyncUniqueValues`, it awaits
  `getUniqueValuesAsync(column, starts, limit)`, which runs:
  ```sql
  SELECT DISTINCT c FROM t WHERE <where> AND startsWith(lowerUTF8(c), {p:String})
  ORDER BY c LIMIT {limit:UInt32}
  ```
  The synchronous `getUniqueValues` returns distinct values from `#window`, as a
  fallback.
- **Table-level typeahead** (no viewport): `ClickHouseTable.columnValueProvider`
  runs the same query without the viewport's where clause, but with the user's
  permission filter. That is why it needs the session's user, which the RPC
  params already carry.
- **Export** (`ViewportExports`) snapshots `engine.getRowKeys()` and table rows.
  For ClickHouse the export streams instead: an engine hook `exportRows(columns)`
  returns an async iterator over `resultSet.stream()` with the viewport's where
  and order by clauses, subject to a row limit. `getRowKeys()` itself returns only the
  window's keys and logs a warning when it is called on a virtualized
  viewport.
- **Menu RPCs on selected rows.** Handlers that call
  `table.getRowAtKey(key)` for the selected keys receive `undefined` from a
  `ClickHouseTable`. The proposal adds `Viewport.getSelectedRows()`, which for
  this engine returns the captured rows (§10.1). Handlers written for
  virtualized tables use it. Existing in-memory modules are unaffected.
- **Errors.** A failed fetch keeps the last good window and retries with
  exponential backoff (1s → 30s). After three consecutive failures the server
  sends the viewport's user one notification through the existing
  notification service, and logs when a fetch succeeds again. The grid keeps showing
  stale data rather than going blank.
- **Limits.** `CHANGE_VP_RANGE` beyond `maxRangeEnd` is clamped, as with
  Scala's `RangeSettings`. Deep `OFFSET`s get slower roughly linearly, and for
  very deep scrolls a keyset ("seek") strategy is future work (§14).

## 12. Testing

- **`SqlBuilder` unit tests**: every filter op, nesting, parameter typing,
  column mapping, sort with tie-break, and the empty-filter cases.
- **Cross-engine property test**: the same seeded data is loaded into an
  in-memory `Table` and into ClickHouse. Random filters and sorts are
  generated, and the engine outputs must be identical: size and the rows of a
  random window. This is the equivalent of the randomized consistency tests in
  [§21](./data-engine-internals.md#21-testing-and-benchmarks).
- **Engine tests against a fake `SqlBackend`**, which make timing
  deterministic:
  - generations: a slow stale fetch must not overwrite a newer one;
  - range changes during a fetch cause exactly one trailing fetch;
  - the diff sends only changed rows;
  - selection capture, `destroy()` aborting, disable/enable.
- **Integration tests against a real ClickHouse** (a Docker container, which
  is skipped when `CLICKHOUSE_URL` is not set): protocol-level tests through
  `CoreServerApiHandler`, like `ClickHouseWSApiTest` in Scala.
- **Benchmarks**: a `tools/benchmarks` adapter measuring the time from
  `setRange` to the rows being published, refresh cost at 10M rows, and
  gateway behaviour with 50 concurrent viewports.

## 13. Later: grouping

ClickHouse is good at aggregation, so `GROUP BY` is a natural next step,
though not part of this proposal:

- For each expanded level, run `SELECT g1…gk, count(), <aggs> … GROUP BY g1…gk`
  with `WHERE` clauses that restrict it to expanded parents, then
  flatten it into the visible tree on the server.
- Leaf rows under an expanded group are fetched with the group's values
  added to the where clause and the usual `LIMIT/OFFSET`.
- The tree-column layout and `$root|…` keys from
  [§16](./data-engine-internals.md#grouped-rows) stay as they are.

The hard part is windowing over a tree whose flattened size is known only
after counting every expanded node. This needs its own design once the
flat engine is in use.

## 14. Open questions and future work

1. **Count cost.** `count()` with a selective `WHERE` over a very large table
   may cost more than the page query. Options: reuse the count across range-only
   changes (already planned), refresh it less often than the page, or use
   `max_rows_to_read` with an approximate "≥ N" size.
2. **Change probe** (§6.5), to avoid refetching idle tables.
3. **Keyset pagination** for deep scrolls: `WHERE (sortCols, key) > (…)`
   seeded from the window edge, instead of a large `OFFSET`.
4. **Single-statement fetch** with `count() OVER ()`: decide by benchmark.
5. **Shared queries**: viewports with identical where, order and range (for
   example many users on the same blotter) could share a fetch. This is worth
   doing only if benchmarks show it is needed.
6. **Push updates**: a provider could consume a Kafka topic or a ClickHouse
   `LIVE VIEW` replacement and call `onPendingChanges` for viewports whose
   window contains a changed key, reducing polling to a fallback.
7. **Browser hosting**: the engine depends on an `SqlBackend`, not on Bun, so
   it could run in the browser against ClickHouse's HTTP interface. Whether
   that is desirable is a question about credentials and permissions, not
   about the code.

## 15. Work breakdown

| Step | Change                                                                                             | Size |
| ---- | -------------------------------------------------------------------------------------------------- | ---- |
| 1    | `SqlBuilder`: filter → SQL, sort, projection, with unit tests                                      | S    |
| 2    | `ClickHouseGateway` + `SqlBackend` fake                                                            | S    |
| 3    | `ClickHouseViewportEngine`: window, generations, snapshot diff, refresh, with fake-backend tests   | M    |
| 4    | `ClickHouseTable`, `addClickHouseTable`, `table.dataEngine` in `ViewportContainer`, schema check   | S    |
| 5    | `EngineCapabilities` and the rejections they drive (groupBy, tree, select all)                    | S    |
| 6    | `PermissionFilter.toFilter`, fail-closed, skipping predicate re-checks                             | S    |
| 7    | Selection capture, parent and child visual links                                                  | S    |
| 8    | Async typeahead, streaming export, `getSelectedRows`                                              | M    |
| 9    | Demo module (`apps/vuu-demo`) with a Docker ClickHouse and a generated 10M-row orders table, integration tests, benchmarks | M |

Steps 1–4 give a working, read-only, filterable and sortable virtualized
grid. Steps 5–7 make it safe and at parity with Scala. Steps 8–9 go beyond it.
