import type {
  RpcResult,
  DeselectAllSuccess as VuuDeselectAllSuccess,
  DeselectRowSuccess as VuuDeselectRowSuccess,
  SelectAllReject as VuuSelectAllReject,
  SelectAllSuccess as VuuSelectAllSuccess,
  SelectRowSuccess as VuuSelectRowSuccess,
  SelectRowRangeSuccess as VuuSelectRowRangeSuccess,
  ServerMessageBody,
  ServerToClientError,
  ServerToClientHeartBeat,
  ServerToClientTableRows,
  VuuColumnDataType,
  VuuLinkDescriptor,
  VuuLoginSuccessResponse,
  VuuMenu,
  VuuMenuItem,
  VuuRpcMenuAction,
  VuuRpcMenuError,
  VuuRpcMenuSuccess,
  VuuRpcServiceResponse,
  VuuTable,
  VuuTableListResponse,
  VuuTableMetaResponse,
  VuuViewportCreateFailResponse,
  VuuViewportChangeRequest,
  VuuViewportChangeResponse,
  VuuViewportCreateRequest,
  VuuViewportCreateSuccessResponse,
  VuuViewportMenusResponse,
  VuuViewportRangeResponse,
  VuuViewportVisualLinksResponse,
} from "@vuu-ui/vuu-protocol-types";
import { requestedTree, type WithTree } from "../viewport/ViewportTree";
import type { PivotColumn } from "@heswell/vuu-viewport";
import {
  requestedPivot,
  type VuuViewportPivotColumns,
  type WithPivot,
  type WithPivotColumns,
} from "../viewport/ViewportPivot";
import { RowUpdate } from "./row/RowUpdate";
import type { LoginSuccessOptions } from "./LoginSuccess";

/**
 * RPC response as sent by this server. The protocol type narrows rpcName to
 * the typeahead methods, but any registered RPC can be answered.
 */
export type RpcResponse = Omit<VuuRpcServiceResponse, "error" | "rpcName"> & {
  error?: unknown;
  rpcName: string;
};

export type ViewServerMessageBody =
  | ServerMessageBody
  | RpcResponse
  | VuuViewportPivotColumns;

export interface ViewServerMessage {
  body: ViewServerMessageBody;
  module: string;
  requestId: string;
  sessionId: string;
}

export const HeartBeat = (ts: number): ServerToClientHeartBeat => ({
  ts,
  type: "HB",
});

export const JsonViewServerMessage = (
  requestId: string,
  sessionId: string,
  body: ViewServerMessageBody,
  module = "CORE",
): ViewServerMessage => ({
  requestId,
  sessionId,
  body,
  module,
});

export const VsMsg = (
  requestId: string,
  sessionId: string,
  body: ViewServerMessageBody,
  module: string = "CORE",
) => JsonViewServerMessage(requestId, sessionId, body, module);

export const ErrorResponse = (msg: string): ServerToClientError => ({
  msg,
  type: "ERROR",
});

export const LoginSuccess = (
  vuuServerId: string,
  options: LoginSuccessOptions = {},
): VuuLoginSuccessResponse & LoginSuccessOptions => ({
  type: "LOGIN_SUCCESS",
  vuuServerId,
  ...options,
});

// Defaults match the Scala server's RangeSettings().
export const DEFAULT_MAX_RANGE_END = 2_147_483_647;
export const DEFAULT_MAX_RANGE_WIDTH = 1_000;

export const GetTableMetaResponse = (
  table: VuuTable,
  columns: string[],
  dataTypes: VuuColumnDataType[],
  key: string,
  editableColumns: string[] = [],
  maxRangeEnd = DEFAULT_MAX_RANGE_END,
  maxRangeWidth = DEFAULT_MAX_RANGE_WIDTH,
): VuuTableMetaResponse => ({
  columns,
  dataTypes,
  editableColumns,
  key,
  maxRangeEnd,
  maxRangeWidth,
  table,
  type: "TABLE_META_RESP",
});

export const GetTableListResponse = (
  tables: VuuTable[],
): VuuTableListResponse => ({
  tables,
  type: "TABLE_LIST_RESP",
});

/**
 * pivotColumns are the viewport's pivot columns, sent with the pivot echo
 * when the request was pivoted.
 */
export const CreateViewPortSuccess = (
  viewPortId: string,
  table: string,
  msg: WithPivot<WithTree<VuuViewportCreateRequest>>,
  pivotColumns?: readonly PivotColumn[],
): WithPivotColumns<WithTree<VuuViewportCreateSuccessResponse>> => ({
  aggregations: msg.aggregations,
  columns: msg.columns,
  filterSpec: msg.filterSpec,
  groupBy: msg.groupBy,
  range: msg.range,
  sort: msg.sort,
  table,
  ...(requestedTree(msg.tree) && { tree: msg.tree }),
  ...(requestedPivot(msg.pivot) && {
    pivot: msg.pivot,
    pivotColumns: pivotColumns ?? [],
  }),
  type: "CREATE_VP_SUCCESS",
  viewPortId,
});

