# Feature flags

The baseline of the server packages is compatibility with the Scala Vuu
server. Features that go beyond it are behind build-time flags, so a build can
leave them out and behave as Scala Vuu does.

## Features

Every feature is listed in [`scripts/features.ts`](../../scripts/features.ts).

| Feature          | Constant                          | Packages                                    | What it adds                                                         |
| ---------------- | --------------------------------- | ------------------------------------------- | -------------------------------------------------------------------- |
| `tree`           | `__VUU_FEATURE_TREE__`            | vuu-viewport, vuu-server, vuu-data-engine-local | The parent-key `tree` option on `CREATE_VP`, `CHANGE_VP` and `EngineDataSource` |
| `pivot`          | `__VUU_FEATURE_PIVOT__`           | vuu-viewport, vuu-server, vuu-data-engine-local | The `pivot` option on `CREATE_VP`, `CHANGE_VP` and `EngineDataSource`, and the `VP_PIVOT_COLUMNS` message |
| `viewportExport` | `__VUU_FEATURE_VIEWPORT_EXPORT__` | vuu-server                                  | The `EXPORT_VIEWPORT` rpc and the `/api/export/<id>` HTTP route      |

Server API that doesn't change the protocol, such as session stats, is not
behind a flag.

## Profiles and specs

- `full`: every feature. This is the default, and what is published:
  `npm run pub` and `npm run release:vuu-ui` always build `full`.
- `compat`: no features, the Scala Vuu baseline.

A spec is a profile followed by features to add or remove: `compat,tree` or
`full,-viewportExport`. A spec that starts with a feature builds on `compat`.

## Building and testing

```bash
npm run build:packages -- --features compat
```

```bash
npm run test:compat
```

```bash
npm run test:features -- compat,tree
```

`build:packages` also reads `VUU_FEATURES` when `--features` isn't given. CI
runs the tests under `full` and `compat`, and builds the flagged packages with
`compat`.

## How a flag works

Each package that reads a flag has a `src/features.ts`:

```ts
declare const __VUU_FEATURE_TREE__: boolean | undefined;

export const FEATURE_TREE: boolean =
  typeof __VUU_FEATURE_TREE__ === "undefined" ? true : __VUU_FEATURE_TREE__;
```

The builder replaces the constant: rslib through `source.define` in the
package's `rslib.config.ts`, and Bun through `bun test --define` (or `bun
--define`) when running source. With no define, a feature is on, so running
source in the workspace works as before. A build with a feature off folds
`FEATURE_TREE` to `false` and drops the code behind it. Cross-package imports
are external in a build, so each package has its own `features.ts` and
doesn't import another package's flags.

An application can tell which features a vuu-server build has from
`vuuServerFeatures`. vuu-viewport exports `FEATURE_TREE` and `FEATURE_PIVOT`.

## Compat behaviour

A feature that is off behaves as Scala Vuu, not as an error of its own:

- `tree`: a `tree` field on `CREATE_VP` or `CHANGE_VP` is ignored, as an
  unknown field, and isn't echoed in the success reply. The viewport is flat.
  `EngineDataSource` ignores `tree` in the same way.
- `pivot`: a `pivot` field on `CREATE_VP` or `CHANGE_VP` is ignored, as an
  unknown field, and isn't echoed in the success reply. The viewport is
  grouped by its `groupBy` and `aggregations`, with no pivot columns, and
  `VP_PIVOT_COLUMNS` is never sent. `EngineDataSource` ignores `pivot` in the
  same way.
- `viewportExport`: `EXPORT_VIEWPORT` goes to the viewport's service like any
  other rpc, which rejects it as unknown. The HTTP route isn't registered.

Public exports stay the same in every build: `ParentTree`, `ViewportExports`
and `createViewportExportHttpHandler` are still exported, but nothing in the
server uses them when their feature is off.

## Adding a feature

1. Add it to `FEATURES` in `scripts/features.ts`, with its constant and
   packages.
2. Add its constant to `src/features.ts` of each package that reads it, and to
   `vuuServerFeatures` for vuu-server. Add `source.define` to the package's
   `rslib.config.ts` if it has none yet.
3. Check the flag where a request or config enters, where an rpc is
   dispatched or where a route is registered, not deep in the code.
4. Put the feature's tests in `describe.skipIf(!FEATURE_X)`, and its compat
   behaviour in `describe.skipIf(FEATURE_X)`.
5. Add it to the table above.
