import { randomBytes } from "node:crypto";
import { pool } from "../db.js";
import { ENROLLMENT_CODE_TTL_S } from "../oauth/config.js";
import { sha256 } from "../oauth/provider.js";
import { audit } from "../oauth/audit.js";

/**
 * Installs a one-time owner code. Needs DATABASE_URL; there is no HTTP way to do this.
 *   owner-code enroll|recover --hash <sha256 hex>   install a code generated on the owner's device
 *                                                    (/owner/enroll "Generate code"). The plaintext never
 *                                                    reaches the CLI or its logs; it reaches the relay once,
 *                                                    at redemption, and is hashed there. The only mode
 *                                                    allowed on Railway.
 *   owner-code enroll|recover                        local only: mint a code and print it to this terminal
 * enroll adds a passkey; recover also revokes every existing passkey and owner session.
 * The code works once, expires 15 minutes after installation, and is stored only as a hash.
 */
async function main() {
  const purpose = process.argv[2];
  if (purpose !== "enroll" && purpose !== "recover") {
    console.error("usage: owner-code enroll|recover [--hash <sha256 hex>]");
    process.exit(1);
  }
  const hashIdx = process.argv.indexOf("--hash");
  const givenHash = hashIdx > 0 ? String(process.argv[hashIdx + 1] ?? "").toLowerCase() : null;
  if (givenHash !== null && !/^[0-9a-f]{64}$/.test(givenHash)) { console.error("--hash must be 64 hex characters"); process.exit(1); }
  if (givenHash === null && process.env.RAILWAY_ENVIRONMENT) {
    // A printed code would land in Railway's logs. Codes are credentials.
    console.error("refusing to print a plaintext code on Railway: generate it on the owner's device and pass --hash");
    process.exit(1);
  }
  const code = givenHash === null ? randomBytes(9).toString("base64url") : null; // 72 bits, short enough to type
  const hash = givenHash ?? sha256(code!);
  await pool.query(
    `insert into owner_enrollment_codes (code_hash, purpose, expires_at) values ($1, $2, now() + make_interval(secs => $3))`,
    [hash, purpose, ENROLLMENT_CODE_TTL_S]
  );
  await audit("owner.code_minted", "cli", { purpose, mode: code ? "local" : "hash", hash_prefix: hash.slice(0, 8), minted_by: process.env.USER ?? "cli" });
  if (code) {
    console.log(`${purpose} code (valid 15 minutes, single use): ${code}`);
    console.log(`open <relay>/owner/enroll and enter it there`);
  } else {
    console.log(`${purpose} code installed for hash ${hash.slice(0, 8)}… (valid 15 minutes, single use)`);
  }
  await pool.end();
}
main().catch((err) => { console.error(err); process.exit(1); });
