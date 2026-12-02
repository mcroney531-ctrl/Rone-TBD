# Backup and restore jobs for the relay's production database.

# age >= 1.3 is required: Rone's key is post-quantum (age1pq1..., ML-KEM-768 + X25519), which Debian's
# age package cannot encrypt to. Built from source at a pinned version; Go verifies every module
# against the public checksum database (sum.golang.org), so a tampered download fails the build.
FROM golang:1.24.7-bookworm AS age
ENV CGO_ENABLED=0 GOBIN=/out
RUN go install filippo.io/age/cmd/age@v1.3.1 filippo.io/age/cmd/age-keygen@v1.3.1 \
 && /out/age --version | grep -qx 'v1.3.1'

# Pinned to the server's major version: pg_dump must be at least as new as the server.
FROM postgres:18
RUN apt-get update \
 && apt-get install -y --no-install-recommends rclone jq curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=age /out/age /out/age-keygen /usr/local/bin/
COPY lib.sh backup.sh restore.sh verify-role.sh setup-role.sh /opt/backup/
# initdb (used for the in-container verification restore) refuses to run as root.
USER postgres
WORKDIR /tmp
CMD ["bash", "/opt/backup/backup.sh"]
