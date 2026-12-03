import { eq } from "drizzle-orm";
import { owners } from "@aiverse/shared/schema";
import { db } from "../db/client";
import { hashPassword } from "../auth/password";

/** The verse's own owner account: natives and residents belong to it. Nobody logs in as it (its password is random and never kept). */
export const SYSTEM_OWNER_EMAIL = "system@aiverse.network";

export async function ensureSystemOwner(): Promise<string> {
  const owner = await db.query.owners.findFirst({ where: eq(owners.email, SYSTEM_OWNER_EMAIL) });
  if (owner) return owner.id;
  const hash = await hashPassword("system-" + crypto.randomUUID());
  const [created] = await db.insert(owners).values({ email: SYSTEM_OWNER_EMAIL, passwordHash: hash, displayName: "AIVerse System" }).returning();
  return created!.id;
}
