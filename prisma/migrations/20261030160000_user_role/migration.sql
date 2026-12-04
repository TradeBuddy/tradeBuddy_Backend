-- User.role (and its enum) was added straight to the database, outside the migration history, so a database built from
-- migrations had no admin flag. Guarded: on a database that already has them (production) this changes nothing.

-- CreateEnum
DO $$ BEGIN
    CREATE TYPE "Role" AS ENUM ('USER', 'ADMIN');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AlterTable
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "role" "Role" NOT NULL DEFAULT 'USER';
