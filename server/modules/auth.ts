import { randomBytes, randomInt, randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { z } from "zod";
import { checkPassword, checkTotp, hashPassword, same, sha256 } from "../core/crypto.ts";
import { type Permission, type Routes, contact, text } from "../core/http.ts";
import { Problem } from "../core/problem.ts";
import type { Shop } from "../shop.ts";
import { sendMessage } from "./notifications.ts";

export interface User {
  id: number;
  email: string | null;
  phone: string | null;
  name: string;
  role: string;
  role_name: string;
  staff: boolean;
  permissions: Permission[];
  totp_enabled: boolean;
  two_step: boolean; // this session used the second step
}

const GUESSES = 5;
const DUMMY = await hashPassword(randomUUID());
export const password = z.string().min(10, "Use at least 10 characters.").max(200);
export const code = z.string().trim().regex(/^\d{6}$/, "Enter the six digits.");

// ---- sessions ---------------------------------------------------------------------------------------
const cookieName = (s: Shop) => (s.https ? "__Host-session" : "session");
export function sessionToken(s: Shop, req: Request): string | undefined {
  const name = `${cookieName(s)}=`;
  return req.get("Cookie")?.split("; ").find((c) => c.startsWith(name))?.slice(name.length);
}
export async function userBySession(s: Shop, token: string): Promise<User | undefined> {
  return s.db.get<User>(
    `SELECT u.id, u.email, u.phone, u.name, u.role_id AS role, r.name AS role_name, r.staff, u.totp_enabled, x.two_step,
       coalesce((SELECT jsonb_agg(permission_id) FROM role_permissions p WHERE p.role_id = u.role_id), '[]') AS permissions
     FROM sessions x JOIN users u ON u.id = x.user_id JOIN roles r ON r.id = u.role_id
     WHERE x.token_hash = $1 AND x.expires_at > now() AND u.status = 'active'`, sha256(token));
}
export async function startSession(s: Shop, res: Response, userId: number, twoStep = false): Promise<User> {
  const token = randomBytes(32).toString("base64url");
  const { staff } = (await s.db.get<{ staff: boolean }>("SELECT r.staff FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1", userId))!;
  const hours = staff ? 12 : 24 * 14;
  await s.db.run("INSERT INTO sessions (token_hash, user_id, two_step, expires_at) VALUES ($1, $2, $3, now() + make_interval(hours => $4))", sha256(token), userId, twoStep, hours);
  res.cookie(cookieName(s), token, { httpOnly: true, sameSite: "lax", secure: s.https, path: "/", maxAge: hours * 3_600_000 });
  return (await userBySession(s, token))!;
}
export const endSessions = (s: Shop, userId: number, except = "") =>
  s.db.run("DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2", userId, except && sha256(except));

export async function record(s: Shop, req: Request, event: string, userId: number | null, address: string | null = null): Promise<void> {
  await s.db.insert("auth_events", { user_id: userId, address, event, ip: req.ip ?? null, agent: req.get("User-Agent")?.slice(0, 300) ?? null });
}
/** Refuses after too many failures for one address or one account, wherever they come from. */
async function limitFailures(s: Shop, address: string) {
  const { n } = (await s.db.get<{ n: number }>(
    "SELECT count(*) AS n FROM auth_events WHERE address = $1 AND event = 'failed' AND at > now() - interval '15 minutes'", address))!;
  if (n >= 10) throw new Problem(429, "Too many failed tries. Wait 15 minutes, or reset your password.");
}

// ---- codes sent by email or SMS ---------------------------------------------------------------------
type Purpose = "register" | "reset" | "contact";
/** `message` gets the code, and returns what to send. */
export async function sendCode(s: Shop, purpose: Purpose, address: string, userId: number | null, data: object, message: (code: string) => { subject: string; text: string }): Promise<string> {
  return s.db.transaction(async () => {
    await s.db.run("SELECT pg_advisory_xact_lock(hashtextextended($1, 1))", address);
    const { n } = (await s.db.get<{ n: number }>("SELECT count(*) AS n FROM codes WHERE address = $1 AND created_at > now() - interval '1 hour'", address))!;
    if (n >= 5) throw new Problem(429, "Too many codes were asked for. Try again in an hour.");
    const id = randomUUID();
    const digits = String(randomInt(1_000_000)).padStart(6, "0");
    await s.db.insert("codes", { id, purpose, address, user_id: userId, code_hash: sha256(id + digits), data });
    await sendMessage(s, { to: address, ...message(digits) });
    return id;
  });
}
/** A wrong guess has to count even though the request fails, so this must not run inside the caller's transaction. */
export async function takeCode(s: Shop, purpose: Purpose, id: string, digits: string) {
  if (s.db.inTransaction) throw new Error("takeCode must run by itself");
  const found = await s.db.get<{ address: string; user_id: number | null; code_hash: string; data: any }>(
    `UPDATE codes SET attempts = attempts + 1 WHERE id = $1 AND purpose = $2 AND attempts < ${GUESSES} AND created_at > now() - interval '15 minutes'
     RETURNING address, user_id, code_hash, data`, id, purpose);
  if (!found) throw new Problem(400, "This code no longer works. Ask for a new one.");
  if (!same(found.code_hash, sha256(id + digits))) throw new Problem(400, "That is not the right code.");
  if (!(await s.db.run("UPDATE codes SET attempts = 99 WHERE id = $1 AND attempts < 99", id))) throw new Problem(400, "This code no longer works. Ask for a new one.");
  return found;
}
export const codeText = (digits: string) => ({ subject: "Your Cartora code", text: `Your Cartora code is ${digits}. It works for 15 minutes. If you did not ask for it, ignore this message.` });

export const byContact = (s: Shop, address: string) =>
  s.db.get<{ id: number; password_hash: string; status: string; totp_secret: string | null; totp_enabled: boolean; totp_last_step: number }>(
    `SELECT * FROM users WHERE ${address.includes("@") ? "email" : "phone"} = $1`, address);

/** Checks a code from the authenticator app. Each code works once. */
export async function secondStep(s: Shop, userId: number, digits: string): Promise<boolean> {
  const user = (await s.db.get<{ totp_secret: string | null; totp_last_step: number }>("SELECT totp_secret, totp_last_step FROM users WHERE id = $1", userId))!;
  const step = user.totp_secret ? checkTotp(s.vault.open(user.totp_secret), digits, user.totp_last_step) : undefined;
  return step !== undefined && (await s.db.run("UPDATE users SET totp_last_step = $2 WHERE id = $1 AND totp_last_step < $2", userId, step)) === 1;
}

export function authRoutes(s: Shop, routes: Routes) {
  routes.in("Accounts");
  routes.get("/auth/session", { summary: "Who is signed in, and how the shop is set up", access: "anyone" }, async ({ user }) => ({
    user: user ?? null, demo: Boolean(s.demo), staff_two_step: s.staffTwoStep,
    unread: user ? (await s.db.get<{ n: number }>("SELECT count(*) AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL", user.id))!.n : 0,
  }));

  routes.post("/auth/register", {
    summary: "Ask for an account with an email address or a mobile number", access: "anyone", strict: true, status: 202,
    body: z.strictObject({ contact, name: text(80), password }),
  }, async ({ body }) => {
    // The answer is the same whether or not the address has an account. Only its owner learns more, by message.
    const password_hash = await hashPassword(body.password);
    const taken = await byContact(s, body.contact);
    return {
      request: await sendCode(s, "register", body.contact, null, { name: body.name, password_hash }, (digits) =>
        taken ? { subject: "You already have a Cartora account", text: "Someone, perhaps you, tried to register this address. You already have an account. If you forgot your password, reset it." } : codeText(digits)),
    };
  });
  for (const path of ["/auth/verify-email", "/auth/verify-mobile"]) {
    routes.post(path, { summary: "Confirm the code. This creates the account and signs in", access: "anyone", strict: true, body: z.strictObject({ request: z.uuid(), code }) }, async ({ body, req, res }) => {
      const { address, data } = await takeCode(s, "register", body.request, body.code);
      if (await byContact(s, address)) throw new Problem(400, "This code no longer works. Ask for a new one.");
      const id = await s.db.insert("users", { [address.includes("@") ? "email" : "phone"]: address, name: data.name, password_hash: data.password_hash });
      await record(s, req, "registered", id, address);
      return startSession(s, res, id);
    });
  }

  routes.post("/auth/login", {
    summary: "Sign in", access: "anyone", strict: true,
    body: z.strictObject({ contact, password: z.string().max(200), code: code.optional() }),
  }, async ({ body, req, res }) => {
    await limitFailures(s, body.contact);
    const user = await byContact(s, body.contact);
    const right = await checkPassword(body.password, user?.password_hash ?? DUMMY); // takes as long for unknown addresses
    if (!user || !right || user.status === "deleted") {
      await record(s, req, "failed", user?.id ?? null, body.contact);
      throw new Problem(401, "The address or password is not right.", "wrong_password");
    }
    if (user.status === "suspended") throw new Problem(403, "This account is suspended. Please contact us.", "suspended");
    if (user.totp_enabled) {
      if (!body.code) throw new Problem(401, "Enter the code from your authenticator app.", "code_needed");
      if (!(await secondStep(s, user.id, body.code))) {
        await record(s, req, "failed", user.id, body.contact);
        throw new Problem(401, "That code is not right. Wait for the next one and try again.", "code_needed");
      }
    }
    await record(s, req, "signed in", user.id, body.contact);
    return startSession(s, res, user.id, user.totp_enabled);
  });
  routes.post("/auth/logout", { summary: "Sign out", access: "anyone" }, async ({ user, req, res }) => {
    const token = sessionToken(s, req);
    if (token) await s.db.run("DELETE FROM sessions WHERE token_hash = $1", sha256(token));
    if (user) await record(s, req, "signed out", user.id);
    res.clearCookie(cookieName(s), { path: "/", secure: s.https });
  });

  routes.post("/auth/forgot-password", { summary: "Ask for a code to reset a password", access: "anyone", strict: true, status: 202, body: z.strictObject({ contact }) }, async ({ body }) => {
    const user = await byContact(s, body.contact);
    const known = user && user.status !== "deleted";
    return {
      request: await sendCode(s, "reset", body.contact, known ? user.id : null, {}, (digits) =>
        known ? codeText(digits) : { subject: "No Cartora account", text: "Someone, perhaps you, asked to reset a password, but this address has no account." }),
    };
  });
  routes.post("/auth/reset-password", { summary: "Set a new password with the code. Signs out everywhere", access: "anyone", strict: true, body: z.strictObject({ request: z.uuid(), code, password }) }, async ({ body, req }) => {
    const { user_id } = await takeCode(s, "reset", body.request, body.code);
    if (!user_id) throw new Problem(400, "This code no longer works. Ask for a new one.");
    await s.db.update("users", user_id, { password_hash: await hashPassword(body.password) });
    await endSessions(s, user_id);
    await record(s, req, "password reset", user_id);
  });

  if (s.demo) {
    const { messages, simulator } = s.demo;
    routes.in("Demo");
    routes.get("/demo/messages", { summary: "Emails and SMS the demo would have sent", access: "anyone" }, async () => messages.slice(0, 10));
    routes.post("/demo/sign-in", { summary: "Be one of the demo people", access: "anyone", body: z.strictObject({ email: z.email() }) }, async ({ body, res }) => {
      const user = await byContact(s, body.email);
      if (!user) throw new Problem(404, "Not one of the demo people.");
      return startSession(s, res, user.id, true);
    });
    routes.post("/demo/pay", {
      summary: "Pay with the simulated gateway", access: "customer",
      body: z.strictObject({ gateway_order_id: z.string(), method: z.enum(["upi", "card", "netbanking"]), outcome: z.enum(["success", "failure", "pending"]) }),
    }, async ({ body }) => {
      const answer = await simulator.pay(body.gateway_order_id, body.method, body.outcome);
      if (body.outcome === "pending") setTimeout(() => void simulator.settle(answer.gateway_payment_id).catch(() => {}), 6000).unref();
      return answer;
    });
  }
}
