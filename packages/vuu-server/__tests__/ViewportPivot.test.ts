import { describe, expect, test } from "bun:test";
import { Columns, TableDef, VuuUser } from "@heswell/vuu-server";
import type { VuuViewportCreateRequest } from "@vuu-ui/vuu-protocol-types";
import { InMemDataTable } from "../src/core/table/InMemDataTable";
import { TableContainer } from "../src/core/table/TableContainer";
import type { ViewServerModule } from "../src/core/module/VsModule";
import { FEATURE_PIVOT } from "../src/features";
import {
  ChangeViewPortSuccess,
  CreateViewPortSuccess,
} from "../src/net/Messages";
import { isClientRequestError } from "../src/net/ClientRequestError";
import { DefaultMessageHandler } from "../src/net/ClientConnectionCreator";
import type { Channel } from "../src/net/ws/Channel";
import type { FlowController } from "../src/net/flowcontrol/FlowController";
import { JoinTableProvider } from "../src/provider/JoinTableProvider";
import type { ProviderContainer } from "../src/provider/ProviderContainer";
import { OutboundRowPublishQueue } from "../src/util/PublishQueue";
import {
  flushViewports,
  ViewPortUpdate,
  type Viewport,
} from "../src/viewport/Viewport";
import { ViewportContainer } from "../src/viewport/ViewportContainer";
import type { WithPivot } from "../src/viewport/ViewportPivot";

const SUM = 1;

type CreateRequest = WithPivot<VuuViewportCreateRequest>;

const setup = () => {
  const tableDef = TableDef({
    name: "trades",
    keyField: "id",
    columns: Columns.fromNames(
      "id:string",
      "trader:string",
      "ccy:string",
      "qty:int",
    ),
  });
  tableDef.setModule({ name: "TEST" } as ViewServerModule);
  const trades = new InMemDataTable(tableDef, new JoinTableProvider());
  trades.insert(["t1", "alice", "USD", 100]);
  trades.insert(["t2", "alice", "EUR", 50]);
  trades.insert(["t3", "bob", "USD", 30]);

  const tableContainer = new TableContainer(new JoinTableProvider());
  tableContainer.addTable(trades);
  const viewportContainer = new ViewportContainer(
    tableContainer,
    {} as ProviderContainer,
  );
  const queue = new OutboundRowPublishQueue();
  const session = { sessionId: "session-1", channelId: "channel-1" };

  const createRequest = (request: Partial<CreateRequest> = {}) =>
    ({
      type: "CREATE_VP",
      table: trades.tableDef.asVuuTable,
      aggregations: [{ column: "qty", aggType: SUM }],
      columns: ["trader", "qty"],
      filterSpec: { filter: "" },
      groupBy: ["trader"],
      range: { from: 0, to: 100 },
      sort: { sortDefs: [] },
      pivot: { pivotBy: ["ccy"] },
      ...request,
    }) as CreateRequest;

  const createViewport = (request: Partial<CreateRequest> = {}) => {
    const vp = viewportContainer.create(
      "req-1",
      VuuUser("steve"),
      session,
      queue,
      trades,
      createRequest(request),
    );
    vp.postDataForCurrentRange();
    return vp;
  };

  /** queued updates, as [type, index or columns, data] */
  const updates = () =>
    (queue.popUpTo(1000) as ViewPortUpdate[]).map(
      ({ vpUpdate, index, data, pivotColumns }) =>
        vpUpdate === "PIVOT_COLUMNS"
          ? [vpUpdate, pivotColumns!.map((c) => c.name)]
          : vpUpdate === "SIZE"
            ? [vpUpdate]
            : [vpUpdate, index, data],
    );

  return { createRequest, createViewport, queue, trades, updates };
};

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return isClientRequestError(error) ? error.reason : error;
  }
  return undefined;
};

