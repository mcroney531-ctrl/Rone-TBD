# Relay backups: runbook

The relay's production database is backed up nightly to Cloudflare R2, outside Railway. Backups are encrypted to Rone's `age` key, and only Rone can decrypt them, on Rone's PC. Each backup is also **signed** by the backup job, and restore refuses anything the job didn't sign.

**What the signature does and doesn't protect.** It protects against a compromise of the **storage** side. Someone holding the R2 token, or anything else able to write to the bucket, **can** put objects there, including bogus ones under `nightly/` that show up in the dashboard; selecting one just makes the restore refuse it. What they can't do is produce an archive restore will accept, or substitute a different genuine backup for the selected one. It does **not** protect against a compromise of the **signing environment**: anyone who controls the backup services in Railway (their sealed variables, their code or their deployments) can sign whatever they like. That environment is the same trust domain as the production database itself, so the signature adds no protection there, and it is not described as doing so anywhere.

Rone's key is **post-quantum** (`age1pq1…`, ML-KEM-768 + X25519). Encrypting to it or decrypting with it needs `age` 1.3 or newer, both in the job image (built from source at v1.3.1) and on Rone's PC. The restore job's one-time key is a classic X25519 key, which every version handles. The signature is Ed25519 (not post-quantum); it proves origin, not secrecy.

**Recovery targets** (targets, not guarantees):
- At most 24 hours of lost data, from nightly backups.
- About 20 to 30 minutes to restore once the decision is made.
- A pre-migration backup gives a zero-loss rollback **only to the drained cutover point**. Writes made after production resumes are not in it.

## What runs where

