#!/usr/bin/env bash
# Genera el keyFile del replica set (requerido con auth) y delega en el entrypoint oficial.
set -euo pipefail
KEYFILE=/data/configdb/rs.key
if [ ! -f "$KEYFILE" ]; then
  openssl rand -base64 756 > "$KEYFILE"
fi
chmod 400 "$KEYFILE"
chown mongodb:mongodb "$KEYFILE"
exec docker-entrypoint.sh mongod --replSet rs0 --bind_ip_all --keyFile "$KEYFILE"
