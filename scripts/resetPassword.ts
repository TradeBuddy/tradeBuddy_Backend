/**
 * Sets a new password for an existing account. Passwords are stored only as hashes, so a forgotten one can't be
 * recovered - only replaced. Run on the server, where DATABASE_URL points at the real DB.
 *
 *   npm run reset-password -- <email> <new-password>
 */
import { prisma } from "../src/config/database.js";
import { hashPassword } from "../src/utils/password.js";

async function main(): Promise<void> {
  const [email, password] = process.argv.slice(2);
  if (!email || !password) {
    console.error("Usage: npm run reset-password -- <email> <new-password>");
    process.exit(1);
  }
  if (password.length < 8) {
    console.error("Use a password of at least 8 characters.");
    process.exit(1);
  }
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    console.error(`No user with email ${email}.`);
    process.exit(1);
  }
  await prisma.user.update({ where: { email }, data: { passwordHash: await hashPassword(password) } });
  console.log(`✓ Password changed for ${email} (${user.role}). Log in with the new password.`);
}

main()
  .catch((error) => {
    console.error("reset-password failed:", error);
    process.exit(1);
  })
  .finally(() => void prisma.$disconnect());