| Piece | Where | What it does |
|---|---|---|
| `relay-backup` | Railway, `agent-relay-cockpit`, cron `17 8 * * *` UTC | `backup.sh` with `BACKUP_PREFIX=nightly` |
| `relay-backup-manual` | Same project, no cron | `backup.sh` with `BACKUP_PREFIX=pre-migration`. Start it by redeploying. |
| Backups | R2 `fs-relay-backups/nightly/` (35 days) and `pre-migration/` (180 days) | Bucket-locked for their whole retention: no delete, no overwrite, even with valid credentials (verified with the job's own token on 2026-12-09: `409 ObjectLockedByBucketPolicy`). Uploads are also create-only: each is one signed PUT with `If-None-Match: *`, which R2 honours (`412` on an existing key). |
| Status | R2 `status/latest-<prefix>.json` | Informational only. Not recovery evidence. |
| Alerts | healthchecks.io check `fs-relay-backup` | Emails on an explicit failure (including configuration and start-up failures), or when no success arrives within 26 hours |
| Signing key | Sealed `BACKUP_SIGNING_KEY` on both backup services; public half pinned in `allowed_signers` (in the repository and the image) | Signs every manifest; restore verifies before anything touches a database |
| Restore drill | A throwaway Railway project with an empty Postgres, a `restore` service and a `smoke` service | `restore.sh`, then `drill-smoke.mjs` |
| Tests | `test/regress.sh` against a throwaway server | Role, backup, restore and smoke regression cases |

**Each backup** is one file, `<prefix>/<UTC time>_<deployment id>.tar.age`. It's a tar archive, encrypted to Rone's public key, containing:
- **`data.dump`:** the database, in `pg_dump` custom format, without owners or privileges.
- **`schema.sql`:** the schema, as captured in the same snapshot.
- **`manifest.json`:** the object's own name, exact row counts and the migration ledger from that snapshot, the sequence safety invariant, and checksums of the other files.
- **`manifest.json.sig`:** the backup job's signature over the manifest.

## Before every consequential migration or deploy

1. Drain traffic.
2. Run `relay-backup-manual` (a fresh deploy of the pinned commit; see "Railway: redeploy is not deploy").
3. Check the commit that actually deployed, from the build and the log, not just the configured source pin. It must be the verified one, `9f5704b` or later.
4. Wait for its log to show `DONE pre-migration/...`, and for healthchecks.io to show success on `fs-relay-backup-manual`.
5. Only then migrate.
6. **Pause `fs-relay-backup-manual` again** in healthchecks.io. The manual check has no pure on-demand mode: its period and grace are 365 days, it is kept paused between uses, and a ping resumes it. Left unpaused, it would eventually report a missed run.

Deploy plans list this as a required step. Manual runs ping only `fs-relay-backup-manual`, never the nightly check, so they cannot hide a missed nightly backup.

Deploy plans list this as a required step.

## Rone's one-time Windows check (before go-live)

`age` handles binary data, and **Windows PowerShell 5.1 can corrupt binary data piped between two programs**. The restore step therefore always runs its pipe through `cmd /c`, which passes the bytes through untouched on any PowerShell version.

Run this once, in the folder that holds `fs-backup-key.txt`. It must print `True`:

```powershell
age-keygen -o rt-recipient.txt
$rt = age-keygen -y rt-recipient.txt
$b = New-Object byte[] 5242880; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [IO.File]::WriteAllBytes("$PWD\rt-plain.bin", $b)
age -r (age-keygen -y fs-backup-key.txt) -o rt-step1.age rt-plain.bin
cmd /c "age -d -i fs-backup-key.txt rt-step1.age | age -r $rt -o rt-step2.age"
age -d -i rt-recipient.txt -o rt-back.bin rt-step2.age
(Get-FileHash rt-plain.bin).Hash -eq (Get-FileHash rt-back.bin).Hash
Remove-Item rt-*
```

This encrypts 5 MB of random data to your key, then decrypts and re-encrypts it in one pipe, exactly as a restore does. Finally it checks the result byte for byte. (Done 2026-12-02: `True`.)

## The backup job's signing key (one-time, before go-live)

Rone generates it on the PC, in PowerShell 7, in the `fs-backup` folder. Press Enter twice when asked for a passphrase (the job can't type one):

```powershell
ssh-keygen -t ed25519 -C fs-relay-backup -f fs-backup-signing
[Convert]::ToBase64String([IO.File]::ReadAllBytes("$PWD\fs-backup-signing")) | Set-Clipboard
```

- Paste the clipboard into the sealed variable `BACKUP_SIGNING_KEY` on both backup services. Keep `fs-backup-signing` in the password manager.
- Send Claude only `fs-backup-signing.pub` (one line starting `ssh-ed25519`). It is committed to `allowed_signers`, and the image is rebuilt.
- Until a key is pinned, backup and restore both refuse to run. A backup whose key doesn't match the pinned one is refused, with a `/fail` alert.
- **Rotating:** generate a new key, add its line to `allowed_signers` (keep the old line so older backups still verify), update the sealed variable, redeploy.

## Restore: the shared procedure (drill or real recovery)

**Your private key never leaves your PC.** The restore job proves itself through its Railway log, which is the trusted channel. Don't take a one-time key or object name from chat.

1. **Rone:** in the Cloudflare dashboard, choose the backup in `nightly/` or `pre-migration/` and download it.
2. **Claude:** set `RESTORE_BACKUP_KEY` on the `restore` service to that object's full name (for example `nightly/2026-12-05T08-17-00Z_ab12cd34.tar.age`), and start it against an **empty** target database with `RESTORE_MODE=drill` or `recovery`. It refuses a target holding any user object.
3. **Rone:** in Railway, open the restore job's **Deploy Logs**. Check that the `selected backup` line names the file you downloaded, then copy two lines:
   - `ONE-TIME PUBLIC KEY: age1…`
   - `UPLOAD AS: drill/restore-<id>.age`
4. **Rone**, in PowerShell in the folder with your key and the downloaded file:
   ```powershell
   cmd /c "age -d -i fs-backup-key.txt <downloaded-file>.tar.age > NUL"
   if ($LASTEXITCODE -ne 0) { throw "the backup does not decrypt with this key; stop" }
   cmd /c "age -d -i fs-backup-key.txt <downloaded-file>.tar.age | age -r <ONE-TIME PUBLIC KEY> -o restore.age"
   if ($LASTEXITCODE -ne 0) { throw "re-encryption failed; delete restore.age and stop" }
   ```
   The first line proves the whole file decrypts (it writes nothing). The second re-encrypts it; the decrypted backup exists only inside the pipe and is never written to disk. If anything still went wrong in the pipe, the job catches it: a truncated or altered archive fails the signature or checksum checks.
5. **Rone:** rename `restore.age` to exactly the name from the log, `restore-<id>.age`, and upload it to the bucket's `drill/` folder. Then delete the local `restore.age`.
6. **The job then, before anything touches the database:**
   - picks up only that name, and decrypts it with its one-time key (held in memory-backed `/dev/shm` when the container has it; the log says which);
   - verifies the manifest's signature against the pinned key: **an archive the backup job didn't sign is refused**, even one correctly encrypted to the one-time key;
   - checks the manifest names exactly `RESTORE_BACKUP_KEY`: **a different genuine backup is refused**;
   - checks every file against the manifest's checksums;
   - checks every table is listed in `tables.inventory` (drill: refused otherwise; recovery: loud warning).
7. **Then it restores in one transaction.** In a drill, the same transaction first proves each credential table restored completely, then empties it, so copied credentials are **never committed**. Any failure rolls the whole restore back and the target stays empty.
8. **Then it verifies** row counts, migration ledger, sequence invariant and schema against the signed manifest. Only after that does a drill get its "verified" marker (`drill_meta.verified`), and only then is the upload deleted.

If the job fails after the restore committed, its log says `DRILL TARGET IS NOT VALID`. The smoke test refuses that database anyway (no marker); delete the drill project.

## Monthly drill

1. Create the drill project: an empty Postgres 18, plus the `restore` and `smoke` services, with `TARGET_DATABASE_URL` pointing at the drill Postgres.
2. Run the shared procedure with `RESTORE_MODE=drill`. The copied credentials (agent tokens; OAuth grants, tokens, codes, sessions, passkeys and challenges, once those tables exist) are never committed to the drill database.
3. Run `smoke`, which is `drill-smoke.mjs` at the production commit. It refuses to start unless the database carries the verified-drill marker, every table is in `tables.inventory`, and every credential table is completely empty, its own agent's included (so it runs once per restore; restore again to re-run it). It then starts the relay and checks:
   - `/healthz`,
   - `whoami` with its drill-only token,
   - `get_inbox`,
   - `list_events` from 0 against the restored event count,
   - `send_message`.
4. Record the result, then delete the drill project.

## Real disaster recovery

1. **Stop writes.** Scale the production `relay` service to 0, so nothing writes to a broken or half-restored state.
2. **Create a new Railway Postgres 18** in `agent-relay-cockpit`.
3. **Run the shared procedure** with `RESTORE_MODE=recovery`, targeting the new database. Credentials are kept, because they're what let the agents back in. Access is **not** reopened yet.
4. **Reconcile credentials** (next section) **before** the relay accepts any traffic.
5. **Point the relay at the new database.** Set `DATABASE_URL` to the new Postgres's reference, then redeploy and check `/healthz`.
6. **Smoke-test as the owner.** Use `whoami` with a freshly issued token, then reopen access.
7. **Restore backups.** Run `setup-role.sh` against the new database to recreate `relay_backup`, re-point both backup services at it, and run `relay-backup-manual` once.
8. **Tell the agents** that anything written after the backup's `taken_at` time is gone.

### Reconcile credentials

A backup brings credentials back exactly as they were at `taken_at`. Two things follow:
- **A credential revoked after that time comes back to life.**
- **One issued after that time is missing.**

So the default is to **rotate everything**, not to trust the restored set:

- **Agent tokens:**
  1. Revoke every restored credential: `update agent_credentials set revoked_at = now() where revoked_at is null`.
  2. Issue a new token per agent, with the form that matches the deployed commit:
     - 59310aa and earlier: `npm run create-agent -- <agent_id> <display_name> <claude|gpt|other> [label]`
     - R6 and later: `npm run create-agent -- <agent_id> <display_name> <claude|gpt|other> --scope all|restricted [--grant project:observe|participate ...] [--label L]`
  3. Update each launcher's `AGENT_RELAY_TOKEN_*`.
- **OAuth, once enabled** (to be verified against the OAuth release before it goes live, as part of its rollout gate):
  1. Run `npm run oauth-grants revoke-all`. This ends every grant, unexchanged code and pending request.
  2. Treat restored passkeys as unknown: run owner **recovery** with `npm run owner-code recover`, which revokes every passkey, session and outstanding code, then enroll a new passkey.
  3. Reconnect ChatGPT.
- **The backup role:** set a new password through `setup-role.sh` with a new `BACKUP_ROLE_PASSWORD`.

Only after this do you reopen access.

## The backup role

`relay_backup` can read the relay database's `public` schema. It holds no privilege to write data, objects or server configuration anywhere. Like every PostgreSQL role, it can still change its **own** password and store its **own** session defaults; `verify-role.sh` flags any stored setting other than the read-only default, and setup resets them. `setup-role.sh` creates it and can be re-run (to rotate its password). It:

1. refuses, **with nothing changed**, unless it is connected as a superuser, no other non-superuser login role exists, no non-superuser session is on the relay database, **no `relay_backup` session is connected** (wait for a running backup to finish), and `BACKUP_DATABASE_URL` has the form `postgresql://relay_backup:<password>@host[:port]/db[?options]`, where `<password>` is exactly `BACKUP_ROLE_PASSWORD` (in the user part, not the query string), and libpq itself accepts both that URL and setup's verifier URL, with the server reachable (`pg_isready`);
2. if the role already exists, **removes its LOGIN first** (and ends any session that slipped in since step 1), so its old password admits nothing from then on; then audits it and refuses if it holds anything this run would not remove (direct grants, memberships, per-database role settings, parameter grants). After such a refusal the role stays without LOGIN, so backups stop and alert until setup is re-run successfully;
   Throughout steps 3 and 4 the role's password is a **throwaway** that setup generates and never prints; the real `BACKUP_ROLE_PASSWORD` is installed only after verification passes. So nothing holding the real credentials can connect, or write through an unexpected grant, while the role is unverified.
3. applies everything in **one transaction**, which first prints the before-state and the reversal (read inside that same transaction, so they can't go stale) and refuses if any of those PUBLIC permissions was granted by a role other than the object's owner: the role (login, connection limit 2, no attributes), the belt-only `default_transaction_read_only`, CONNECT on the relay database, SELECT on its tables and sequences (and future ones), and two server hardening steps:
   - `REVOKE EXECUTE` on the large-object creators (`lo_create`, `lo_creat`, `lo_from_bytea`) `FROM PUBLIC` in the relay database. Large objects persist outside any table, and nothing in the relay uses them. Superusers keep them.
   - `REVOKE CONNECT ... FROM PUBLIC` on every other database on the server, **template databases included** (Railway's default `postgres`, and `template1`, which accepts connections by default). Superusers keep access, and creating databases is unaffected.
4. runs `verify-role.sh`, then installs the real password.

**From its first change on, every way setup can end short of success** (a refusal, a rolled-back transaction, failed verification, a failed password install, or being interrupted or stopped) **runs the same lockout**. Setup's own handlers for INT, TERM and HUP only set a flag: setup stops at its next checkpoint and exits through the same handler, and repeated signals change nothing. A signal can still end setup another way, for example a Ctrl-C to the whole process group that kills the command setup is running. That counts as an ordinary failure, also goes through the handler, and still ends with a truthful result line (exceptions under Known limitations below). In the lockout, the role's LOGIN is removed, every `relay_backup` session is terminated and waited for, and setup re-checks over two seconds that none remains. Committed revocations stay (they only remove access).

**Every setup run ends with exactly one `SETUP RESULT:` line**, and that line is the state to act on:
- `SETUP RESULT: VERIFIED`: done.
- `SETUP RESULT: REFUSED`: a check before any change failed (the line above it says which); nothing was changed.
- `SETUP RESULT: LOCKED OUT`: the role cannot log in with any password and no session remains. Fix the reported problem, then re-run setup. Backups fail and alert until it succeeds.
- `SETUP RESULT: LOCKOUT FAILED`: run the two commands that line prints, as the owner, now.
- **No `SETUP RESULT:` line at all**: the run did not finish normally (killed outright with SIGKILL, host failure, or anything else that stopped it before its exit handler), so the role's state is unknown: run `alter role relay_backup nologin;` and `select pg_terminate_backend(pid) from pg_stat_activity where usename = 'relay_backup';` as the owner, then re-run setup. Lowercase `lockout:` lines earlier in the log are intermediate steps, not a result.

Residual: the session re-check is bounded (five passes over two seconds). A connection that passed the login check in the instant before LOGIN was removed, but only appears in `pg_stat_activity` after the last pass, would not be seen. After the transaction, the only working password is setup's own throwaway, used only by its verifier, which has exited, so this can only concern a re-key that ends in refusal, and only a holder of the previously verified password. If that matters at the time, check `select count(*) from pg_stat_activity where usename = 'relay_backup'` a minute after a refusal.

**Known limitations (accepted at the end of the review cycle; none can leave an improperly authorized role usable, and each has a recovery path):**
- **A signal before setup's handlers exist.** Setup installs its handlers near its start, before any database access. A signal in that instant ends it with no `SETUP RESULT:` line and nothing changed. The no-result rule above then has you disable the role by hand: unnecessary, but safe. Re-run setup.
- **Connection options in `BACKUP_DATABASE_URL`.** Keep the URL to `postgresql://relay_backup:<BACKUP_ROLE_PASSWORD>@host:port/db`, with at most `?sslmode=...`. Setup refuses a literal `password=` option, but libpq also decodes percent-encoded option names (`?pass%77ord=...`), and those would override the password. Setup then fails verification and ends `SETUP RESULT: LOCKED OUT`, or `SETUP RESULT: LOCKOUT FAILED` (with the commands to run) if the lockout itself fails. It can never report VERIFIED that way, because the verifier inherits the same wrong password. Fix the URL and re-run.
- **Output failure after success.** If setup's own log output fails (a full disk) after verification passed and the real password was installed, it can exit without a result line. The role is then **correctly authorized and usable**, not locked out. Setup does not disable it in this case. The missing result line means you can't tell that from the log, so the no-result rule has you disable it by hand (conservative), then re-run setup.

`verify-role.sh` proves the limits two independent ways, and treats a check that can't complete as a failure:
- **As the owner, in every database the role can connect to, template databases included**, an effective-privilege audit (`audit.sql`), which counts grants to PUBLIC: any write privilege on any relation or column (system catalogs included; the one exception is PUBLIC's by-design UPDATE on the `pg_settings` view, which is session-only `SET`), USAGE/UPDATE on any sequence, CREATE on any schema or database, executable SECURITY DEFINER routines, the large-object creators and `lo_compat_privileges`, large objects it owns or can write, foreign servers, anything it owns, default privileges, every relay table readable, and nothing readable in any other database. Plus, cluster-wide: no role attributes, membership in no role at all (so no predefined role such as `pg_write_all_data`), no `ALTER SYSTEM` or `SET` grant on any parameter (to the role or PUBLIC), and no stored role setting other than the read-only default.
- **As the role itself, with the read-only setting switched off**: live INSERT, UPDATE, DELETE and TRUNCATE attempts on every table in `public`, CREATE TABLE and CREATE SCHEMA, large-object creation, and reading password hashes, all of which must be refused by privilege; and an actual connection attempt to every database it has no CONNECT on (refused by privilege), and to every template with connections disabled for everyone (`template0`; refused).

### Reversing the two PUBLIC revocations

`setup-role.sh` prints, before changing anything, a `BEFORE` line for each database and function it will touch (its exact permission list at that moment) and a `REVERSAL` line for each permission it will take away from PUBLIC. **Keep the `REVERSAL` lines from the first production run** (later runs see the already-revoked state and print none). To undo the hardening, run exactly those lines as the database owner, in the relay database:

```sql
-- example of what the first run prints on a default Railway server:
grant connect on database postgres to public;
grant execute on function lo_create(oid) to public;
grant execute on function lo_creat(integer) to public;
grant execute on function lo_from_bytea(oid,bytea) to public;
```

They re-grant to PUBLIC, as the owner, only what PUBLIC held before. Setup refuses to run if any of those PUBLIC entries came from a grantor other than the owner, which is the only case where an owner-run reversal would differ. So applying them restores the prior PUBLIC entries exactly: grantee, grantor, privilege and grant option (`test/regress.sh` applies the printed lines and compares the full entries before and after). Setup's transaction first locks `pg_database`, `pg_authid` and `pg_proc` against change (for the few milliseconds it runs, with a 30-second wait limit), and re-checks the role and session assumptions under those locks. So the before-state, the reversal and the revocations all see the same committed state: a grant already in flight is waited for and then included (if it still collides with the update, the whole transaction rolls back and is retried, up to three times, re-reading everything under fresh locks), and a grant attempted meanwhile waits until setup has committed (`test/regress.sh` runs the two-session case). Never substitute a broader grant (for example `GRANT ALL`), and never grant these to `relay_backup` directly. Reversing them re-opens the paths the role audit checks for, so `verify-role.sh` will then fail; that is expected.

**Assumptions setup checks before revoking** (and refuses if any fails): it connects as a superuser; no other non-superuser login role exists; no non-superuser session is connected to the relay database (the relay connects as the superuser). It also prints which roles and applications are connected, and how many large objects exist, for the record.

**Accepted residuals:** the role can create TEMPORARY tables (they vanish with its session), and can hold a read-only transaction open within its two connections. Neither persists anything.

## What can appear in logs

The scripts never log the database password, the R2 keys, the healthchecks URL or any private key; healthchecks errors are reduced to curl's exit code. Uploads log only the HTTP status: the R2 keys reach curl through its config on standard input (never its arguments), and curl's own output and error text, which could include the signed request or the account endpoint, are discarded. Database connection strings are passed on command lines inside the single-purpose job container, so a process listing *inside that container* could show them. Raw error text from `psql`, `pg_dump` or `rclone` (used for reads and listings) can appear in failure messages; those tools don't print passwords.

**Upload outcomes.** A backup upload ends one of three ways, and the job never retries it:
- `HTTP 200`: created; the job then reads the object back and compares its sha256 before calling it a success.
- `412` or `409`: an object already exists at that key; the job fails and nothing is overwritten.
- Anything else, including no response at all: **uncertain**. R2 may have stored the object even though no success arrived. The job fails with `upload outcome ... is UNCERTAIN`, and nothing is deleted or overwritten (the bucket lock would refuse anyway). Check whether that object exists and matches before trusting or ignoring it; the next run uses a new name.

**Railway: redeploy is not deploy.** Redeploying a service re-runs its last deployment's **snapshot, configuration included**: a start-command or variable change made since is ignored. On 2026-12-09 that is how a redeploy meant to run a test command ran a real backup instead (harmless: it only added a backup). To run with changed configuration, make a fresh deployment (reconnect the source at the pinned commit, or deploy from the dashboard), and check the new deployment's reason is `deploy`, not `redeploy`. A scheduled (cron) service does not run on deploy; it runs on its schedule or with Run now.

## Maintenance

| | |
|---|---|
| Monthly | A restore drill, about 15 minutes |
| On every healthchecks.io email | Investigate the same day |
| On a new migration that adds a table | Add it to `tables.inventory` as `credential` or `data`, or drills refuse |
| On an `age` upgrade on Rone's PC | Nothing, unless a new release changes the key format. The job image pins its own `age` |
| On a Postgres major upgrade | Move the job image's `postgres:<major>` digest with it, since `pg_dump` must be at least as new as the server. Re-run `test/regress.sh` |
| Yearly, or on exposure | Rotate the R2 token. Rotate `BACKUP_ROLE_PASSWORD` with `setup-role.sh`. Rotate the signing key (above). |
| Always | Keep two copies of `fs-backup-key.txt`: a password manager and offline. Lose both and every backup is unreadable. |

## Later (Agent Ops), documented only

These parts generalize:
- the pipeline: snapshot, dump, in-container restore check, sign, encrypt, upload, ping,
- the one-time-key restore handoff with signature and selection checks,
- per-source `latest-*.json` files.

Each source would need its own read-only role, prefix, signing key and lock rules. Nothing beyond this one database is built.
