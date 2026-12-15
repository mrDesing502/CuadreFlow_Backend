#!/usr/bin/env bash
# Solo corre la primera vez (volumen vacío). Crea el usuario de la app con mínimo privilegio.
set -euo pipefail
mongosh --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" \
  --authenticationDatabase admin <<JS
db.getSiblingDB(process.env.MONGO_APP_DB).createUser({
  user: process.env.MONGO_APP_USER,
  pwd: process.env.MONGO_APP_PASSWORD,
  roles: [{ role: 'readWrite', db: process.env.MONGO_APP_DB }],
});
JS
