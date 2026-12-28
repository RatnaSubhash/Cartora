// Gives an existing account a staff role. The first super administrator can only be made here, on the server itself.
//   npm run admin -- you@example.org                    makes a super administrator
//   npm run admin -- you@example.org order_manager      or any other role; "customer" takes the role away
import { connect } from "./core/db.ts";

const [contact, role = "super_administrator"] = process.argv.slice(2);
if (!contact || !process.env.DATABASE_URL) {
  console.error("Usage: DATABASE_URL=... npm run admin -- <email or +91 number> [role]");
  process.exit(1);
}
const db = connect(process.env.DATABASE_URL, 1);
const done = await db.transaction(async () => {
  if (!(await db.get("SELECT 1 FROM roles WHERE id = $1", role))) return `There is no role “${role}”. Roles: ${(await db.all("SELECT id FROM roles ORDER BY id")).map((r) => r.id).join(", ")}`;
  const user = await db.get<{ id: number }>("UPDATE users SET role_id = $2 WHERE (email = lower($1) OR phone = $1) AND status = 'active' RETURNING id", contact, role);
  if (!user) return `${contact} has no account yet. Create one in the shop first.`;
  await db.run("DELETE FROM sessions WHERE user_id = $1", user.id);
  await db.insert("audit_logs", { action: "changed role on the server", entity: "customer", entity_id: String(user.id), details: { to: role } });
  return undefined;
});
await db.close();
if (done) {
  console.error(done);
  process.exit(1);
}
console.log(`${contact} now has the role ${role}. Sign in again to use it.`);
