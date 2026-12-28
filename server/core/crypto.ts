import { argon2, createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
export const hmac = (key: string, text: string | Buffer) => createHmac("sha256", key).update(text).digest("hex");
export const same = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

// Argon2id with the settings that OWASP recommends: 19 MiB, two passes, one lane.
const derive = (password: string, nonce: Buffer) =>
  new Promise<Buffer>((done, fail) =>
    argon2("argon2id", { message: password, nonce, parallelism: 1, tagLength: 32, memory: 19_456, passes: 2 }, (e, key) => (e ? fail(e) : done(key))));

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `argon2id$${salt.toString("base64")}$${(await derive(password, salt)).toString("base64")}`;
}
export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [, salt, hash] = stored.split("$");
  return timingSafeEqual(await derive(password, Buffer.from(salt!, "base64")), Buffer.from(hash!, "base64"));
}

/** Encrypts small secrets before they go to the database, so that a leaked backup doesn't reveal them. */
export class Vault {
  private readonly key: Buffer;
  constructor(secret: string) {
    this.key = createHash("sha256").update(`vault:${secret}`).digest();
  }
  lock(text: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
  }
  open(locked: string): string {
    const all = Buffer.from(locked, "base64");
    const cipher = createDecipheriv("aes-256-gcm", this.key, all.subarray(0, 12)).setAuthTag(all.subarray(12, 28));
    return Buffer.concat([cipher.update(all.subarray(28)), cipher.final()]).toString("utf8");
  }
}

// Two-step sign-in with an authenticator app (RFC 6238).
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const newTotpSecret = () => Array.from(randomBytes(32), (b) => ALPHABET[b & 31]).join("");
export function totp(secret: string, step: number): string {
  const bits = Array.from(secret, (c) => ALPHABET.indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", key).update(counter).digest();
  return String((mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
/** Returns the time step the code belongs to. One step of clock difference is allowed. */
export function checkTotp(secret: string, code: string, after: number, now = Date.now()): number | undefined {
  const step = Math.floor(now / 30_000);
  return [step - 1, step, step + 1].find((s) => s > after && same(totp(secret, s), code));
}
