# Relay backups: runbook

The relay's production database is backed up nightly to Cloudflare R2, outside Railway. Backups are encrypted to Rone's `age` key, and only Rone can decrypt them, on Rone's PC.

Rone's key is **post-quantum** (`age1pq1…`, ML-KEM-768 + X25519). Encrypting to it or decrypting with it needs `age` 1.3 or newer, both in the job image (built from source at v1.3.1) and on Rone's PC. The restore job's one-time key is a classic X25519 key, which every version handles.

**Recovery targets** (targets, not guarantees):
- At most 24 hours of lost data, from nightly backups.
- About 20 to 30 minutes to restore once the decision is made.
- A pre-migration backup gives a zero-loss rollback **only to the drained cutover point**. Writes made after production resumes are not in it.

## What runs where

| Piece | Where | What it does |
|---|---|---|
| `relay-backup` | Railway, `agent-relay-cockpit`, cron `17 8 * * *` UTC | `backup.sh` with `BACKUP_PREFIX=nightly` |
| `relay-backup-manual` | Same project, no cron | `backup.sh` with `BACKUP_PREFIX=pre-migration`. Start it by redeploying. |
| Backups | R2 `fs-relay-backups/nightly/` (35 days) and `pre-migration/` (180 days) | Bucket-locked for their whole retention: no delete, no overwrite, even with valid credentials |
| Status | R2 `status/latest-<prefix>.json` | Informational only. Not recovery evidence. |
| Alerts | healthchecks.io check `fs-relay-backup` | Emails on an explicit failure, or when no success arrives within 26 hours |
| Restore drill | A throwaway Railway project with an empty Postgres, a `restore` service and a `smoke` service | `restore.sh`, then `drill-smoke.mjs` |

**Each backup** is one file, `<prefix>/<UTC time>_<deployment id>.tar.age`. It's a tar archive, encrypted to Rone's public key, containing:
- **`data.dump`:** the database, in `pg_dump` custom format, without owners or privileges.
- **`schema.sql`:** the schema, as captured in the same snapshot.
- **`manifest.json`:** exact row counts and the migration ledger from that snapshot, the sequence safety invariant, and checksums.

## Before every consequential migration or deploy

1. Drain traffic.
2. Redeploy `relay-backup-manual`.
3. Wait for its log to show `DONE pre-migration/...`, and for healthchecks.io to show success.
4. Only then migrate.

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

This encrypts 5 MB of random data to your key, then decrypts and re-encrypts it in one pipe, exactly as a restore does. Finally it checks the result byte for byte.

## Restore: the shared procedure (drill or real recovery)

**Your private key never leaves your PC.** The restore job proves itself through its Railway log, which is the trusted channel. Don't take a one-time key or object name from chat.

1. **Claude:** start the `restore` job against an **empty** target database, with `RESTORE_MODE=drill` or `recovery`. It refuses a non-empty target.
2. **Rone:** in the Cloudflare dashboard, download the chosen backup from `nightly/` or `pre-migration/`.
3. **Rone:** in Railway, open the restore job's **Deploy Logs**. Copy two lines from there:
   - `ONE-TIME PUBLIC KEY: age1…`
   - `UPLOAD AS: drill/restore-<id>.age`
4. **Rone**, in PowerShell in the folder with your key and the downloaded file:
   ```powershell
   cmd /c "age -d -i fs-backup-key.txt <downloaded-file>.tar.age | age -r <ONE-TIME PUBLIC KEY> -o restore.age"
   ```
   The decrypted backup exists only in memory for the moment of the pipe. It is never written to disk.
5. **Rone:** rename `restore.age` to exactly the name from the log, `restore-<id>.age`, and upload it to the bucket's `drill/` folder.
6. **Rone:** delete the local `restore.age`.
7. **The job then:**
   - picks up only that name,
   - decrypts with its one-time key,
   - checks the manifest checksums,
   - restores in a single transaction,
   - verifies row counts, migration ledger, sequence invariant and schema against the backup's own manifest,
   - deletes the upload.

   The one-time key ends with the container. If the upload wasn't encrypted to *this run's* key, the job refuses it, and the target stays untouched.

## Monthly drill

1. Create the drill project: an empty Postgres 18, plus the `restore` and `smoke` services, with `TARGET_DATABASE_URL` pointing at the drill Postgres.
2. Run the shared procedure with `RESTORE_MODE=drill`. The job **deletes every copied credential** before anything else can use the data:
   - agent tokens,
   - OAuth grants, tokens, codes, sessions and passkeys, once those tables exist.
3. Run `smoke`, which is `drill-smoke.mjs` at the production commit. It refuses to run if any copied credential remains. It creates its own drill-only token, starts the relay, and checks:
   - `/healthz`,
   - `whoami`,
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
  2. Issue a new token per agent with `npm run create-agent`.
  3. Update each launcher's `AGENT_RELAY_TOKEN_*`.
- **OAuth, once enabled:**
  1. Run `npm run oauth-grants revoke-all`. This ends every grant, unexchanged code and pending request.
  2. Treat restored passkeys as unknown: run owner **recovery** with `npm run owner-code recover`, which revokes every passkey, session and outstanding code, then enroll a new passkey.
  3. Reconnect ChatGPT.
- **The backup role:** set a new password through `setup-role.sh` with a new `BACKUP_ROLE_PASSWORD`.

Only after this do you reopen access.

## The backup role

`relay_backup` has `SELECT` on the relay database's `public` schema, and nothing else. It has no write privilege anywhere, is not a superuser, and is a member of no other role. Its `default_transaction_read_only` setting is a belt only; the boundary is the grants.

`setup-role.sh` creates it, can be re-run safely, and then runs `verify-role.sh`. That script switches the read-only setting **off** and proves, through actual privileges, that the role:
- can't `insert`, `update`, `delete`, `truncate`, `create`, `drop` or `alter`,
- can't read password hashes,
- can't become the owner,
- can read every relay table,
- can read nothing in any other database on the server.

## Maintenance

| | |
|---|---|
| Monthly | A restore drill, about 15 minutes |
| On every healthchecks.io email | Investigate the same day |
| On an `age` upgrade on Rone's PC | Nothing, unless a new release changes the key format. The job image pins its own `age` |
| On a Postgres major upgrade | Move the job image's `postgres:<major>` tag with it, since `pg_dump` must be at least as new as the server |
| Yearly, or on exposure | Rotate the R2 token. Rotate `BACKUP_ROLE_PASSWORD` with `setup-role.sh`. |
| Always | Keep two copies of `fs-backup-key.txt`: a password manager and offline. Lose both and every backup is unreadable. |

## Later (Agent Ops), documented only

These parts generalize:
- the pipeline: snapshot, dump, in-container restore check, encrypt, upload, ping,
- the one-time-key restore handoff,
- per-source `latest-*.json` files.

Each source would need its own read-only role, prefix and lock rules. Nothing beyond this one database is built.
