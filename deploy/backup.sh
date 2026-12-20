#!/usr/bin/env bash
# Copia comprimida de MongoDB (mongodump con auth). Rota por días. Sale distinto de 0 si algo falla.
# La contraseña la lee mongodump de un archivo temporal dentro del contenedor: no sale en `ps`.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
COMPOSE=(docker compose -p "${COMPOSE_PROJECT:-cuadreflow-prod}" -f "$DIR/docker-compose.prod.yml" --env-file "${ENV_FILE:-$DIR/.env}")
BACKUP_DIR="${BACKUP_DIR:-/var/backups/cuadreflow}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"

umask 077
mkdir -p "$BACKUP_DIR"
OUT="$BACKUP_DIR/mongo-$(date -u +%Y%m%dT%H%M%SZ).archive.gz"

"${COMPOSE[@]}" exec -T mongo bash -c '
  set -euo pipefail
  umask 077
  CFG=$(mktemp); trap "rm -f $CFG" EXIT
  printf "password: \"%s\"\n" "$MONGO_APP_PASSWORD" > "$CFG"
  mongodump --config "$CFG" --host localhost --username "$MONGO_APP_USER" \
    --authenticationDatabase "$MONGO_APP_DB" --db "$MONGO_APP_DB" --archive --gzip --quiet
' > "$OUT.tmp" || { rm -f "$OUT.tmp"; echo "backup: mongodump falló" >&2; exit 1; }

[ -s "$OUT.tmp" ] || { rm -f "$OUT.tmp"; echo "backup: archivo vacío" >&2; exit 1; }
gzip -t "$OUT.tmp" 2>/dev/null || { rm -f "$OUT.tmp"; echo "backup: archivo corrupto" >&2; exit 1; }
mv "$OUT.tmp" "$OUT"
find "$BACKUP_DIR" -name 'mongo-*.archive.gz' -type f -mtime +"$KEEP_DAYS" -delete
echo "backup: $OUT ($(wc -c < "$OUT") bytes)"
