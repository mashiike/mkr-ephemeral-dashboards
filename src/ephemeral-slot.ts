import type { DashboardSummary } from "./mackerel.ts";

const EPHEMERAL_URL_PATH_PREFIX = "ephemeral-";

/**
 * Picks the ephemeral dashboard (urlPath starting with `ephemeral-`) that was updated least recently,
 * so that the newest alerts keep their dashboards the longest. Returns undefined when the pool is empty.
 */
export function pickLeastRecentlyUpdatedEphemeralDashboard(dashboards: DashboardSummary[]): DashboardSummary | undefined {
  const pool = dashboards.filter((d) => d.urlPath.startsWith(EPHEMERAL_URL_PATH_PREFIX));
  pool.sort((a, b) => a.updatedAt - b.updatedAt);
  return pool[0];
}
