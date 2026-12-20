#!/usr/bin/env bash
# Restaura un backup SOBRE la base actual (borra las colecciones existentes que aparezcan en el archivo).
# Uso: deploy/restore.sh <archivo.archive.gz>   (pide escribir RESTAURAR; CONFIRM=RESTAURAR para no interactivo)
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
COMPOSE=(docker compose -p "${COMPOSE_PROJECT:-cuadreflow-prod}" -f "$DIR/docker-compose.prod.yml" --env-file "${ENV_FILE:-$DIR/.env}")
FILE="${1:?uso: restore.sh <archivo.archive.gz>}"
[ -s "$FILE" ] || { echo "restore: no existe o está vacío: $FILE" >&2; exit 1; }
gzip -t "$FILE" || { echo "restore: archivo corrupto" >&2; exit 1; }

if [ "${CONFIRM:-}" != "RESTAURAR" ]; then
  echo "Esto REEMPLAZARÁ los datos actuales con: $FILE"
  read -r -p 'Escribe RESTAURAR para continuar: ' ANS
  [ "$ANS" = "RESTAURAR" ] || { echo "restore: cancelado"; exit 1; }
fi

"${COMPOSE[@]}" exec -T mongo bash -c '
  set -euo pipefail
  umask 077
  CFG=$(mktemp); trap "rm -f $CFG" EXIT
  printf "password: \"%s\"\n" "$MONGO_APP_PASSWORD" > "$CFG"
  mongorestore --config "$CFG" --host localhost --username "$MONGO_APP_USER" \
    --authenticationDatabase "$MONGO_APP_DB" --archive --gzip --drop --quiet \
    --nsInclude "$MONGO_APP_DB.*"
' < "$FILE"
echo "restore: listo. Reinicia api y worker si estaban en marcha: docker compose ... restart api worker"
