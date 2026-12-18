import { pbkdf2 } from "node:crypto";
import { createWriteStream, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { benchLogPath, percentile } from "./bench-log.ts";
import type { BenchLogEntry } from "./bench-log.ts";
import { postServiceMetrics } from "./mackerel.ts";
import type { ServiceMetricValue } from "./mackerel.ts";

const WORK_ITERATIONS = 100_000;
const EXPORT_ITERATIONS = 2_000_000;
const REQUEST_TIMEOUT_MS = 10_000;

/** How clients and the app behave during one phase of a run. */
type PhaseProfile = {
  webClients: number;
  exportClients: number;
  dependencyDelayMs: number;
};

const NORMAL_PROFILE: PhaseProfile = { webClients: 2, exportClients: 0, dependencyDelayMs: 5 };

const CAUSE_PROFILES = {
  "traffic-surge": { ...NORMAL_PROFILE, webClients: 64 },
  "slow-dependency": { ...NORMAL_PROFILE, dependencyDelayMs: 300 },
  "heavy-export": { ...NORMAL_PROFILE, exportClients: 6 },
} as const satisfies Record<string, PhaseProfile>;

type Cause = keyof typeof CAUSE_PROFILES;

function isCause(value: string): value is Cause {
  return Object.hasOwn(CAUSE_PROFILES, value);
}

type Phase = { name: string; minutes: number; profile: PhaseProfile };

const { values: args } = parseArgs({
  options: {
    cause: { type: "string", default: "traffic-surge" },
    "normal-minutes": { type: "string", default: "5" },
    "incident-minutes": { type: "string", default: "5" },
    "recover-minutes": { type: "string", default: "3" },
  },
});

function positiveInt(name: string, value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`--${name} must be a positive integer: ${value}`);
  }
  return n;
}

if (!isCause(args.cause)) {
  throw new Error(`--cause must be one of ${Object.keys(CAUSE_PROFILES).join(", ")}: ${args.cause}`);
}
const cause: Cause = args.cause;

const phases: Phase[] = [
  { name: "normal", minutes: positiveInt("normal-minutes", args["normal-minutes"]), profile: NORMAL_PROFILE },
  {
    name: `incident:${cause}`,
    minutes: positiveInt("incident-minutes", args["incident-minutes"]),
    profile: CAUSE_PROFILES[cause],
  },
  { name: "recover", minutes: positiveInt("recover-minutes", args["recover-minutes"]), profile: NORMAL_PROFILE },
];

let currentProfile: PhaseProfile = NORMAL_PROFILE;
let inFlight = 0;
const minuteEntries = new Map<number, BenchLogEntry[]>();

const logPath = benchLogPath();
mkdirSync(dirname(logPath), { recursive: true });
const logStream = createWriteStream(logPath, { flags: "a" });

function compute(seed: string, iterations: number): Promise<void> {
  return new Promise((resolve, reject) => {
    pbkdf2(seed, "ephemeral-dashboard", iterations, 32, "sha256", (err) => (err === null ? resolve() : reject(err)));
  });
}

function record(entry: BenchLogEntry): void {
  logStream.write(`${JSON.stringify(entry)}\n`);
  const minute = Math.floor(entry.ts / 60_000) * 60;
  let entries = minuteEntries.get(minute);
  if (entries === undefined) {
    entries = [];
    minuteEntries.set(minute, entries);
  }
  entries.push(entry);
}

async function handleBenchRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const started = performance.now();
  const route = req.url === "/export" ? "/export" : "/work";
  const clientId = typeof req.headers["x-client-id"] === "string" ? req.headers["x-client-id"] : "unknown";
  inFlight += 1;
  const inFlightAtStart = inFlight;
  let dependencyMs = 0;
  let computeMs = 0;
  let status = 200;
  try {
    if (route === "/work") {
      const dependencyStarted = performance.now();
      await sleep(currentProfile.dependencyDelayMs);
      dependencyMs = performance.now() - dependencyStarted;
    }
    const computeStarted = performance.now();
    await compute(clientId, route === "/export" ? EXPORT_ITERATIONS : WORK_ITERATIONS);
    computeMs = performance.now() - computeStarted;
  } catch {
    status = 500;
  } finally {
    inFlight -= 1;
  }
  res.writeHead(status, { "Content-Type": "text/plain" }).end(status === 200 ? "ok" : "error");
  record({
    ts: Date.now(),
    route,
    client: clientId,
    status,
    in_flight: inFlightAtStart,
    dependency_ms: Math.round(dependencyMs),
    compute_ms: Math.round(computeMs),
    total_ms: Math.round(performance.now() - started),
  });
}

