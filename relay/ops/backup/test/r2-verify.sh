#!/usr/bin/env bash
# Real-R2 verification of the signed-PUT upload path (lib.sh at the commit under review), run once in the
# nightly backup service with the job's own credentials. Writes only drill/R2VERIFY-* objects (unlocked,
# expire in 1 day). On the locked prefix it only attempts a create-only PUT onto the existing synthetic
# LOCKTEST object, which must be refused. Production backups are only read (sha256 check).
source /opt/backup/lib.sh
set +e +E; trap - ERR
OUT="$(mktemp)"; pass=0; fail=0; CREATED=()
{
ok() { echo "R2VERIFY ok   $1"; pass=$((pass+1)); }; bad() { echo "R2VERIFY FAIL $1"; fail=$((fail+1)); }
sha() { sha256sum "$1" | cut -c1-64; }
absent() { local r=0; r2_exists "$1" || r=$?; [ "$r" = 1 ]; }   # 1 = listed and not present (2 = listing failed)
W="$(mktemp -d)"; TS="$(date -u +%Y%m%dT%H%M%SZ)-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"   # 128-bit run id: no two runs share a key
echo "R2VERIFY start $TS commit=${RAILWAY_GIT_COMMIT_SHA:-?} curl $(curl --version | head -1 | awk '{print $2}')"
head -c 8192 /dev/urandom > "$W/a"; head -c 8192 /dev/urandom > "$W/b"; A="$(sha "$W/a")"

# 1. create-only to a new key
K="drill/R2VERIFY-$TS.bin"
rc=0; r2_put_new "$W/a" "$K" || rc=$?
[ "$rc" = 0 ] && [ "$R2_LAST_STATUS" = 200 ] && { CREATED+=("$K"); ok "create-only PUT of a new key: rc=0 HTTP 200"; } || bad "create-only PUT of a new key: rc=$rc HTTP $R2_LAST_STATUS"
r2_get "$K" "$W/r1" 2>/dev/null && [ "$(sha "$W/r1")" = "$A" ] && ok "read back (rclone) matches the sha256 sent" || bad "read back after create"

# 2. create-only to the same key again: refused, content unchanged
rc=0; r2_put_new "$W/b" "$K" || rc=$?
[ "$rc" = 1 ] && [ "$R2_LAST_STATUS" = 412 ] && ok "create-only PUT of an existing key refused: rc=1 HTTP 412" || bad "create-only PUT of an existing key: rc=$rc HTTP $R2_LAST_STATUS (expected rc=1, 412)"
r2_get "$K" "$W/r2" 2>/dev/null && [ "$(sha "$W/r2")" = "$A" ] && ok "existing key still holds the original content" || bad "existing key content changed"

# 3. locked prefix: create-only onto the existing synthetic object is refused
L="nightly/LOCKTEST-not-a-backup-20261209T041401Z.bin"
ex=0; r2_exists "$L" || ex=$?
L0=""; [ "$ex" = 0 ] && r2_get "$L" "$W/l0" 2>/dev/null && L0="$(sha "$W/l0")"
if [ "$ex" = 0 ] && [ -n "$L0" ]; then
  rc=0; r2_put_new "$W/b" "$L" || rc=$?
  r2_get "$L" "$W/l1" 2>/dev/null
  [ "$rc" = 1 ] && [ -n "$L0" ] && [ "$(sha "$W/l1" 2>/dev/null)" = "$L0" ] \
    && ok "create-only PUT onto the existing synthetic object in locked nightly/ refused: rc=1 HTTP $R2_LAST_STATUS, content unchanged" \
    || bad "locked prefix: rc=$rc HTTP $R2_LAST_STATUS"
else
  bad "the synthetic object $L could not be listed and read (listing result $ex), so the locked-prefix PUT was not attempted"
fi

# 4. status file: plain signed PUT, overwritable
S="drill/R2VERIFY-status-$TS.json"
echo '{"n":1}' > "$W/s1"; echo '{"n":2}' > "$W/s2"
if absent "$S"; then
  # Claim the key with a create-only PUT first: only then is it this run's to overwrite and delete.
  rc=0; r2_put_new "$W/s1" "$S" || rc=$?
  if [ "$rc" = 0 ]; then
    CREATED+=("$S"); s1=$R2_LAST_STATUS
    r2_put_status "$W/s2" "$S" && s2=$R2_LAST_STATUS && r2_get "$S" "$W/s3" 2>/dev/null && [ "$(cat "$W/s3")" = '{"n":2}' ] \
      && ok "status PUT writes and overwrites (HTTP $s1, $s2)" || bad "status PUT overwrite (HTTP $s1, ${s2:-?}, last $R2_LAST_STATUS)"
  else bad "status key $S could not be claimed (rc=$rc HTTP $R2_LAST_STATUS); not overwritten, not deleted"; fi
else bad "status key $S was not confirmed absent beforehand; not written, not deleted"; fi

# 5. no response: a request cut off by a tiny timeout is reported as uncertain, not as success or refusal
TK="drill/R2VERIFY-timeout-$TS.bin"
if absent "$TK"; then
  ( R2_LAST_STATUS=""; r2_signed_put "$W/a" "$TK" 0.001 create-only; echo "$R2_LAST_STATUS" > "$W/t" )
  # A cut-off request may or may not have stored the object. It is ours to remove only if it holds this
  # run's random payload byte for byte (sha256), whatever status the request reported.
  r2_get "$TK" "$W/t2" 2>/dev/null && [ "$(sha "$W/t2")" = "$A" ] && CREATED+=("$TK")
else echo "skip" > "$W/t"; bad "timeout key $TK was not confirmed absent beforehand; not attempted"; fi
t="$(cat "$W/t")"; [ "$t" = skip ] || case "$t" in 200|412|409) bad "cut-off request reported $t" ;; *) ok "cut-off request reports HTTP $t, which r2_put_new maps to uncertain (rc=2); nothing deleted" ;; esac

