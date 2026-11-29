// Run locally (never on Railway). Writes plaintext staging tokens to the file you name (mode 600)
// and prints only the SEED_HASHES value to set on the staging suite-runner service.
//   node ops/mint-staging-tokens.mjs ~/fs-staging-tokens.json stg-claude-a stg-claude-b
import { randomBytes, createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
const [out, ...ids] = process.argv.slice(2);
if (!out || !ids.length || ids.some((i) => !/^stg-[a-z0-9-]+$/.test(i))) { console.error("usage: mint-staging-tokens.mjs <outfile> stg-<id>..."); process.exit(1); }
const tokens = {}, hashes = [];
for (const id of ids) { const t = randomBytes(32).toString("base64url"); tokens[id] = t; hashes.push(`${id}:${createHash("sha256").update(t).digest("hex")}`); }
writeFileSync(out, JSON.stringify({ relay: "https://relay-staging-7f861e11.up.railway.app/mcp", minted_at: new Date().toISOString(), tokens }, null, 1), { mode: 0o600 });
console.log(hashes.join(","));
