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
- [x] Modelos `templates`, `imports`, `transactions` (centavos, `day` entero, `refText`/`refNums`, `rowHash` y `contentHash`)
- [x] `POST /imports`: multer con nombre UUID y límites, magic bytes, pre-scan de zip → job `normalize`
- [x] Worker `normalize`: streams, topes duros, normalizador GT, lotes de 1000 con idempotencia, borrado del crudo en `finally`
- [x] Plantillas (CRUD + semillas) y mapeo manual; job `maintenance` que barre huérfanos
- [x] `GET /jobs/:id`; tests de parsers, tests de abuso y prueba de 50k filas midiendo RSS

## F2 — Generador demo (03 §8)
- [x] `npm run demo:generate` con semilla fija: banco + ventas + `ground-truth.json`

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
- 2026-12-15 (F1): dependencias nuevas: `multer` 2.5 (≥2.0.2), `csv-parse` 7, `yauzl` 3, `saxes` 6; dev: `yazl` (fixtures xlsx en tests) y tipos. `npm audit`: 0 vulnerabilidades. Ninguna necesita install scripts.
- 2026-12-15 (F1): **no se usa exceljs para leer**. exceljs 4.4.0 arrastra unzipper 0.10/archiver 5/tmp/uuid 8 y lee los zip por cabeceras locales (ambigüedad local vs directorio central). Lector propio `src/workers/normalize/parsers/xlsx.ts` (yauzl + saxes): el directorio central es la única fuente de verdad, contador de bytes descomprimidos (150 MB) y de racha sin `<` (celdas gigantes), rechazo de DOCTYPE (XXE), fechas como serial de Excel (nunca `Date` local) con soporte 1904. F5 decidirá si usa exceljs solo para escribir.
- 2026-12-15 (F1): **jobId con `-` y no `:`** (`normalize-<importId>`, `match-<rec>-<run>`, `export-<id>`): BullMQ 6 lanza "Custom Id cannot contain :". Difiere de 01 §2.2; `GET /jobs/:id` valida ese formato.
- 2026-12-15 (F1): campos de referencia según 03 §1.3 (`refText`, `refNums`, `refSig`, `channel`, `processor`) en lugar de `refNorm`/`refTokens` de 02. Hashes según 02 (BinData 16): `contentHash = H(source, currency, day, amountCents, refRaw y descripción con normalización ligera)` y `rowHash = H(contentHash ‖ ocurrencia)`. Se usó la referencia "ligera" (no `refText`) para no marcar como duplicadas filas que solo difieren en números cortos (agencia). Duplicados se marcan (`dup.inFile` / `dup.ofTxId`), nunca se descartan.
- 2026-12-15 (F1): límites conservadores: `MAX_UPLOAD_MB=20` (04; 01 decía 25), 1 archivo, 10 campos, `IMPORT_MAX_ROWS=200000`, 50 columnas, celda 1 KB, registro 64 KB; zip ≤50 entradas, ≤150 MB, ratio ≤100 en entradas >1 MB; sin macros (`vbaProject.bin`, `macroEnabled`), sin cifrado, sin partes duplicadas. Rate limit de subidas por usuario (no por IP): `UPLOAD_RATE_LIMIT_MAX`/hora (10), también para la vista previa.
- 2026-12-15 (F1): el import exige período: `periodId` o `periodKey` ("YYYY-MM"); con `periodKey` se crea el período `open` si no existe (modelo `periods` mínimo; F4 añade cierre/arrastre). Período no `open` → 409 `PERIOD_CLOSED`.
- 2026-12-15 (F1): `headerRow` = filas **no vacías** antes del encabezado (las vacías se saltan en CSV y xlsx). Errores de datos = import `failed` (no se reintenta): plantilla que no encaja, sin filas válidas, o >50 % de filas rechazadas con ≥20 filas (`TOO_MANY_REJECTED`). Filas con monto 0 se rechazan (`AMOUNT_ZERO`). `errorsSample` ≤50 y sin contenido de celdas (PII).
- 2026-12-15 (F1): crudo: se borra en `finally` si el job terminó bien o es el último intento/error de datos (01 §2.4); si no, lo necesita el reintento. Al fallar definitivamente se borran las filas parciales y el import queda con TTL de 7 días. `maintenance` (cada hora): imports queued/processing >15 min sin job vivo (o >`IMPORT_STALE_HOURS`) → `failed`; limpia filas de fallidos (`cleanedAt`); borra crudos con nombre UUID sin import activo y más viejos que `UPLOAD_ORPHAN_HOURS` (2 h).
- 2026-12-15 (F1): plantillas: leer cualquier rol; crear/editar/borrar solo `owner` (decisión conservadora). PATCH con `version` (409 si cambió). Las de sistema (businessId null) son de solo lectura (409). Borrar solo bloquea si hay un import en curso (los imports guardan `templateSnapshot`). Semillas **genéricas y provisionales** (banco CSV débito/crédito y con signo, banco XLSX, ventas CSV/XLSX), sembradas al arrancar el API y con `npm run db:seed`; los formatos reales de bancos GT siguen pendientes con el cliente. Mapeo manual = `POST /imports/preview` (encabezados, 20 filas, plantilla detectada por huella, `mappingIssues`, `suggestedDateFormat`) → `POST /templates` con `headers` → `POST /imports`.
- 2026-12-15 (F1): `GET /jobs/:id` comprueba la pertenencia en Mongo (import del negocio, si no 404); si Redis ya no tiene el job, el estado sale del import. `failedReason` es siempre el motivo genérico guardado en Mongo. `match-`/`export-` → 404 hasta F3/F5. Rutas nuevas: `GET/POST/PATCH/DELETE /templates`, `POST /imports`, `POST /imports/preview`, `GET /imports/:id`, `GET /jobs/:id`.
- 2026-12-15 (F1): `sanitizeFilter` está activo: los operadores que construye el servidor van con `mongoose.trusted(...)`; los BinData leídos con `lean()` llegan como `Binary` → `toBuffer()` (`lib/db/mongo.ts`). El helper anti formula injection (`lib/files/formula.ts`) queda listo para F5.
- 2026-12-15 (F1): prueba de 50k filas: `npm run test:slow` (RUN_SLOW=1, `test/slow/ingest-50k.test.ts`, necesita Redis de compose). Medido en local: CSV 50k en 1,8 s (+59 MB RSS), XLSX 50k en 2,0 s (+23 MB). Asserts: <30 s y delta RSS <150 MB.
- Pendiente (F1→F2+): `GET /imports` (listado con cursor) y `DELETE /imports/:id` (01 §3.4); `npm run db:indexes` con `autoIndex:false` (02 §2.3) y `explain()` de las consultas nuevas; `Idempotency-Key`; `/metrics`; `settings.referenceNoise` configurable (hoy constante en `lib/normalize/reference.ts`); preview acepta `templateId` pero no un mapeo ad hoc sin guardar; contenido de `[Content_Types].xml` > 64 KB no se inspecciona completo (las macros también se detectan por nombre de parte).
- 2026-12-15 (F2): `npm run demo:generate -- --seed 42 --sales 50000 --difficulty default|easy|hard --period 2026-11 --out <dir>` (por defecto `demo-data/seed-<s>-<dif>/`, en `.gitignore`). Código en `scripts/demo/` (fuera del build: usa `yazl`, dev dep): `prng.ts` (mulberry32), `config.ts` (mezclas, ruido, lags, % de errores por dificultad y `DEMO_COMMISSIONS`), `names.ts`, `model.ts` (puro: ventas → banco derivado → errores → numeración), `render.ts`, `generate.ts` (CLI + `buildDemoFiles`/`writeDemo` para tests y F3). Sin dependencias nuevas.
- 2026-12-15 (F2): determinismo: sin `Math.random`/`Date.now`; xlsx con yazl, `mtime` local fijo + `forceDosTimestamp` (sin campo de tiempo Unix) y `docProps` con fecha fija; orden de entradas fijo. Verificado: mismo seed → mismos sha256 también con `TZ=Asia/Tokyo`. Seed 42, 50k ventas: 552 ms; 50 083 filas de ventas, 22 498 de banco; banco.csv 1,3 MB, ventas.xlsx 1,7 MB, ground-truth 4,8 MB. Importar ambos (50k) por el normalizador: ~9 s el test completo (`DEMO_IMPORT_SALES=50000 npx vitest run test/demo/import.test.ts`).
- 2026-12-15 (F2): **rowKey no se guarda**: se deriva de `transactions.source` + `rowNo` (`src/lib/normalize/rowKey.ts`, `bank:r12`; fila física 1-based, encabezado = 1), que F1 ya guarda; F3 cruza por `(importId, rowKey)`. Difiere del ejemplo `bank:imp42:000123` de 03 §1; se sigue el formato de 03 §8.1.
- 2026-12-15 (F2): formatos: banco con la plantilla de sistema "Banco genérico CSV — débito/crédito" (`dd/mm/aaaa`, `Q1,234.50`, Referencia = nº de documento del banco único por fila, la narrativa con boleta/nombre va en Descripción); ventas con "Ventas genérico XLSX" (Fecha serial nativo con estilo de fecha, Referencia `FAC-<n>`, Descripción con canal/procesador/autorización o boleta, Monto numérico, Moneda). No hicieron falta plantillas nuevas. El nº de documento evita duplicados accidentales (contentHash) entre transferencias sin referencia del mismo día y monto.
- 2026-12-15 (F2): comisiones: tipos de `settings.commissions` (03 §6.1) y `expectedNet` exacto (ppm + BigInt, half-up por paso, retenciones por `base`) en `src/lib/fees/commissions.ts` para F3/F4. Tarifas demo **inventadas** (VisaNet 2.5/3.5/5 %, BAC 2.2/3.2/4.8 %, Neonet 2/3/4.5 % + Q1), IVA 12 % sobre la comisión, retenciones apagadas. Código de procesador `BAC` (no `BAC_CREDOMATIC`) porque así lo devuelve `normalizeRef`.
- 2026-12-15 (F2): desviaciones de 03 §8.1: el modo de liquidación es **por procesador** (settings): VisaNet y Neonet en lote diario, BAC por transacción → ~75/25 en vez de 70/30. Un lote = todas las ventas de ese procesador y día (≈300 ventas por lote con 50k). Errores sobre transferencias (y BAC para `monto_alterado`); `venta_sin_cobro` en cualquier canal salvo los últimos `lagMax=5` días. Duplicados: copia exacta justo debajo del original (50 % banco 1:1 de transferencia, 50 % ventas), en `errors` con `of`. N:1 = 2 % de las ventas, solo transferencias ≥ Q30. Cargos bancarios ignorables: máx(5, 0.2 % de las ventas), débitos.
- 2026-12-15 (F2): ground truth: `groups` (`1:1|1:N|N:1|batch`, `channel`, `processor`, `feeCents` en tarjeta, `interchangeable` en 1:1 con mismo canal/día/monto), `errors` (`deltaCents`, `lagDays`, `of`), `ignorable`, `stats` y copia de `commissions`. Cada fila aparece exactamente una vez entre grupos, errores e ignorables (lo vigila el test). Los errores no forman parte de `G`.
- Pendiente (F2→F3): `npm run accuracy` (lee `ground-truth.json`, importa con las plantillas de sistema y aplica las métricas de 03 §8.2; 5 semillas × 3 dificultades). Las ventas no traen columna de tipo de tarjeta: va en la descripción ("Crédito 3 cuotas"); F3 decide si la parsea o infiere (03 §6.3). Las filas de banco fuera del mes (lag) entran con `outOfPeriod`.