describe.skipIf(!FEATURE_PIVOT)("Viewport (server) pivot", () => {
  test("rows carry the pivot columns after the requested columns", () => {
    const { createViewport, updates } = setup();
    const vp = createViewport();
    expect(vp.pivotColumns.map((c) => c.name)).toEqual([
      "EUR/qty/sum",
      "USD/qty/sum",
    ]);
    // the CREATE_VP reply carries the columns, so none are queued
    expect(updates()).toEqual([
      ["SIZE"],
      ["ROW", 0, [1, false, "$root|alice", true, "alice", 2, "alice", 150, 50, 100]],
      ["ROW", 1, [1, false, "$root|bob", true, "bob", 1, "bob", 30, "", 30]],
    ]);
  });

  test("CREATE_VP_SUCCESS echoes pivot, with the pivot columns", () => {
    const { createRequest, createViewport } = setup();
    const vp = createViewport();
    const reply = CreateViewPortSuccess(
      vp.id,
      "trades",
      createRequest(),
      vp.pivotColumns,
    );
    expect(reply.pivot).toEqual({ pivotBy: ["ccy"] });
    expect(reply.pivotColumns?.[0]).toEqual({
      name: "EUR/qty/sum",
      pivotValues: ["EUR"],
      column: "qty",
      aggType: SUM,
    });
    const unpivoted = CreateViewPortSuccess(
      vp.id,
      "trades",
      createRequest({ pivot: undefined }),
    );
    expect("pivot" in unpivoted).toBe(false);
    expect("pivotColumns" in unpivoted).toBe(false);
  });

  test("a new value queues VP_PIVOT_COLUMNS ahead of the rows, dropping stale rows", () => {
    const { createViewport, trades, updates } = setup();
    createViewport();
    updates();
    // a row update, still queued when the columns change
    trades.processUpdate("t3", ["t3", "bob", "USD", 40]);
    flushViewports();
    trades.insert(["t4", "carol", "GBP", 5]);
    flushViewports();
    expect(updates()).toEqual([
      ["PIVOT_COLUMNS", ["EUR/qty/sum", "GBP/qty/sum", "USD/qty/sum"]],
      ["SIZE"],
      ["ROW", 0, [1, false, "$root|alice", true, "alice", 2, "alice", 150, 50, "", 100]],
      ["ROW", 1, [1, false, "$root|bob", true, "bob", 1, "bob", 40, "", "", 40]],
      ["ROW", 2, [1, false, "$root|carol", true, "carol", 1, "carol", 5, "", 5, ""]],
    ]);
  });

  test("CHANGE_VP adds and removes the pivot, the reply carrying the columns", () => {
    const { createRequest, createViewport, updates } = setup();
    const vp = createViewport({ pivot: undefined });
    updates();
    const { type, table, range, ...options } = createRequest();
    vp.changeViewport(options);
    expect(
      ChangeViewPortSuccess(vp.id, options, vp.pivotColumns).pivotColumns?.map(
        (c) => c.name,
      ),
    ).toEqual(["EUR/qty/sum", "USD/qty/sum"]);
    expect(updates().map(([type]) => type)).toEqual(["SIZE", "ROW", "ROW"]);

    const { pivot, ...unpivoted } = options;
    vp.changeViewport(unpivoted);
    expect(vp.pivotColumns).toEqual([]);
    expect("pivot" in ChangeViewPortSuccess(vp.id, unpivoted)).toBe(false);
    expect(updates()).toEqual([
      ["SIZE"],
      ["ROW", 0, [1, false, "$root|alice", false, "alice", 2, "alice", 150]],
      ["ROW", 1, [1, false, "$root|bob", false, "bob", 1, "bob", 30]],
    ]);
  });

  test("an invalid pivot is refused", () => {
    const { createViewport } = setup();
    expect(
      refusal(() => createViewport({ pivot: { pivotBy: ["nope"] } })),
    ).toBe("pivotBy column nope is not a column of trades");
    expect(refusal(() => createViewport({ groupBy: [] }))).toBe(
      "pivot needs groupBy",
    );
    expect(refusal(() => createViewport({ aggregations: [] }))).toBe(
      "pivot needs aggregations",
    );
    expect(
      refusal(() => createViewport({ pivot: { pivotBy: ["trader"] } })),
    ).toBe("trader cannot be both a groupBy and a pivotBy column");
    expect(refusal(() => createViewport({ pivot: { pivotBy: [] } }))).toBe(
      "pivot needs at least one pivotBy column",
    );
  });

  test("a pivot over 100 columns is refused, and CHANGE_VP leaves the viewport as it was", () => {
    const { createRequest, createViewport, trades } = setup();
    for (let i = 0; i < 101; i++) {
      trades.insert([`x${i}`, "dave", `C${i}`, 1]);
    }
    expect(refusal(() => createViewport())).toBe(
      "pivot has more than 100 columns",
    );
    const vp = createViewport({ pivot: undefined });
    const { type, table, range, ...options } = createRequest();
    expect(refusal(() => vp.changeViewport(options))).toBe(
      "pivot has more than 100 columns",
    );
    expect(vp.engine.config.pivot).toBeUndefined();
    expect(vp.pivotColumns).toEqual([]);
  });
});