export const ChangeViewPortSuccess = (
  viewPortId: string,
  msg: WithPivot<
    WithTree<Omit<VuuViewportChangeRequest, "type" | "viewPortId">>
  >,
  pivotColumns?: readonly PivotColumn[],
): WithPivotColumns<WithTree<VuuViewportChangeResponse>> => ({
  aggregations: msg.aggregations,
  columns: msg.columns,
  filterSpec: msg.filterSpec,
  groupBy: msg.groupBy,
  sort: msg.sort,
  ...(requestedTree(msg.tree) && { tree: msg.tree }),
  ...(requestedPivot(msg.pivot) && {
    pivot: msg.pivot,
    pivotColumns: pivotColumns ?? [],
  }),
  type: "CHANGE_VP_SUCCESS",
  viewPortId,
});

export const ViewPortPivotColumns = (
  viewPortId: string,
  pivotColumns: readonly PivotColumn[],
): VuuViewportPivotColumns => ({
  type: "VP_PIVOT_COLUMNS",
  viewPortId,
  pivotColumns,
});

export const CreateViewPortReject = (
  table: VuuTable,
  msg: string,
): VuuViewportCreateFailResponse => ({
  msg,
  table,
  type: "CREATE_VP_REJECT",
});

export const GetViewPortVisualLinksResponse = (
  vpId: string,
  links: VuuLinkDescriptor[],
): VuuViewportVisualLinksResponse => ({
  links,
  type: "VP_VISUAL_LINKS_RESP",
  vpId,
});

export const GetViewPortMenusResponse = (
  vpId: string,
  menu: VuuMenu,
): VuuViewportMenusResponse => ({
  menu,
  type: "VIEW_PORT_MENUS_RESP",
  vpId,
});

export const TableRowUpdates = (
  batch: string,
  isLast: boolean,
  timestamp: number,
  rows: RowUpdate[],
): ServerToClientTableRows => ({
  batch,
  isLast,
  rows,
  type: "TABLE_ROW",
  timeStamp: timestamp,
});

export const ChangeViewPortRangeSuccess = (
  viewPortId: string,
  from: number,
  to: number,
): VuuViewportRangeResponse => ({
  type: "CHANGE_VP_RANGE_SUCCESS",
  viewPortId,
  from,
  to,
});

export const RpcResponseNew = (
  rpcName: string,
  result: RpcResult,
  // action: UIAction,
  action: unknown,
): RpcResponse => ({
  action,
  result,
  rpcName,
  type: "RPC_RESPONSE",
});

export const SelectRowSuccess = (
  vpId: string,
  selectedRowCount: number,
): VuuSelectRowSuccess => ({
  selectedRowCount,
  type: "SELECT_ROW_SUCCESS",
  vpId,
});

export const DeselectRowSuccess = (
  vpId: string,
  selectedRowCount: number,
): VuuDeselectRowSuccess => ({
  selectedRowCount,
  type: "DESELECT_ROW_SUCCESS",
  vpId,
});

export const SelectAllSuccess = (
  vpId: string,
  selectedRowCount: number,
): VuuSelectAllSuccess => ({
  selectedRowCount,
  type: "SELECT_ALL_SUCCESS",
  vpId,
});

export const SelectAllReject = (
  vpId: string,
  errorMsg: string,
): VuuSelectAllReject => ({
  errorMsg,
  type: "SELECT_ALL_REJECT",
  vpId,
});

export const DeselectAllSuccess = (vpId: string): VuuDeselectAllSuccess => ({
  type: "DESELECT_ALL_SUCCESS",
  vpId,
});

export const SelectRowRangeSuccess = (
  vpId: string,
  selectedRowCount: number,
): VuuSelectRowRangeSuccess => ({
  selectedRowCount,
  type: "SELECT_ROW_RANGE_SUCCESS",
  vpId,
});

export const ViewPortMenuRpcResponse = (
  vpId: string,
  rpcName: string,
  action: VuuRpcMenuAction,
): VuuRpcMenuSuccess => ({
  action,
  rpcName,
  type: "VIEW_PORT_MENU_RESP",
  vpId,
});

export const ViewPortMenuRpcReject = (
  vpId: string,
  rpcName: string,
  error: string,
): VuuRpcMenuError => ({
  error,
  rpcName,
  type: "VIEW_PORT_MENU_REJ",
  vpId,
});
