import type { AddressInfo } from "node:net";
import { HANDLERS, REGULAR, createApp, createWorkerApp } from "./app.ts";
import { Vault } from "./core/crypto.ts";
import { type Database, connect, temporary } from "./core/db.ts";
import { startWorker } from "./core/jobs.ts";
import { collectLogs, createMetrics, log, sendLogs, silence } from "./core/log.ts";
import { folderStorage, s3Storage } from "./core/storage.ts";
import { Cache, memoryStore, redisStore } from "./core/store.ts";
import { seed } from "./demo.ts";
import { simulatedCourier } from "./integrations/courier.ts";
import { Gateway } from "./integrations/gateway.ts";
import { type Message, byContact, printed, smsGateway, smtp } from "./integrations/messages.ts";
import { SIMULATOR_KEYS, Simulator } from "./integrations/simulator.ts";
import type { Shop } from "./shop.ts";

const flags = new Set(process.argv.slice(2));
const demo = flags.has("--demo");
const env = (name: string, otherwise?: string) => {
  const value = process.env[name] || otherwise;
  if (value === undefined) {
    console.error(`${name} is not set. See the settings in README.md, or try \`npm run demo\`.`);
    process.exit(1);
  }
  return value;
};
const port = Number(process.env.PORT ?? 3000);

async function forDemo(db: Database): Promise<Shop> {
  silence();
  const simulator = new Simulator();
  const messages: Message[] = [];
  const store = memoryStore();
  return {
    db, store, cache: new Cache(store), storage: folderStorage((await import("node:fs")).mkdtempSync(`${(await import("node:os")).tmpdir()}/cartora-demo-`)),
    vault: new Vault("demo"), gateway: new Gateway({ ...SIMULATOR_KEYS, url: `http://127.0.0.1:${port}/simulator/v1` }), courier: simulatedCourier,
    send: async (m) => void (messages.unshift(m), messages.splice(50)), metrics: createMetrics(), staffTwoStep: false, https: false, proxies: 0, perMinute: 3000, demo: { messages, simulator },
  };
}
async function forReal(db: Database): Promise<Shop> {
  const secret = env("APP_SECRET");
  if (secret.length < 32) {
    console.error("APP_SECRET must have at least 32 characters.");
    process.exit(1);
  }
  const { REDIS_URL, S3_URL, SMTP_URL, SMS_URL, METRICS_TOKEN } = process.env;
  const store = REDIS_URL ? await redisStore(REDIS_URL) : memoryStore();
  return {
    db, store, cache: new Cache(store),
    storage: S3_URL ? s3Storage(S3_URL, env("S3_KEY_ID"), env("S3_SECRET"), env("S3_REGION", "auto")) : folderStorage(env("PHOTO_DIR", "data/photos")),
    vault: new Vault(secret),
    gateway: new Gateway({ keyId: env("RAZORPAY_KEY_ID"), keySecret: env("RAZORPAY_KEY_SECRET"), webhookSecret: env("RAZORPAY_WEBHOOK_SECRET") }),
    send: byContact(SMTP_URL ? smtp(SMTP_URL, env("MAIL_FROM")) : printed, SMS_URL ? smsGateway(SMS_URL, env("SMS_TOKEN")) : printed),
    metrics: createMetrics(), staffTwoStep: process.env.STAFF_TWO_STEP !== "off", https: process.env.HTTPS === "1", proxies: Number(process.env.PROXIES ?? 0),
    perMinute: Number(process.env.REQUESTS_PER_MINUTE ?? 300), ...(METRICS_TOKEN && { metricsToken: METRICS_TOKEN }),
  };
}

if (process.env.LOKI_URL && !demo) collectLogs(process.env.LOKI_URL);
const db = demo ? await temporary() : connect(env("DATABASE_URL"), Number(process.env.DATABASE_CONNECTIONS ?? 10));
const applied = await db.migrate();
if (!demo) log.info("Database is up to date", { applied });
if (flags.has("--migrate")) {
  await db.close();
  process.exit(0);
}
const s = demo ? await forDemo(db) : await forReal(db);

// One program can do both parts. For more visitors, run several with --web and one or more with --worker.
const web = !flags.has("--worker");
const worker = !flags.has("--web");
// The demo signs anyone in, so it only listens on this computer.
const host = demo ? "127.0.0.1" : (process.env.HOST ?? "127.0.0.1");
const server = (web ? createApp(s) : createWorkerApp(s)).listen(port, host);
await new Promise<void>((done, fail) => void server.once("listening", done).once("error", fail));
const address = `http://${host}:${(server.address() as AddressInfo).port}`;
if (s.demo) {
  s.demo.simulator.notify = `${address}/api/payments/webhook`;
  await seed(s);
}
if (demo) console.log(`The Cartora demo is on ${address}`);
else log.info("Listening", { address, web, worker });
const stopWorker = worker ? startWorker(s, HANDLERS, REGULAR) : undefined;

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    // Finish what has been started, then go. Browsers keep connections open, so each is told to close with its next answer.
    server.prependListener("request", (_req, res) => void res.setHeader("Connection", "close"));
    const closed = new Promise((done) => server.close(done));
    server.closeIdleConnections();
    setTimeout(() => process.exit(1), 25_000).unref();
    await Promise.all([closed, stopWorker?.()]);
    await s.store.close();
    await db.close();
    await sendLogs();
    process.exit(0);
  });
}
