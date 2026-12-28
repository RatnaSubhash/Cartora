import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AwsClient } from "aws4fetch";
import { sha256 } from "./crypto.ts";
import { Problem } from "./problem.ts";

/** Where uploaded photos are kept. */
export interface Storage {
  put(name: string, data: Buffer, type: string): Promise<void>;
  get(name: string): Promise<Buffer | undefined>;
}

export function folderStorage(folder: string): Storage {
  return {
    async put(name, data) {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, name), data);
    },
    get: (name) => readFile(join(folder, name)).catch(() => undefined),
  };
}

/** Any S3-compatible service. `url` includes the bucket, such as https://s3.ap-south-1.amazonaws.com/my-shop */
export function s3Storage(url: string, accessKeyId: string, secretAccessKey: string, region: string): Storage {
  const client = new AwsClient({ accessKeyId, secretAccessKey, region, service: "s3", retries: 3 });
  const at = (name: string) => `${url.replace(/\/$/, "")}/photos/${name}`;
  return {
    async put(name, data, type) {
      const answer = await client.fetch(at(name), { method: "PUT", body: new Uint8Array(data), headers: { "Content-Type": type }, signal: AbortSignal.timeout(20_000) });
      if (!answer.ok) throw new Error(`Storage answered ${answer.status}: ${(await answer.text()).slice(0, 300)}`);
    },
    async get(name) {
      const answer = await client.fetch(at(name), { signal: AbortSignal.timeout(20_000) });
      if (answer.status === 404 || answer.status === 403) return undefined;
      if (!answer.ok) throw new Error(`Storage answered ${answer.status}`);
      return Buffer.from(await answer.arrayBuffer());
    },
  };
}

const TYPES: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };
const SIGNATURES: [string, (b: Buffer) => boolean][] = [
  ["jpg", (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))],
  ["png", (b) => b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))],
  ["webp", (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP"],
];
export const PHOTO_NAME = /^[\w-]+\.(webp|jpg|png)$/;
export const photoType = (name: string) => TYPES[name.split(".")[1] ?? ""] ?? "application/octet-stream";

/** The content decides what a file is, not the name or type the browser claims. */
export async function savePhoto(storage: Storage, data: unknown): Promise<string> {
  const type = Buffer.isBuffer(data) ? SIGNATURES.find(([, fits]) => fits(data))?.[0] : undefined;
  if (!type) throw new Problem(415, "Photos must be JPEG, PNG or WebP.");
  const name = `${sha256(data as Buffer).slice(0, 32)}.${type}`;
  await storage.put(name, data as Buffer, TYPES[type]!);
  return name;
}
