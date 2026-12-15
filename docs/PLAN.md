# PLAN — CuadreFlow_Backend

Objetivo: API Node + Express + TS que normaliza por streams los archivos de banco y ventas, concilia con BullMQ + Redis y fuzzy matching, y expone revisión, alertas, períodos y exportación.
Diseño: `docs/superpowers/specs/2026-12-15-cuadreflow-design.md`. **Decisiones vigentes: `docs/analisis/00-decisiones.md`** (prevalecen sobre la spec). Frontend en pausa: `../CuadreFlow_Frontend`.

## F0 — Fundaciones (ver 01 §1–4 y 04, requisitos 1–5, 8, 9 y 11)
- [x] `git init`, `.gitignore`, `package.json` (ESM, Node 20+), TS estricto, tsx, eslint
- [x] `docker-compose.yml`: mongo:7 con `--replSet rs0` y auth, redis:7 con `requirepass`, puertos solo en `127.0.0.1`
- [x] `src/config/env.ts` con zod (falla si faltan secretos u origen CORS) y `.env.example`
- [x] Estructura de módulos (01 §1), `server.ts` + `worker.ts` (`WORKER_QUEUES`), conexión mongoose (`sanitizeFilter`, `strictQuery`) + ioredis + colas base
- [x] Middlewares: helmet, CORS con lista blanca, límite de body, query parser `simple`, requestId, pino con `redact`, rate limit en Redis, handler de errores `{code,message,details,requestId}`
- [x] Auth: colección `users` (roles owner/reviewer, argon2), login/logout/me, sesión con cookie, deny-by-default; colección `activity`
- [x] `/health` (liveness) y `/ready` (Mongo + Redis)
- [x] Vitest + supertest + mongodb-memory-server (ReplSet); tests de health, ready, login y ruta protegida
- [x] `CLAUDE.md` del repo; lockfile y `npm audit` sin altos ni críticos

## F1 — Ingesta y normalización (02 §1–3, 03 §1, 04 requisitos 6, 7 y 10)
- [ ] Modelos `templates`, `imports`, `transactions` (centavos, `day` entero, `refText`/`refNums`, `rowHash` y `contentHash`)
- [ ] `POST /imports`: multer con nombre UUID y límites, magic bytes, pre-scan de zip → job `normalize`
- [ ] Worker `normalize`: streams, topes duros, normalizador GT, lotes de 1000 con idempotencia, borrado del crudo en `finally`
- [ ] Plantillas (CRUD + semillas) y mapeo manual; job `maintenance` que barre huérfanos
- [ ] `GET /jobs/:id`; tests de parsers, tests de abuso y prueba de 50k filas midiendo RSS

## F2 — Generador demo (03 §8)
- [ ] `npm run demo:generate` con semilla fija: banco + ventas + `ground-truth.json`

## F3 — Motor de matching (03; implementa experto-opus)
- [ ] `src/engine/` puro: P0–P5, score y breakdown, greedy con elección mutua, alias
- [ ] Worker `match` con `runId`, `bulkWrite` por pasada, alertas tipificadas
- [ ] `npm run bench` (menos de 30 s) y `npm run accuracy` (≥85 % automático, ≥99 % de precisión, 100 % de errores sembrados)

## F4 — Revisión, alias, períodos y settings
- [ ] `PATCH /matches/:id` con `version`, aprendizaje de alias, registro en `activity`
- [ ] Períodos: cierre `open → closing → closed`, reabrir con motivo, arrastre de pendientes
- [ ] `settings`: tolerancias, comisiones por procesador, retención configurable (12 meses por defecto) y purga en `maintenance`

## F5 — Exportación
- [ ] `POST /exports` (job) → `GET /exports/:id/download`; xlsx en streaming con escape de fórmulas y PDF de resumen

## Notas / decisiones
- 2026-12-15: BullMQ + Redis sobre worker_thread (pensando en el futuro multi-cliente).
- 2026-12-15: análisis previo con 4 agentes (Opus, esfuerzo medio) en `docs/analisis/`.
- Commits sin atribución a Claude.
- 2026-12-15 (F0): repo git propio en `CuadreFlow_Backend` (rama `main`, sin commits: pendiente de revisión del usuario). Stack instalado: Express 5, mongoose 9, BullMQ 6, ioredis 6, zod 4, pino 10, Vitest 5, TS 6, eslint 10.
- 2026-12-15 (F0): Mongo con auth + replSet necesita keyFile: `docker/mongo/entrypoint.sh` lo genera dentro del volumen; el healthcheck hace `rs.initiate` la primera vez; `init-app-user.sh` crea el usuario `readWrite` de la app (la app no usa root).
- 2026-12-15 (F0): sesiones propias en Redis (token opaco, se guarda su SHA-256, TTL `SESSION_TTL_HOURS`), no express-session. Cookie `__Host-cf_sid`. Login con hash ficticio cuando el email no existe (mismo tiempo y mismo 401). Usuario desactivado pierde acceso al instante (requireAuth relee el usuario).
- 2026-12-15 (F0): no hay registro público; los usuarios se crean con `npm run user:create` (contraseña por stdin o `CF_NEW_PASSWORD`).
- 2026-12-15 (F0): `TRUST_PROXY` es obligatorio en `.env` (sin valor por defecto). Además de CORS, `verifyOrigin` rechaza (403) métodos que mutan con `Origin` fuera de la lista blanca. En producción `CORS_ORIGINS` debe ser https.
- 2026-12-15 (F0): error de body grande usa `PAYLOAD_TOO_LARGE` (413) y se añadió `FORBIDDEN` (403); `FILE_TOO_LARGE` queda para F1 (multer).
- 2026-12-15 (F0): `users.email` es único global (excepción a "businessId primero en índices"), porque el login no conoce el negocio.
- 2026-12-15 (F0): procesadores de cola son esqueletos (`src/workers/processors.ts`); `maintenance` se registra cada hora con `upsertJobScheduler`. Workers con mini servidor `/health` y `/ready` en `127.0.0.1:WORKER_HEALTH_PORT`.
- 2026-12-15 (F0): install scripts denegados (`allowScripts` en package.json: argon2, esbuild, mongodb-memory-server, msgpackr-extract funcionan con prebuilds/JS). Tests usan Redis real de compose (base 15).
- Pendiente (F0→F1): `/metrics` con prom-client (01 §4.4), `Idempotency-Key`, paginación por cursor, `eslint-plugin-boundaries` para las reglas de dependencia, CI con `npm ci --ignore-scripts` + `npm audit`. multer ≥2.0.2 al añadirlo en F1.
