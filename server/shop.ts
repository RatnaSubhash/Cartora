import type { Vault } from "./core/crypto.ts";
import type { Database } from "./core/db.ts";
import type { Metrics } from "./core/log.ts";
import type { Storage } from "./core/storage.ts";
import type { Cache, Store } from "./core/store.ts";
import type { Courier } from "./integrations/courier.ts";
import type { Gateway } from "./integrations/gateway.ts";
import type { Message, Sender } from "./integrations/messages.ts";
import type { Simulator } from "./integrations/simulator.ts";

/** Everything the modules need from outside. Tests and the demo pass other parts. */
export interface Shop {
  db: Database;
  store: Store;
  cache: Cache;
  storage: Storage;
  vault: Vault;
  gateway: Gateway;
  courier?: Courier; // without one, staff type in tracking numbers
  send: Sender;
  metrics: Metrics;
  staffTwoStep: boolean; // staff must use an authenticator app
  https: boolean;
  proxies: number; // how many stand in front, so that the visitor's address is right
  perMinute: number; // requests per visitor
  metricsToken?: string;
  demo?: { messages: Message[]; simulator: Simulator }; // signs anyone in: never for real use
}