describe.skipIf(!FEATURE_PIVOT)("outbound pivot columns", () => {
  const vp = (id: string) =>
    ({ id, requestId: "req-1", size: 10, range: { from: 0, to: 10 } }) as
      unknown as Viewport;
  const row = (viewport: Viewport, index: number, value: number) =>
    ViewPortUpdate("req-1", viewport, null, index, "ROW", -1, `k${index}`, 0, [
      value,
    ]);
  const pivotColumns = (viewport: Viewport, names: string[]) => {
    const update = ViewPortUpdate(
      "req-1",
      viewport,
      null,
      -1,
      "PIVOT_COLUMNS",
      -1,
      "PIVOT_COLUMNS",
    );
    update.pivotColumns = names.map((name) => ({
      name,
      pivotValues: [name],
      column: "qty",
      aggType: SUM,
    }));
    return update;
  };

  test("the queue drops a viewport's updates, and merges column changes", () => {
    const queue = new OutboundRowPublishQueue();
    const vp1 = vp("vp1");
    const vp2 = vp("vp2");
    queue.pushHighPriority(row(vp1, 0, 1));
    queue.pushHighPriority(row(vp2, 0, 2));
    queue.pushHighPriority(row(vp1, 1, 3));
    queue.discardViewport(vp1);
    queue.pushHighPriority(pivotColumns(vp1, ["A"]));
    queue.pushHighPriority(row(vp1, 0, 4));
    queue.pushHighPriority(pivotColumns(vp1, ["A", "B"]));
    expect(queue.length).toBe(3);
    expect(
      queue.popUpTo(10).map((u) => [u.vp.id, u.vpUpdate, u.pivotColumns?.length]),
    ).toEqual([
      ["vp2", "ROW", undefined],
      ["vp1", "PIVOT_COLUMNS", 2],
      ["vp1", "ROW", undefined],
    ]);
  });

  test("VP_PIVOT_COLUMNS is sent between the rows before it and after it", () => {
    const queue = new OutboundRowPublishQueue();
    const vp1 = vp("vp1");
    const vp2 = vp("vp2");
    queue.pushHighPriority(row(vp2, 0, 1));
    queue.pushHighPriority(pivotColumns(vp1, ["A"]));
    queue.pushHighPriority(row(vp1, 0, 2));
    const sent: string[] = [];
    const channel = {
      send: (msg: string) => sent.push(msg),
    } as unknown as Channel;
    const flowController = {
      process() {},
      shouldSend: () => ({ type: "BATCHSIZE", size: 300 }),
    } as unknown as FlowController;
    DefaultMessageHandler(
      channel,
      queue,
      VuuUser("test"),
      { sessionId: "s1", channelId: "c1" } as never,
      {} as never,
      flowController,
      {} as never,
      {} as never,
    ).sendUpdates();
    const bodies = sent.map((json) => JSON.parse(json).body);
    expect(bodies.map((body) => body.type)).toEqual([
      "TABLE_ROW",
      "VP_PIVOT_COLUMNS",
      "TABLE_ROW",
    ]);
    expect(bodies[0].rows[0].viewPortId).toBe("vp2");
    expect(bodies[1]).toEqual({
      type: "VP_PIVOT_COLUMNS",
      viewPortId: "vp1",
      pivotColumns: [
        { name: "A", pivotValues: ["A"], column: "qty", aggType: SUM },
      ],
    });
    expect(bodies[2].rows[0].viewPortId).toBe("vp1");
  });
});

describe.skipIf(FEATURE_PIVOT)("Viewport (server) pivot, in a build without the feature", () => {
  test("pivot is ignored and not echoed: the viewport is grouped", () => {
    const { createRequest, createViewport, updates } = setup();
    const vp = createViewport();
    expect(vp.pivotColumns).toEqual([]);
    expect(updates()).toEqual([
      ["SIZE"],
      ["ROW", 0, [1, false, "$root|alice", false, "alice", 2, "alice", 150]],
      ["ROW", 1, [1, false, "$root|bob", false, "bob", 1, "bob", 30]],
    ]);
    const reply = CreateViewPortSuccess(vp.id, "trades", createRequest());
    expect("pivot" in reply).toBe(false);
    expect("pivotColumns" in reply).toBe(false);
  });
});