# 6. bad key refused before any request
rc=0; r2_put_new "$W/a" "drill/has space" || rc=$?
[ "$rc" = 2 ] && [ "$R2_LAST_STATUS" = bad-key ] && ok "key outside [A-Za-z0-9._/-] refused before any request" || bad "bad key: rc=$rc $R2_LAST_STATUS"

# 7. production backups untouched (read-only)
r2_get "nightly/2026-12-09T04-03-04Z_ca0ebed8.tar.age" "$W/p1" 2>/dev/null && [ "$(sha "$W/p1")" = 3d439b5d20889c25bbec7915dab7f75f3eaaa55b624777a10c361e419b810e34 ] \
  && ok "first production backup unchanged" || bad "first production backup missing or changed"

# clean up the unlocked objects (they expire within a day anyway)
for k in "${CREATED[@]}"; do r2_del "$k"; done   # only keys this run created
rm -rf "$W"
} > "$OUT" 2>&1
# 8. leak check over everything this run produced, BEFORE any of it is printed
host="$(sed -E 's#^https?://##; s#/.*##' <<<"$R2_ENDPOINT")"
leaks=0
for needle in "$R2_ACCESS_KEY_ID" "$R2_SECRET_ACCESS_KEY" "$host" "Signature=" "Credential=" "Authorization"; do
  [ -n "$needle" ] || continue
  r=0; grep -qF -- "$needle" "$OUT" || r=$?
  [ "$r" = 1 ] || leaks=$((leaks+1))   # 0 = found, 2 = the scan itself failed: both withhold the output
done
if [ "$leaks" = 0 ]; then cat "$OUT"; echo "R2VERIFY ok   leak check: no key id, secret, account host, signature or authorization in the output"
else echo "R2VERIFY FAIL leak check: $leaks forbidden string(s) in the output; the output is withheld"; fail=1; fi
grep -q 'R2VERIFY FAIL' "$OUT" && fail=1
grep -qE 'NotImplemented|HTTP 501' "$OUT" && { echo "R2VERIFY FAIL a 501 / NotImplemented appeared"; fail=1; }
rm -f "$OUT"
if [ "$fail" = 0 ]; then echo "R2VERIFY RESULT: PASS"; exit 0; else echo "R2VERIFY RESULT: FAIL"; exit 1; fi
