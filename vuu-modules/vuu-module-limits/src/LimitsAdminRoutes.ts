import {
  AdminRequestError,
  type AdminRoute,
  type DataTable,
  type TableContainer,
} from "@heswell/vuu-server";
import { limitsStoreFor } from "./LimitsStore";
import { LIMIT_DEFINITIONS } from "./tableDefs";

/**
 * Admin routes for the limits module, for demos and tests, e.g.
 *
 *   curl -k -X POST https://localhost:8443/api/admin/limits/activate-pending
 *
 *   POST /limits/activate-pending   Pending limits take effect at once, as at
 *                                   the start of the next business day
 */
export function createLimitsAdminRoutes(
  getTableContainer: () => TableContainer,
): AdminRoute[] {
  const getTable = () => {
    try {
      return getTableContainer().getTable<DataTable>(LIMIT_DEFINITIONS);
    } catch {
      throw new AdminRequestError(404, "No limits module is registered");
    }
  };

  return [
    {
      method: "POST",
      path: "/limits/activate-pending",
      handle: () => {
        limitsStoreFor(getTable()).activatePendingLimits();
        return new Response(null, { status: 204 });
      },
    },
  ];
}
