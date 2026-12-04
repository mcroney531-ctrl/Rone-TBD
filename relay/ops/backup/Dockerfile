# Backup and restore jobs for the relay's production database.
# Base images are pinned by digest (the images built and tested on 2026-12-02). Debian packages come from
# the pinned base's release and are not version-pinned; record the deployed image digest with each go-live.

# age >= 1.3 is required: Rone's key is post-quantum (age1pq1..., ML-KEM-768 + X25519), which Debian's
# age package cannot encrypt to. Built from source at a pinned version; Go verifies every module
# against the public checksum database (sum.golang.org), so a tampered download fails the build.
FROM golang:1.24.7-bookworm@sha256:b8bae5bd9ba9b1f89b635c91c24cc75cea335a16fb5076310f38566fc674b1ec AS age
ENV CGO_ENABLED=0 GOBIN=/out
RUN go install filippo.io/age/cmd/age@v1.3.1 filippo.io/age/cmd/age-keygen@v1.3.1 \
 && /out/age --version | grep -qx 'v1.3.1'

# Pinned to the server's major version: pg_dump must be at least as new as the server.
FROM postgres:18@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328
# openssh-client provides ssh-keygen, which signs and verifies backup manifests.
RUN apt-get update \
 && apt-get install -y --no-install-recommends rclone jq curl ca-certificates openssh-client \
 && rm -rf /var/lib/apt/lists/*
COPY --from=age /out/age /out/age-keygen /usr/local/bin/
COPY lib.sh backup.sh restore.sh verify-role.sh setup-role.sh audit.sql tables.inventory allowed_signers /opt/backup/
# The regression suite ships with the image so it can be run against a throwaway server in this exact image.
# It never runs on its own and refuses to start without ADMIN_URL.
COPY test/regress.sh test/e2e-drill.sh /opt/backup/test/
# initdb (used for the in-container verification restore) refuses to run as root.
USER postgres
WORKDIR /tmp
CMD ["bash", "/opt/backup/backup.sh"]