function startApp(): Promise<number> {
  const app = createServer((req, res) => {
    void handleBenchRequest(req, res);
  });
  return new Promise((resolve, reject) => {
    app.listen(0, "127.0.0.1", () => {
      const address: string | AddressInfo | null = app.address();
      if (address === null || typeof address === "string") {
        reject(new Error(`unexpected listen address: ${String(address)}`));
        return;
      }
      resolve(address.port);
    });
  });
}

function toMetrics(minute: number, entries: BenchLogEntry[]): ServiceMetricValue[] {
  const work = entries.filter((e) => e.route === "/work");
  const exportEntries = entries.filter((e) => e.route === "/export");
  const sorted = (values: number[]) => [...values].sort((a, b) => a - b);
  const workTotal = sorted(work.map((e) => e.total_ms));
  const metric = (name: string, value: number): ServiceMetricValue => ({ name, time: minute, value });
  const latency =
    workTotal.length === 0
      ? []
      : [
          metric("bench.work_latency.p50", percentile(workTotal, 50)),
          metric("bench.work_latency.p95", percentile(workTotal, 95)),
          metric("bench.work_latency.p99", percentile(workTotal, 99)),
          metric("bench.dependency_latency.p95", percentile(sorted(work.map((e) => e.dependency_ms)), 95)),
          metric("bench.compute_time.work_p95", percentile(sorted(work.map((e) => e.compute_ms)), 95)),
        ];
  const exportCompute =
    exportEntries.length === 0
      ? []
      : [metric("bench.compute_time.export_p95", percentile(sorted(exportEntries.map((e) => e.compute_ms)), 95))];
  return [
    ...latency,
    ...exportCompute,
    metric("bench.requests.work", work.length),
    metric("bench.requests.export", exportEntries.length),
    metric("bench.requests.error", entries.filter((e) => e.status >= 500).length),
    metric("bench.in_flight.max", Math.max(0, ...entries.map((e) => e.in_flight))),
    metric("bench.clients.web", new Set(work.map((e) => e.client)).size),
    metric("bench.clients.export", new Set(exportEntries.map((e) => e.client)).size),
  ];
}

async function postBufferedMinutes(service: string, force: boolean): Promise<void> {
  const nowMinute = Math.floor(Date.now() / 60_000) * 60;
  for (const [minute, entries] of [...minuteEntries.entries()].sort(([a], [b]) => a - b)) {
    if (!force && minute >= nowMinute) {
      continue;
    }
    const metrics = toMetrics(minute, entries);
    await postServiceMetrics(service, metrics);
    minuteEntries.delete(minute);
    const summary = metrics
      .filter((m) =>
        ["bench.work_latency.p95", "bench.requests.work", "bench.in_flight.max", "bench.dependency_latency.p95", "bench.requests.export"].includes(
          m.name,
        ),
      )
      .map((m) => `${m.name.replace("bench.", "")}=${Math.round(m.value)}`)
      .join(" ");
    console.log(`[bench] ${new Date(minute * 1000).toISOString()} ${summary}`);
  }
}

async function requestLoop(baseUrl: string, path: string, clientId: string, isActive: () => boolean): Promise<void> {
  while (isActive()) {
    try {
      const res = await fetch(`${baseUrl}${path}`, {
        headers: { "X-Client-Id": clientId },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await res.text();
    } catch (e) {
      console.error(`[bench] ${clientId} request failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

async function runPhase(baseUrl: string, phase: Phase): Promise<void> {
  const { webClients, exportClients, dependencyDelayMs } = phase.profile;
  console.log(
    `[bench] phase=${phase.name} minutes=${phase.minutes} webClients=${webClients} exportClients=${exportClients} dependencyDelayMs=${dependencyDelayMs}`,
  );
  currentProfile = phase.profile;
  const deadline = Date.now() + phase.minutes * 60_000;
  const isActive = () => Date.now() < deadline;
  await Promise.all([
    ...Array.from({ length: webClients }, (_, i) => requestLoop(baseUrl, "/work", `web-${i + 1}`, isActive)),
    ...Array.from({ length: exportClients }, (_, i) => requestLoop(baseUrl, "/export", `batch-export-${i + 1}`, isActive)),
  ]);
}

const port = await startApp();
const baseUrl = `http://127.0.0.1:${port}`;
const service = "ephemeral-dashboard-demo";
console.log(`[bench] cause=${cause} app=${baseUrl} log=${logPath} service=${service}`);

let flushing = Promise.resolve();
const flushTimer = setInterval(() => {
  flushing = flushing.then(() =>
    postBufferedMinutes(service, false).catch((e: unknown) => {
      console.error(`[bench] failed to post metrics, will retry: ${e instanceof Error ? e.message : String(e)}`);
    }),
  );
}, 10_000);

for (const phase of phases) {
  await runPhase(baseUrl, phase);
}
clearInterval(flushTimer);
await flushing;
await postBufferedMinutes(service, true);
await new Promise<void>((resolve) => logStream.end(resolve));
console.log("[bench] done");
process.exit(0);
