import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { investigateAlertIntoDashboard } from "./agent.ts";
import { requireEnv } from "./env.ts";
import { pickLeastRecentlyUpdatedEphemeralDashboard } from "./ephemeral-slot.ts";
import { dashboardUrlFromAlertUrl, listDashboards, updateAlertMemo } from "./mackerel.ts";
import { parseWebhook } from "./webhook.ts";
import type { AlertWebhook } from "./webhook.ts";

const MAX_BODY_BYTES = 1024 * 1024;
const WEBHOOK_PATH = "/webhook";

const handledAlertIds = new Set<string>();
let alertQueue: Promise<void> = Promise.resolve();

function isAuthorized(req: IncomingMessage): boolean {
  const expected = Buffer.from(
    `Basic ${Buffer.from(`${requireEnv("WEBHOOK_BASIC_AUTH_USER")}:${requireEnv("WEBHOOK_BASIC_AUTH_PASSWORD")}`).toString("base64")}`,
  );
  const actual = Buffer.from(req.headers.authorization ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk)) {
      throw new Error("request body chunk is not a Buffer");
    }
    const buf = chunk;
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      throw new Error("request body too large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function reply(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(body);
}

async function handleAlert(payload: AlertWebhook): Promise<void> {
  const { alert } = payload;
  if (!alert.isOpen || (alert.status !== "warning" && alert.status !== "critical")) {
    console.log(`[server] skip alert ${alert.id}: status=${alert.status} isOpen=${alert.isOpen}`);
    return;
  }
  if (handledAlertIds.has(alert.id)) {
    console.log(`[server] skip alert ${alert.id}: dashboard already built`);
    return;
  }
  handledAlertIds.add(alert.id);

  const slot = pickLeastRecentlyUpdatedEphemeralDashboard(await listDashboards());
  if (slot === undefined) {
    throw new Error("no dashboard whose urlPath starts with ephemeral- was found");
  }
  const dashboardUrl = dashboardUrlFromAlertUrl(alert.url, slot.urlPath);
  console.log(`[server] alert ${alert.id} (${alert.monitorName}) -> dashboard ${slot.id} (${slot.urlPath})`);

  const causeSummary = await investigateAlertIntoDashboard(payload, slot);

  const rewritten = (await listDashboards()).find((d) => d.id === slot.id);
  if (rewritten === undefined || rewritten.updatedAt <= slot.updatedAt) {
    throw new Error(`agent finished but dashboard ${slot.id} was not updated`);
  }
  await updateAlertMemo(alert.id, `Ephemeral Dashboard: ${dashboardUrl}\n\n${causeSummary}`);
  console.log(`[server] alert ${alert.id}: memo updated with ${dashboardUrl}`);
}

function enqueueAlert(payload: AlertWebhook): void {
  alertQueue = alertQueue.then(() =>
    handleAlert(payload).catch((e: unknown) => {
      handledAlertIds.delete(payload.alert.id);
      const reason = e instanceof Error ? e.message : String(e);
      console.error(`[server] alert ${payload.alert.id} failed (will retry on the next webhook): ${reason}`);
    }),
  );
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST" || req.url !== WEBHOOK_PATH) {
    reply(res, 404, "not found");
    return;
  }
  if (!isAuthorized(req)) {
    res.setHeader("WWW-Authenticate", 'Basic realm="ephemeral-dashboard"');
    reply(res, 401, "unauthorized");
    return;
  }

  let parsed;
  try {
    parsed = parseWebhook(JSON.parse(await readBody(req)));
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.error(`[server] bad webhook: ${reason}`);
    reply(res, 400, "bad request");
    return;
  }

  switch (parsed.kind) {
    case "ignored":
      console.log(`[server] ignore event=${parsed.event}`);
      reply(res, 200, "ignored");
      return;
    case "alert":
      reply(res, 200, "accepted");
      enqueueAlert(parsed.payload);
      return;
    default:
      parsed satisfies never;
  }
}

const port = Number(process.env.PORT ?? "8080");
if (!Number.isInteger(port) || port <= 0) {
  throw new Error(`PORT must be a positive integer: ${process.env.PORT}`);
}

createServer((req, res) => {
  handleRequest(req, res).catch((e: unknown) => {
    const reason = e instanceof Error ? e.message : String(e);
    console.error(`[server] request failed: ${reason}`);
    if (!res.headersSent) {
      reply(res, 500, "internal server error");
    }
  });
}).listen(port, () => {
  console.log(`[server] listening on :${port}${WEBHOOK_PATH}`);
});
