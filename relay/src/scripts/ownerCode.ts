import { randomBytes } from "node:crypto";
import { pool } from "../db.js";
import { ENROLLMENT_CODE_TTL_S } from "../oauth/config.js";
import { sha256 } from "../oauth/provider.js";
import { audit } from "../oauth/audit.js";

/**
 * Mints a one-time owner code. Needs DATABASE_URL; there is no HTTP way to do this.
 *   owner-code enroll    add a passkey
 *   owner-code recover   add a passkey and revoke every existing passkey and owner session
 * The code works once, expires in 15 minutes, and is stored only as a hash.
 */
async function main() {
  const purpose = process.argv[2];
  if (purpose !== "enroll" && purpose !== "recover") {
    console.error("usage: owner-code enroll|recover");
    process.exit(1);
  }
  const code = randomBytes(9).toString("base64url"); // 72 bits, short enough to type
  await pool.query(
    `insert into owner_enrollment_codes (code_hash, purpose, expires_at) values ($1, $2, now() + make_interval(secs => $3))`,
    [sha256(code), purpose, ENROLLMENT_CODE_TTL_S]
  );
  await audit("owner.code_minted", "cli", { purpose, minted_by: process.env.USER ?? "cli" });
  console.log(`${purpose} code (valid 15 minutes, single use): ${code}`);
  console.log(`open <relay>/owner/enroll and enter it there`);
  await pool.end();
}
main().catch((err) => { console.error(err); process.exit(1); });
