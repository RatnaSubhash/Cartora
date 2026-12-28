import { AsyncLocalStorage } from "node:async_hooks";
import { hostname } from "node:os";
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

/** Every line belonging to one request carries its number, so it can be followed through central logging. */
export const request = new AsyncLocalStorage<{ id: string; ip: string }>();
let quiet = false;
export const silence = () => void (quiet = true);

// Central logging: lines also go to Loki, a second's worth at a time. If it can't be reached they are still in the program's output.
let collector: string | undefined;
let waiting: [string, string][] = [];
export async function sendLogs() {
  const values = waiting;
  waiting = [];
  if (!collector || !values.length) return;
  await fetch(`${collector}/loki/api/v1/push`, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ streams: [{ stream: { app: "cartora", host: hostname() }, values }] }),
  }).catch(() => {});
}
export function collectLogs(url: string) {
  collector = url.replace(/\/$/, "");
  setInterval(() => void sendLogs(), 1000).unref();
}

const write = (level: "info" | "warn" | "error") => (message: string, details: Record<string, unknown> = {}) => {
  if (quiet && level === "info") return;
  const error = details.error instanceof Error ? { error: details.error.message, cause: details.error.cause, stack: details.error.stack } : {};
  const line = JSON.stringify({ at: new Date().toISOString(), level, message, request: request.getStore()?.id, ...details, ...error });
  (level === "error" ? process.stderr : process.stdout).write(`${line}\n`);
  if (collector && waiting.length < 10_000) waiting.push([`${Date.now()}000000`, line]);
};
export const log = { info: write("info"), warn: write("warn"), error: write("error") };

export function createMetrics() {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const registers = [registry];
  return {
    registry,
    requests: new Histogram({ name: "http_request_seconds", help: "Time to answer", labelNames: ["method", "route", "status"], buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5], registers }),
    payments: new Counter({ name: "payments_total", help: "Payment results", labelNames: ["status"], registers }),
    jobs: new Counter({ name: "jobs_total", help: "Background work", labelNames: ["kind", "result"], registers }),
    waiting: new Gauge({ name: "jobs_waiting", help: "Jobs that are due", registers }),
    failed: new Gauge({ name: "jobs_failed", help: "Jobs given up on", registers }),
    pending: new Gauge({ name: "orders_pending_payment", help: "Orders waiting for payment", registers }),
    backup: new Gauge({ name: "backup_last_seconds", help: "When the last backup was made", registers }),
    lastRun: new Gauge({ name: "worker_last_run_seconds", help: "When background work last ran", registers }),
  };
}
export type Metrics = ReturnType<typeof createMetrics>;
