import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { z } from "zod";

/**
 * One request handled by the bench app, written as a JSON line to the bench log.
 * `ts` is epoch milliseconds when the request finished.
 */
export const BenchLogEntrySchema = z.object({
  ts: z.number(),
  route: z.string(),
  client: z.string(),
  status: z.number(),
  in_flight: z.number(),
  dependency_ms: z.number(),
  compute_ms: z.number(),
  total_ms: z.number(),
});

/** A parsed bench log line. */
export type BenchLogEntry = z.infer<typeof BenchLogEntrySchema>;

/** Returns the bench log file path, from BENCH_LOG_PATH or `logs/bench-app.jsonl` under the working directory. */
export function benchLogPath(): string {
  const path = process.env.BENCH_LOG_PATH;
  return path === undefined || path === "" ? "logs/bench-app.jsonl" : path;
}

/** Per-minute, per-route aggregate of bench log entries. */
export type BenchLogMinuteStats = {
  minute_start: string;
  route: string;
  requests: number;
  errors: number;
  clients: string[];
  max_in_flight: number;
  total_ms_p50: number;
  total_ms_p95: number;
  dependency_ms_p95: number;
  compute_ms_p95: number;
};

/** Result of {@link summarizeBenchLogs}. */
export type BenchLogSummary = {
  minutes: BenchLogMinuteStats[];
  slowest: BenchLogEntry[];
  invalidLines: number;
};

/**
 * Returns the value at percentile `p` (0-100) of an ascending-sorted array, or 0 for an empty array.
 */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function sortedValues(entries: BenchLogEntry[], pick: (e: BenchLogEntry) => number): number[] {
  return entries.map(pick).sort((a, b) => a - b);
}

function aggregateMinuteRoute(minute: number, route: string, entries: BenchLogEntry[]): BenchLogMinuteStats {
  return {
    minute_start: new Date(minute * 1000).toISOString(),
    route,
    requests: entries.length,
    errors: entries.filter((e) => e.status >= 500).length,
    clients: [...new Set(entries.map((e) => e.client))].sort(),
    max_in_flight: Math.max(0, ...entries.map((e) => e.in_flight)),
    total_ms_p50: Math.round(percentile(sortedValues(entries, (e) => e.total_ms), 50)),
    total_ms_p95: Math.round(percentile(sortedValues(entries, (e) => e.total_ms), 95)),
    dependency_ms_p95: Math.round(percentile(sortedValues(entries, (e) => e.dependency_ms), 95)),
    compute_ms_p95: Math.round(percentile(sortedValues(entries, (e) => e.compute_ms), 95)),
  };
}

/**
 * Reads the bench log and aggregates the entries whose `ts` falls in [fromSec, toSec) per minute and route,
 * like a CloudWatch Logs Insights `stats ... by bin(1m), route` query. Lines that are not valid entries are
 * counted in `invalidLines` instead of being aggregated.
 *
 * @throws Error when the log file cannot be read.
 */
export async function summarizeBenchLogs(fromSec: number, toSec: number, slowestLimit: number): Promise<BenchLogSummary> {
  const groups = new Map<string, { minute: number; route: string; entries: BenchLogEntry[] }>();
  const slowest: BenchLogEntry[] = [];
  let invalidLines = 0;

  const lines = createInterface({ input: createReadStream(benchLogPath()), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === "") {
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      invalidLines += 1;
      continue;
    }
    const parsed = BenchLogEntrySchema.safeParse(raw);
    if (!parsed.success) {
      invalidLines += 1;
      continue;
    }
    const entry = parsed.data;
    if (entry.ts < fromSec * 1000 || entry.ts >= toSec * 1000) {
      continue;
    }
    const minute = Math.floor(entry.ts / 60_000) * 60;
    const key = `${minute}\t${entry.route}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = { minute, route: entry.route, entries: [] };
      groups.set(key, group);
    }
    group.entries.push(entry);

    slowest.push(entry);
    slowest.sort((a, b) => b.total_ms - a.total_ms);
    if (slowest.length > slowestLimit) {
      slowest.pop();
    }
  }

  const minutes = [...groups.values()]
    .sort((a, b) => a.minute - b.minute || a.route.localeCompare(b.route))
    .map((g) => aggregateMinuteRoute(g.minute, g.route, g.entries));
  return { minutes, slowest, invalidLines };
}
