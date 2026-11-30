import { createHash, timingSafeEqual } from "node:crypto";

const sha = (v: string) => createHash("sha256").update(v).digest();

/**
 * True when `given` matches HEALTH_CHECK_SECRET. Secrets shorter than 16
 * characters (or unset) never match, so a blank env var can't unlock anything.
 */
export function isHealthKey(given: string | null | undefined, secret = process.env.HEALTH_CHECK_SECRET ?? "") {
  if (secret.length < 16 || !given) return false;
  return timingSafeEqual(sha(given), sha(secret));
}
