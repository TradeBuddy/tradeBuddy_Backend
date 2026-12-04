/**
 * One-time admin bootstrap. There is deliberately no self-serve way to become an admin,
 * so this script (run on the server, where DATABASE_URL points at the real DB) promotes
 * an existing account to ADMIN, or creates a fresh admin when a password is given.
 *
 *   npm run make-admin -- <email>                 promote an existing user to ADMIN
 *   npm run make-admin -- <email> <password>      create a new ADMIN (if the email is free)
 *
 * After it runs, log in with that email/password and you'll see Admin -> Live users.
 */
import { prisma } from "../src/config/database.js";
import { hashPassword } from "../src/utils/password.js";

async function main(): Promise<void> {
  const [email, password] = process.argv.slice(2);
  if (!email) {
    console.error("Usage: npm run make-admin -- <email> [password]");
    process.exit(1);
  }

  const existing = await prisma.user.findUnique({ where: { email } });

  if (existing) {
    if (existing.role === "ADMIN") {
      console.log(`✓ ${email} is already an ADMIN (id ${existing.id}). Log in with their existing password.`);
      return;
    }
    const user = await prisma.user.update({ where: { email }, data: { role: "ADMIN" } });
    console.log(`✓ Promoted ${email} to ADMIN (id ${user.id}). Log in with their existing password - no password change.`);
    return;
  }

  if (!password) {
    console.error(`No user with email ${email}. To create a new admin, pass a password:\n  npm run make-admin -- ${email} <password>`);
    process.exit(1);
  }

  const passwordHash = await hashPassword(password);
  const user = await prisma.user.create({
    data: { email, passwordHash, name: "Admin", role: "ADMIN", hasAcknowledgedRisk: true },
  });
  console.log(`✓ Created ADMIN ${email} (id ${user.id}). Log in with that email and the password you just set.`);
}

main()
  .catch((error) => {
    console.error("make-admin failed:", error);
    process.exit(1);
  })
  .finally(() => void prisma.$disconnect());
