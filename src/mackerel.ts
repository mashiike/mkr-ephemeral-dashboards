import { z } from "zod";
import { requireEnv } from "./env.ts";

const MACKEREL_API_BASE = "https://api.mackerelio.com";
const MACKEREL_API_TIMEOUT_MS = 30_000;

const DashboardSummarySchema = z.object({
  id: z.string(),
  urlPath: z.string(),
  updatedAt: z.number(),
});

/** A dashboard as returned by `GET /api/v0/dashboards`, narrowed to the fields this PoC uses. */
export type DashboardSummary = z.infer<typeof DashboardSummarySchema>;

const ListDashboardsResponseSchema = z.object({
  dashboards: z.array(DashboardSummarySchema),
});

async function callMackerel(method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${MACKEREL_API_BASE}${path}`, {
    method,
    headers: {
      "X-Api-Key": requireEnv("MACKEREL_APIKEY"),
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(MACKEREL_API_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Mackerel API ${method} ${path} failed: ${response.status} ${text}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`Mackerel API ${method} ${path} returned non-JSON body: ${text}`, { cause: e });
  }
}

/**
 * Lists every dashboard in the organization.
 *
 * @throws Error when the API call fails or the response does not match the expected shape.
 */
export async function listDashboards(): Promise<DashboardSummary[]> {
  const body = await callMackerel("GET", "/api/v0/dashboards");
  return ListDashboardsResponseSchema.parse(body).dashboards;
}

/**
 * Replaces the memo of an alert. Mackerel overwrites any memo the alert already has.
 *
 * @throws Error when the API call fails.
 */
export async function updateAlertMemo(alertId: string, memo: string): Promise<void> {
  await callMackerel("PUT", `/api/v0/alerts/${encodeURIComponent(alertId)}`, { memo });
}

/**
 * Builds the browser URL of a dashboard from the organization name in an alert URL
 * (`https://mackerel.io/orgs/<org>/alerts/<id>`).
 *
 * @throws TypeError when alertUrl is not a URL.
 * @throws Error when the alert URL does not contain an organization segment.
 */
export function dashboardUrlFromAlertUrl(alertUrl: string, urlPath: string): string {
  const url = new URL(alertUrl);
  const match = /^\/orgs\/([^/]+)\//.exec(url.pathname);
  if (match === null) {
    throw new Error(`cannot find organization in alert URL: ${alertUrl}`);
  }
  return `${url.origin}/orgs/${match[1]}/dashboards/${urlPath}`;
}

/** One data point for `POST /api/v0/services/<serviceName>/tsdb`. */
export type ServiceMetricValue = {
  name: string;
  time: number;
  value: number;
};

/**
 * Posts service metric values to a Mackerel service.
 *
 * @throws Error when the API call fails.
 */
export async function postServiceMetrics(serviceName: string, values: ServiceMetricValue[]): Promise<void> {
  await callMackerel("POST", `/api/v0/services/${encodeURIComponent(serviceName)}/tsdb`, values);
}
