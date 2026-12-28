import type { Shop } from "../shop.ts";
import { log } from "./log.ts";

const ATTEMPTS = 8;
export type Handler = (s: Shop, data: any) => Promise<void>;

/**
 * Work to be done after the request. The job is saved in the same transaction as the change it belongs to, so neither exists
 * without the other. A handler may run twice after a crash and has to allow for that.
 */
export async function enqueue(s: Shop, kind: string, data: object, { key = null as string | null, seconds = 0 } = {}): Promise<void> {
  await s.db.run(
    "INSERT INTO jobs (kind, data, unique_key, run_at) VALUES ($1, $2, $3, now() + make_interval(secs => $4)) ON CONFLICT (unique_key) DO NOTHING",
    kind, JSON.stringify(data), key, seconds,
  );
}

/** Does one waiting job. Several workers can do this at once without taking the same job. */
export async function workOnce(s: Shop, handlers: Record<string, Handler>): Promise<boolean> {
  // If this program dies during the work, the job becomes due again after five minutes.
  const job = await s.db.get<{ id: number; kind: string; data: any; attempts: number }>(
    `UPDATE jobs SET attempts = attempts + 1, run_at = now() + interval '5 minutes'
     WHERE id = (SELECT id FROM jobs WHERE failed_at IS NULL AND run_at <= now() ORDER BY run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING id, kind, data, attempts`,
  );
  if (!job) return false;
  try {
    const handler = handlers[job.kind];
    if (!handler) throw new Error(`Nothing handles ${job.kind}`);
    await handler(s, job.data);
    await s.db.run("DELETE FROM jobs WHERE id = $1", job.id);
    s.metrics.jobs.inc({ kind: job.kind, result: "done" });
  } catch (error) {
    const last = job.attempts >= ATTEMPTS;
    await s.db.run(
      "UPDATE jobs SET error = $2, run_at = now() + make_interval(secs => $3), failed_at = CASE WHEN $4 THEN now() END WHERE id = $1",
      job.id, String(error).slice(0, 500), Math.min(5 * 3 ** job.attempts, 3600), last,
    );
    s.metrics.jobs.inc({ kind: job.kind, result: last ? "failed" : "retry" });
    log[last ? "error" : "warn"](last ? "Background job given up" : "Background job will be tried again", { kind: job.kind, job: job.id, attempt: job.attempts, error });
  }
  return true;
}

export interface Regular {
  name: string;
  seconds: number;
  run: (s: Shop) => Promise<unknown>;
}

/** Works until stopped. */
export function startWorker(s: Shop, handlers: Record<string, Handler>, regular: Regular[]) {
  let stopping = false;
  let wake = () => {};
  const loop = async (work: () => Promise<boolean>, pause: number) => {
    while (!stopping) {
      const more = await work().catch((error) => (log.error("Background work failed", { error }), false));
      if (!more && !stopping) {
        await new Promise<void>((done) => {
          const timer = setTimeout(done, pause);
          const before = wake;
          wake = () => (clearTimeout(timer), done(), before());
        });
      }
    }
  };
  const loops = [
    loop(() => workOnce(s, handlers), 1000),
    ...regular.map((task) => loop(async () => {
      try {
        await task.run(s);
      } catch (error) {
        log.error("Regular task failed", { task: task.name, error });
      }
      s.metrics.lastRun.setToCurrentTime();
      return false;
    }, task.seconds * 1000)),
  ];
  return async () => {
    stopping = true;
    wake();
    await Promise.all(loops);
  };
}
