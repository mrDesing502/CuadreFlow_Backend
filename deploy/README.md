# Despliegue en un VPS (Docker Compose)

Servicios (`cuadreflow-prod`): `web` (Caddy: SPA + proxy `/api` + HTTPS automático), `api`, `worker`, `mongo` (replica set `rs0` con auth y keyFile) y `redis`. Solo `web` publica puertos; mongo/redis/api/worker viven en redes internas sin salida.

## Requisitos del VPS
- Linux con Docker Engine y el plugin Compose; 4 GB de RAM (los límites de memoria suman ~3 GB).
- DNS: registro A/AAAA del dominio apuntando al VPS **antes** del primer arranque (Caddy pide el certificado a Let's Encrypt).
- Firewall: solo 22, 80 y 443 (tcp; 443/udp para HTTP/3). Docker se salta ufw para puertos publicados: aquí solo se publican 80/443.
- Los repos `CuadreFlow_Backend` y `CuadreFlow_Frontend` clonados como hermanos (o `WEB_CONTEXT` en `.env`).

## Primera puesta en marcha
```bash
cd CuadreFlow_Backend/deploy
cp .env.example .env && chmod 600 .env   # SITE_ADDRESS (sin https://) y secretos: openssl rand -hex 24
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml ps   # todo "healthy" (mongo tarda ~30 s la primera vez)
```
`deploy/.env` está ignorado por git y docker. Usa solo hex en las contraseñas (van dentro de URLs).

## Crear el usuario owner
La imagen trae los scripts compilados (no hay tsx). La contraseña se pide por stdin (mín. 12 caracteres):
```bash
docker compose -f docker-compose.prod.yml exec api node dist/scripts/create-user.js --email dueno@ejemplo.com --name "Dueño" --role owner
```
Sin terminal: `echo "$PASS" | docker compose ... exec -T api node dist/scripts/create-user.js ...` o `-e CF_NEW_PASSWORD=...`.
Cambiar la contraseña de un usuario existente; cierra todas sus sesiones abiertas:
```bash
docker compose -f docker-compose.prod.yml exec api node dist/scripts/set-password.js --email dueno@ejemplo.com
```
Otros scripts compilados: `dist/scripts/seed.js`.

## Actualizar
```bash
git pull                      # en ambos repos
docker compose -f docker-compose.prod.yml up -d --build
```
Antes de actualizar, haz `./backup.sh`. Los datos viven en volúmenes nombrados y sobreviven a `down` (nunca uses `down -v` en producción).

## Volver atrás
Etiqueta cada versión: `IMAGE_TAG=v1 docker compose ... up -d --build`. Para volver: `git checkout <commit anterior>` y `up -d --build`, o `IMAGE_TAG=<anterior> docker compose ... up -d --no-build` si esa imagen sigue en el host. Si la versión nueva cambió datos, restaura también el backup previo.

## Copias y restauración
```bash
./backup.sh                                   # mongodump comprimido en /var/backups/cuadreflow (BACKUP_DIR), rota a 14 días (BACKUP_KEEP_DAYS)
./restore.sh /var/backups/cuadreflow/mongo-<fecha>.archive.gz   # pide escribir RESTAURAR; reemplaza los datos actuales
docker compose -f docker-compose.prod.yml restart api worker
```
Cron diario (`crontab -e`, ejecutable por un usuario del grupo docker):
```
15 3 * * * /ruta/CuadreFlow_Backend/deploy/backup.sh >> /var/log/cuadreflow-backup.log 2>&1
```
`backup.sh` sale con código distinto de 0 si falla. Copia además `BACKUP_DIR` fuera del VPS. Las contraseñas no aparecen en `ps`. Redis (colas/sesiones) y los archivos temporales de subida/exportación no se respaldan.

## Logs
```bash
docker compose -f docker-compose.prod.yml logs -f --tail=100 api worker web
```
Rotación automática: 5 archivos de 10 MB por servicio.
