# Backup and restore jobs for the relay's production database.
# Pinned to the server's major version: pg_dump must be at least as new as the server.
FROM postgres:18
RUN apt-get update \
 && apt-get install -y --no-install-recommends age rclone jq curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY lib.sh backup.sh restore.sh verify-role.sh setup-role.sh /opt/backup/
# initdb (used for the in-container verification restore) refuses to run as root.
USER postgres
WORKDIR /tmp
CMD ["bash", "/opt/backup/backup.sh"]
