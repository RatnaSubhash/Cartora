import { createClient } from "redis";

/** Short-lived shared data: cached answers and request counts. Losing it does no harm. */
export interface Store {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, seconds: number): Promise<void>;
  /** Adds one and returns the count. The count disappears after the given time. */
  count(key: string, seconds: number): Promise<number>;
  close(): Promise<void>;
}

/** For a single server. */
export function memoryStore(): Store {
  const items = new Map<string, { value: string; until: number }>();
  const read = (key: string) => {
    const item = items.get(key);
    if (item && item.until > Date.now()) return item;
    items.delete(key);
    return undefined;
  };
  const timer = setInterval(() => {
    for (const key of items.keys()) read(key);
  }, 30_000).unref();
  return {
    get: async (key) => read(key)?.value,
    set: async (key, value, seconds) => void items.set(key, { value, until: Date.now() + seconds * 1000 }),
    count: async (key, seconds) => {
      const item = read(key) ?? { value: "0", until: Date.now() + seconds * 1000 };
      item.value = String(Number(item.value) + 1);
      items.set(key, item);
      return Number(item.value);
    },
    close: async () => clearInterval(timer),
  };
}

/** Shared by several servers. While Redis is down, the shop goes on without a cache, and each server counts for itself. */
export async function redisStore(url: string): Promise<Store> {
  const spare = memoryStore();
  const client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 2000 } });
  let up = true;
  client.on("error", (error) => {
    if (up) console.error(JSON.stringify({ level: "error", message: "Redis is not reachable", error: String(error) }));
    up = false;
  });
  client.on("ready", () => (up = true));
  void client.connect().catch(() => {});
  const attempt = async <T>(work: () => Promise<T>, otherwise: () => Promise<T>) => {
    try {
      return client.isReady ? await work() : await otherwise();
    } catch {
      return otherwise();
    }
  };
  return {
    get: (key) => attempt(async () => (await client.get(key)) ?? undefined, async () => undefined),
    set: (key, value, seconds) => attempt(async () => void (await client.set(key, value, { EX: seconds })), async () => {}),
    count: (key, seconds) =>
      attempt(async () => {
        const [n] = await client.multi().incr(key).expire(key, seconds, "NX").exec();
        return Number(n);
      }, () => spare.count(key, seconds)),
    close: async () => {
      client.destroy();
      await spare.close();
    },
  };
}

/** Remembers answers for a while. `clear` makes everything remembered under a topic unreachable. */
export class Cache {
  private readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  async remember<T>(topic: string, key: string, seconds: number, make: () => Promise<T>): Promise<T> {
    const version = (await this.store.get(`version:${topic}`)) ?? "0";
    const full = `cache:${topic}:${version}:${key}`;
    const found = await this.store.get(full);
    if (found !== undefined) return JSON.parse(found) as T;
    const value = await make();
    await this.store.set(full, JSON.stringify(value), seconds);
    return JSON.parse(JSON.stringify(value)) as T; // the same shape whether or not it was remembered
  }
  clear(topic: string): Promise<void> {
    return this.store.set(`version:${topic}`, `${Date.now()}.${Math.random()}`, 86_400);
  }
}
