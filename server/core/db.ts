import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

type Row = Record<string, any>;
interface Connection {
  query(sql: string, values?: unknown[]): Promise<{ rows: Row[]; count: number }>;
  script(sql: string): Promise<unknown>;
}
interface Driver extends Connection {
  transaction<T>(work: (connection: Connection) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const MIGRATIONS = join(import.meta.dirname, "..", "migrations");
const RETRY = new Set(["40001", "40P01"]); // serialization failure and deadlock

/**
 * PostgreSQL. Code inside `transaction` uses the same `db`: its queries join the open transaction by themselves, so a function
 * works the same alone and as part of something larger.
 */
export class Database {
  private readonly current = new AsyncLocalStorage<Connection>();
  private readonly driver: Driver;
  constructor(driver: Driver) {
    this.driver = driver;
  }

  private get connection(): Connection {
    return this.current.getStore() ?? this.driver;
  }
  async all<T = Row>(sql: string, ...values: unknown[]): Promise<T[]> {
    return (await this.connection.query(sql, values)).rows as T[];
  }
  async get<T = Row>(sql: string, ...values: unknown[]): Promise<T | undefined> {
    return (await this.all<T>(sql, ...values))[0];
  }
  /** Returns how many rows were changed. */
  async run(sql: string, ...values: unknown[]): Promise<number> {
    return (await this.connection.query(sql, values)).count;
  }
  /** Inserts a row and returns its id. Objects are stored as JSON. Table and column names always come from the code. */
  async insert(table: string, row: Row): Promise<number> {
    const keys = Object.keys(row);
    const { rows } = await this.connection.query(
      `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`,
      keys.map((k) => json(row[k])),
    );
    return rows[0]!.id as number;
  }
  async update(table: string, id: number | string, row: Row): Promise<number> {
    const keys = Object.keys(row);
    return this.run(`UPDATE ${table} SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")} WHERE id = $1`, id, ...keys.map((k) => json(row[k])));
  }

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    if (this.current.getStore()) return work();
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.driver.transaction((connection) => this.current.run(connection, work));
      } catch (error) {
        if (attempt === 4 || !RETRY.has((error as { code?: string }).code ?? "")) throw error;
        await new Promise((done) => setTimeout(done, Math.random() * 50 * attempt));
      }
    }
  }
  get inTransaction(): boolean {
    return this.current.getStore() !== undefined;
  }

  /** Applies new migrations in order. Several servers may start at once: one does the work, the others wait. */
  async migrate(): Promise<string[]> {
    return this.transaction(async () => {
      await this.run("SELECT pg_advisory_xact_lock(727274)");
      await this.run("CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())");
      const done = new Set((await this.all<{ name: string }>("SELECT name FROM migrations")).map((m) => m.name));
      const waiting = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql") && !done.has(f)).sort();
      for (const name of waiting) {
        await this.connection.script(readFileSync(join(MIGRATIONS, name), "utf8"));
        await this.run("INSERT INTO migrations (name) VALUES ($1)", name);
      }
      return waiting;
    });
  }
  close(): Promise<void> {
    return this.driver.close();
  }
}

const json = (value: unknown) =>
  value !== null && typeof value === "object" && !(value instanceof Date) ? JSON.stringify(value) : value;

/** A PostgreSQL server, for real use. */
export function connect(url: string, size = 10): Database {
  pg.types.setTypeParser(pg.types.builtins.INT8, Number); // amounts stay far below 2^53
  pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);
  const pool = new pg.Pool({ connectionString: url, max: size, connectionTimeoutMillis: 5000, options: "-c timezone=Asia/Kolkata" });
  pool.on("error", (error) => console.error(JSON.stringify({ level: "error", message: "Database connection lost", error: String(error) })));
  const use = (client: pg.Pool | pg.PoolClient): Connection => ({
    query: async (sql, values) => {
      const { rows, rowCount } = await client.query(sql, values);
      return { rows, count: rowCount ?? 0 };
    },
    script: (sql) => client.query(sql),
  });
  return new Database({
    ...use(pool),
    async transaction(work) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        const result = await work(use(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch((e: Error) => (broken = e));
        throw error;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  });
}

/** PostgreSQL inside this program, kept in memory. For the demo and quick tests. */
export async function temporary(): Promise<Database> {
  const { PGlite, types } = await import("@electric-sql/pglite");
  const lite = await PGlite.create({ parsers: { [types.INT8]: Number, [types.NUMERIC]: Number } });
  await lite.exec("SET timezone = 'Asia/Kolkata'");
  const use = (client: Pick<typeof lite, "query" | "exec">): Connection => ({
    query: async (sql, values) => {
      const { rows, affectedRows } = await client.query<Row>(sql, values);
      return { rows, count: affectedRows || rows.length };
    },
    script: (sql) => client.exec(sql),
  });
  return new Database({
    ...use(lite),
    transaction: (work) => lite.transaction((tx) => work(use(tx as unknown as typeof lite))) as Promise<any>,
    close: () => lite.close(),
  });
}
