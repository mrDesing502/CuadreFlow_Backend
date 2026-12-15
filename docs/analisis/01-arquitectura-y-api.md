# 01 — Arquitectura y contrato de API (CuadreFlow_Backend)

> Estado: propuesta para revisar **antes** de F0. Fuente: `docs/superpowers/specs/2026-12-15-cuadreflow-design.md` y `docs/PLAN.md`.
> Stack fijo: Node 20 + Express + TypeScript (ESM, estricto), MongoDB (mongoose), BullMQ + Redis, streams.
> Cada decisión lleva su **porqué**, para que este documento sirva de referencia en otros proyectos.

---

## 0. Principios que guían todo

| Principio | Porqué |
|---|---|
| **Monolito modular, varios procesos** (un repo, un `package.json`, varios *entrypoints*) | Un solo código y un solo despliegue; los procesos se separan por perfil de recursos (API ligera vs workers pesados), no por equipos. Pasar a microservicios después es mover carpetas, no reescribir. |
| **El API nunca hace trabajo pesado** | Meta de RSS del API ≤ 200 MB y latencia estable. Parseo, matching y export van a workers. |
| **Mongo es la fuente de verdad del dominio; Redis/BullMQ solo de la ejecución** | Si Redis se pierde, el estado de imports/reconciliaciones sigue en Mongo y se puede re-encolar. Nunca se lee "¿terminó la conciliación?" solo desde Redis. |
| **Todo job es idempotente y re-ejecutable** | BullMQ garantiza *at-least-once*, no *exactly-once*: un worker que muere provoca re-ejecución. |
| **Dinero en centavos enteros, fechas en UTC** | Evita errores de coma flotante (`0.1 + 0.2`) y de zona horaria (GT = UTC−6 sin horario de verano). |
| **Validación en el borde con zod; tipos derivados de los esquemas** | Un solo lugar define forma y tipo (`z.infer`), y el contrato de API sale de ahí. |

---

## 1. Estructura de carpetas

```
src/
  app.ts                  # createApp(deps): Express sin listen (testeable con supertest)
  server.ts               # entrypoint API: conecta deps, listen, shutdown
  worker.ts               # entrypoint workers: WORKER_QUEUES=normalize,match,export
  config/
    env.ts                # zod: parsea process.env una vez, exporta `env` tipado
    logger.ts             # pino base + child loggers
  lib/
    http/                 # AppError, errorHandler, validate(schema), requestId, asyncHandler
    pagination/           # encode/decode de cursor opaco, helpers de query
    db/                   # connectMongo, disconnect, withTransaction
    queue/                # conexión ioredis, definición de colas, nombres y tipos de payload
    files/                # rutas temporales, borrado seguro, sweeper
    metrics/              # prom-client: registro, histogramas, /metrics
    money.ts, dates.ts    # parseo "Q1,234.50" → 123450, dd/mm/aaaa → Date UTC
    shutdown.ts           # registro ordenado de hooks de cierre
  modules/
    imports/              # cada módulo con las mismas capas:
      imports.routes.ts   #   rutas + middlewares (validate, upload)
      imports.controller.ts # req/res ↔ service; sin lógica de negocio
      imports.service.ts  #   reglas de negocio; no conoce Express
      imports.repo.ts     #   único que toca mongoose
      imports.model.ts    #   esquema mongoose + índices
      imports.schemas.ts  #   zod (body/query/params/respuesta)
      imports.types.ts
      __tests__/
    templates/  transactions/  reconciliations/  matches/  alerts/
    aliases/    periods/       settings/         exports/  jobs/
  workers/
    normalize/processor.ts  # orquesta: stream → parser → lotes → repo
    normalize/parsers/      # csv.ts, xlsx.ts, applyTemplate.ts (puros, testeables)
    match/processor.ts      # carga proyección → engine → persiste
    export/processor.ts     # xlsx (exceljs WorkbookWriter) / pdf (pdfkit)
    maintenance/processor.ts# sweeper de temporales y exports caducados
  engine/                   # motor de matching PURO (sin I/O, sin mongoose)
    buckets.ts  passes/{exact,tolerance,commission,fuzzy,subsetSum}.ts  score.ts  alerts.ts
scripts/                    # demo-generate.ts, bench.ts, accuracy.ts
test/                       # setup global, fixtures (CSV/XLSX), helpers
```

**Reglas de dependencia** (verificables con `eslint-plugin-boundaries` o `dependency-cruiser`):
- `routes → controller → service → repo → model`. Nunca al revés; el controller no llama al repo.
- Un módulo usa otro **solo vía su service** (`periods.service` llama `matches.service`, no `matches.repo`).
- `engine/` no importa nada de `modules/`, `lib/db` ni `lib/queue`: recibe arrays, devuelve arrays.
- Los workers son "controllers" de jobs: llaman a services igual que el API.

**Porqué**: separar HTTP (controller), negocio (service) y persistencia (repo) permite probar el negocio sin Express y sin Mongo (repo falso), y que los workers reutilicen los mismos services. El motor puro es la pieza más delicada (F3): aislarlo permite benchmark y test de precisión sin infraestructura. `jobs` es un módulo HTTP (consulta de estado); la infraestructura de colas vive en `lib/queue` porque la usan varios módulos.

---

## 2. Topología de procesos

```
             ┌──────────────┐  enqueue   ┌──────── Redis (BullMQ) ────────┐
 cliente ──► │  API (x1..n) │ ─────────► │ normalize │ match │ export │ maint│
             └──────┬───────┘            └────┬──────────┬───────┬───────┬───┘
                    │ lee/escribe             ▼          ▼       ▼       ▼
                    │                  worker-normalize worker-match worker-export(+maint)
                    └───────────────► MongoDB ◄────────────────────────────┘
                          UPLOAD_DIR / EXPORT_DIR (volumen compartido API ↔ workers)
```

- **Un solo binario**, varios procesos: `node dist/server.js` y `WORKER_QUEUES=match node dist/worker.js`. En dev, un solo `worker.js` con todas las colas; en prod, un contenedor por cola. **Porqué**: escalar y limitar memoria por perfil (`--max-old-space-size` distinto para match) sin duplicar código.
- **Volumen compartido** para archivos: en v1 un solo host (docker volume). Si se escala a varios hosts → S3/MinIO (ver riesgos).

### 2.1 Colas

| Cola | Payload (zod) | Concurrencia por proceso | Intentos / backoff | Timeout lógico | Por qué |
|---|---|---|---|---|---|
| `normalize` | `{ importId }` | 2 | 3, exponencial 5 s | 5 min | I/O-bound (disco + Mongo); 2 en paralelo no compiten por CPU. |
| `match` | `{ reconciliationId, runId }` | **1** | 2, exponencial 10 s | 2 min | CPU-bound y con memoria alta (buckets en RAM): uno por proceso, se escala con réplicas. |
| `export` | `{ exportId }` | 2 | 3, exponencial 5 s | 3 min | Streaming, memoria acotada. |
| `maintenance` | `{}` (repetible cada hora) | 1 | 1 | — | Limpieza; no importa si una corrida falla. |

- El payload lleva **solo IDs**; el dato vive en Mongo. **Porqué**: jobs pequeños en Redis y nada desactualizado si se reintenta.
- `removeOnComplete: { age: 86400, count: 1000 }`, `removeOnFail: { age: 7 * 86400 }`: Redis no crece sin límite.
- Errores de datos (plantilla no encaja, archivo corrupto) se lanzan como `UnrecoverableError` → **no se reintentan**; errores transitorios (Mongo caído, timeout) sí.
- Progreso: `job.updateProgress({ phase, processed, total })` cada lote (no por fila) para no saturar Redis.

### 2.2 Idempotencia (cómo un reintento no duplica nada)

| Job | Clave del job (`jobId`) | Mecanismo |
|---|---|---|
| normalize | `normalize:<importId>` | Índice único `{ importId, rowNumber }` en `transactions`; `insertMany(..., { ordered: false })` ignorando E11000. Un reintento **reanuda**: re-inserta y los ya escritos se saltan. Al terminar: `imports.status = done` con `updateOne({ _id, status: 'processing' })` (transición condicionada). |
| match | `match:<reconciliationId>:<runId>` | Cada corrida escribe `matches`/`alerts` con su `runId`. Al iniciar borra lo de **su propio** `runId` (restos de un intento previo). Al terminar, en una transacción, apunta `reconciliation.activeRunId = runId` y borra las corridas anteriores no confirmadas. Las lecturas filtran por `activeRunId`: nunca se ve un resultado a medias. |
| export | `export:<exportId>` | Escribe a `EXPORT_DIR/<exportId>.tmp` y hace `rename` atómico a `<exportId>.xlsx` al final. Reintento sobrescribe el `.tmp`. |

- `jobId` determinista → BullMQ **rechaza duplicados** si el cliente repite el POST (doble clic). Además los POST aceptan cabecera opcional `Idempotency-Key` (guardada 24 h en Redis) para devolver la misma respuesta.
- **Porqué** este patrón ("escribir en una versión nueva y conmutar un puntero"): es la forma más barata de lograr atomicidad sobre miles de documentos sin una transacción gigante.

### 2.3 Si un worker muere a mitad

1. BullMQ mantiene un *lock* por job (`lockDuration` 30 s, renovado automáticamente). Si el proceso muere, el lock caduca y el job queda **stalled**.
2. Otro worker (o el mismo al reiniciar) lo detecta (`stalledInterval` 30 s) y lo re-encola. `maxStalledCount: 1`: si vuelve a morir, pasa a `failed` (evita bucles con un archivo que tumba al proceso, p. ej. OOM).
3. La re-ejecución es segura por §2.2.
4. **Reconciliador de estado** (en `maintenance`): busca `imports`/`reconciliations` en `processing` cuyo job ya no existe en Redis o está `failed`, y los marca `failed` con motivo. **Porqué**: Mongo es la verdad y no debe quedar un estado "procesando" eterno si Redis perdió el job.
5. Jobs de matching muy largos: el motor cede el event loop entre pasadas (`await setImmediate`) para que el lock se pueda renovar; si no, un CPU-bound puro de > 30 s se marcaría como stalled sin haber muerto.

### 2.4 Archivos temporales

- `multer.diskStorage` a `UPLOAD_DIR/<uuid>` (nunca el nombre original → evita path traversal). Límite `MAX_UPLOAD_MB` (25 MB), extensión y MIME en lista blanca (`.csv`, `.xlsx`), y verificación de *magic bytes* (XLSX = ZIP `PK\x03\x04`).
- Si la validación del request falla después de multer → el error handler borra el archivo.
- El worker `normalize` borra el archivo en `finally` **solo** si terminó bien o si es el último intento (`job.attemptsMade + 1 >= attempts` o `UnrecoverableError`); si no, lo necesita el reintento.
- `maintenance` cada hora borra lo que tenga más de `TMP_TTL_HOURS` (24) en `UPLOAD_DIR` y exports con más de `EXPORT_TTL_HOURS` (1). **Porqué**: la red de seguridad cubre lo que se escape a los `finally` (procesos matados con `SIGKILL`).

### 2.5 Graceful shutdown

Orden en `SIGTERM`/`SIGINT` (registrado en `lib/shutdown.ts`, con timeout total `SHUTDOWN_TIMEOUT_MS` = 25 s, menor que el `stop_grace_period` de Docker de 30 s):

**API**: `ready = false` (el balanceador deja de enviar) → `server.close()` + cerrar keep-alive ociosas → esperar requests en curso → cerrar `Queue`s → `redis.quit()` → `mongoose.disconnect()` → `exit(0)`.
**Worker**: `worker.close()` (deja de tomar jobs y **espera** al actual) → si vence el timeout, sale igual: el job queda stalled y se re-ejecuta de forma idempotente → cerrar Redis y Mongo.

`uncaughtException`/`unhandledRejection`: log `fatal` y salida con código 1 (no seguir con estado corrupto); el orquestador reinicia.

---

## 3. Contrato REST (`/api/v1`)

### 3.1 Convenciones

- Prefijo `/api/v1`. **Porqué**: permite `/v2` en paralelo cuando el frontend o clientes externos dependan del contrato.
- JSON, `camelCase`, IDs como string (ObjectId hex). Montos **en centavos** (`amountCents: 123450`) y moneda (`currency: "GTQ"`); fechas ISO-8601 UTC (`"2026-12-01T00:00:00.000Z"`) y días contables como `"2026-12-01"`.
- Cada esquema zod (`*.schemas.ts`) valida `params`, `query` y `body`; un middleware `validate({ params, query, body })` sustituye `req.*` por el valor parseado. Desconocidos → `strict()` en body (rechaza campos extra), `coerce` en query.
- Operaciones largas responden **202 Accepted** con `{ jobId, resourceId }` y `Location: /api/v1/jobs/:jobId`.
- Auth: ver decisión abierta D1 (propuesta: `X-API-Key` en v1).

### 3.2 Formato de error único

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "El cuerpo de la petición no es válido",
    "details": [{ "path": "tolerances.days", "message": "Debe ser ≤ 10" }],
    "requestId": "01JF…"
  }
}
```

| HTTP | `code` | Cuándo |
|---|---|---|
| 400 | `VALIDATION_ERROR` | zod falla (details = issues aplanados) |
| 400 | `INVALID_CURSOR` | cursor alterado o de otra consulta |
| 401 | `UNAUTHORIZED` | falta/no vale la API key |
| 404 | `NOT_FOUND` | recurso inexistente (también ObjectId malformado) |
| 409 | `DUPLICATE_FILE` | mismo hash de archivo ya importado (`details.importId`) |
| 409 | `PERIOD_CLOSED` | escritura sobre un período cerrado |
| 409 | `INVALID_STATE` | transición no permitida (p. ej. conciliar con imports sin terminar) |
| 409 | `CONFLICT` | versión desactualizada (`If-Match`/`version` en PATCH) |
| 413 | `FILE_TOO_LARGE` | supera `MAX_UPLOAD_MB` |
| 415 | `UNSUPPORTED_FILE` | extensión/MIME/magic bytes no válidos |
| 422 | `TEMPLATE_MISMATCH` | la plantilla no encaja con las columnas (en vista previa) |
| 429 | `RATE_LIMITED` | límite de uploads/requests |
| 500 | `INTERNAL_ERROR` | no controlado; **nunca** se expone stack ni mensaje interno |
| 503 | `NOT_READY` | dependencias caídas o apagándose |

**Porqué**: el frontend maneja errores por `code` estable (no por texto), y `requestId` enlaza el reporte del usuario con el log.

### 3.3 Paginación por cursor

- Query: `?limit=50&cursor=<opaco>&sort=-date` (`limit` 1–500, por defecto 50; `sort` en lista blanca por recurso).
- Respuesta: `{ "data": [...], "page": { "limit": 50, "nextCursor": "eyJ2Ij…" | null } }`.
- Cursor = base64url de `{ s: <valor del campo de orden>, id: <_id>, f: <hash de filtros> }`. Consulta: `{ $or: [{ campo: { $lt: s } }, { campo: s, _id: { $lt: id } }] }` con índice compuesto `{ <filtros>, campo, _id }`.
- Sin `total` en las listas: los conteos salen de `GET /reconciliations/:id/summary` (precalculados al terminar el match).
- **Porqué**: `skip/offset` degrada linealmente con 50k filas y da duplicados si cambian los datos entre páginas; el cursor es O(log n) y estable. El hash de filtros evita reutilizar un cursor con otros filtros (→ `INVALID_CURSOR`).

### 3.4 Endpoints

Notación: **B** = body, **Q** = query. Todos los `:id` validados como ObjectId. Las listas usan §3.3.

#### Sistema
| Método | Ruta | Entrada | Respuesta | Errores |
|---|---|---|---|---|
| GET | `/health` (sin prefijo) | — | 200 `{ status: "ok", uptimeS }` | — |
| GET | `/ready` (sin prefijo) | — | 200 `{ mongo: "up", redis: "up" }` | 503 `NOT_READY` |
| GET | `/metrics` (sin prefijo, red interna) | — | texto Prometheus | — |

#### Templates (plantillas de columnas)
| Método | Ruta | Entrada | Respuesta | Errores |
|---|---|---|---|---|
| GET | `/templates` | Q `source?=bank\|sales`, `bank?` | 200 lista (sin paginar, son pocas) | — |
| GET | `/templates/:id` | — | 200 template | 404 |
| POST | `/templates` | B `{ name, source, bank?, fileType: csv\|xlsx, sheet?, headerRow, delimiter?, columns: { date, amount \| {debit, credit}, reference, description? }, dateFormat: "dd/MM/yyyy", decimalSeparator: "."\|",", amountSign: "signed"\|"debitCredit", skipRows? }` | 201 template | 400, 409 (nombre duplicado) |
| PATCH | `/templates/:id` | B parcial del anterior | 200 | 400, 404, 409 `CONFLICT` (si `builtIn`) |
| DELETE | `/templates/:id` | — | 204 | 404, 409 (semilla o en uso) |

#### Imports
| Método | Ruta | Entrada | Respuesta | Errores |
|---|---|---|---|---|
| POST | `/imports/preview` | multipart `file` + Q `templateId?` | 200 `{ headers, sampleRows (20), detectedTemplateId?, mappingIssues[] }` (lee solo las primeras filas por stream y borra el archivo) | 413, 415, 422 |
| POST | `/imports` | multipart `file`, campos `source`, `templateId`, `periodId` | 202 `{ importId, jobId }` | 400, 404 (template/period), 409 `DUPLICATE_FILE` / `PERIOD_CLOSED`, 413, 415 |
| GET | `/imports` | Q `periodId?`, `source?`, `status?`, cursor | 200 página `{ id, source, fileName, status, rowCount, duplicateRows, errorRows, createdAt }` | — |
| GET | `/imports/:id` | — | 200 import + `errors[]` (primeras 100 filas con fallo y motivo) | 404 |
| DELETE | `/imports/:id` | — | 204 (borra sus transactions si no hay conciliación activa) | 404, 409 `INVALID_STATE` / `PERIOD_CLOSED` |

#### Transactions
| Método | Ruta | Entrada | Respuesta | Errores |
|---|---|---|---|---|
| GET | `/transactions` | Q `periodId` (req.), `source?`, `importId?`, `status?=matched\|unmatched\|duplicate`, `from?`, `to?`, `minCents?`, `maxCents?`, `q?` (prefijo de referencia), cursor, `sort=date\|-date\|amountCents\|-amountCents` | 200 página | 400 |
| GET | `/transactions/:id` | — | 200 con `raw` (fila original) | 404 |

#### Reconciliations
| Método | Ruta | Entrada | Respuesta | Errores |
|---|---|---|---|---|
| POST | `/reconciliations` | B `{ periodId, bankImportIds[], salesImportIds[] }` | 202 `{ reconciliationId, runId, jobId }` | 400, 404, 409 `INVALID_STATE` (imports no `done`) / `PERIOD_CLOSED` |
| POST | `/reconciliations/:id/rerun` | — | 202 `{ runId, jobId }` (conserva matches **confirmados** manualmente) | 404, 409 |
| GET | `/reconciliations` | Q `periodId?`, cursor | 200 página | — |
| GET | `/reconciliations/:id` | — | 200 `{ id, periodId, status, activeRunId, settingsSnapshot, durationMs, createdAt }` | 404 |
| GET | `/reconciliations/:id/summary` | — | 200 `{ bank: {count, cents}, sales: {...}, matched: {count, cents, autoRate}, byPass: {exact, tolerance, commission, fuzzy, group}, alerts: { byType, bySeverity }, pending }` | 404 |

#### Matches
| Método | Ruta | Entrada | Respuesta | Errores |
|---|---|---|---|---|
| GET | `/reconciliations/:id/matches` | Q `status?=auto\|confirmed\|rejected`, `pass?`, `minScore?`, `maxScore?`, cursor, `sort=-score\|score\|date` | 200 página `{ id, bankTxIds[], salesTxIds[], score, pass, status, amountDiffCents, dayDiff }` | 404 |
| GET | `/matches/:id` | — | 200 match + `breakdown: { amount, date, reference, commission?, alias? }` + transacciones embebidas | 404 |
| PATCH | `/matches/:id` | B unión discriminada por `action`: `{ action: "confirm", version }` · `{ action: "reject", reason?, version }` · `{ action: "rematch", bankTxIds[], salesTxIds[], version }` | 200 match actualizado (+ `aliasLearned?`) | 400, 404, 409 `CONFLICT` / `PERIOD_CLOSED` / `INVALID_STATE` (tx ya usada en otro match) |
| POST | `/reconciliations/:id/matches` | B `{ bankTxIds[], salesTxIds[], note? }` (emparejamiento manual de pendientes) | 201 match `status: confirmed`, `pass: manual` | 400, 404, 409 |

`version` = control optimista (`__v` de mongoose). **Porqué**: dos pestañas revisando lo mismo no se pisan.

#### Alerts
| Método | Ruta | Entrada | Respuesta | Errores |
|---|---|---|---|---|
| GET | `/reconciliations/:id/alerts` | Q `type?=unreported_payment\|unpaid_sale\|altered_amount\|date_out_of_range\|duplicate`, `severity?=low\|medium\|high`, `status?=open\|resolved\|dismissed`, cursor, `sort=-severity\|-amountCents` | 200 página `{ id, type, severity, reason, amountCents, txIds[], status }` | 404 |
| PATCH | `/alerts/:id` | B `{ status: "resolved"\|"dismissed", note?, version }` | 200 | 400, 404, 409 |

#### Aliases
| Método | Ruta | Entrada | Respuesta | Errores |
|---|---|---|---|---|
| GET | `/aliases` | Q `q?`, cursor | 200 página `{ id, bankRef, salesRef, hits, source: learned\|manual }` | — |
| POST | `/aliases` | B `{ bankRef, salesRef }` | 201 | 400, 409 (ya existe) |
| DELETE | `/aliases/:id` | — | 204 | 404 |

#### Periods
| Método | Ruta | Entrada | Respuesta | Errores |
|---|---|---|---|---|
| GET | `/periods` | — | 200 lista `{ id, label, from, to, status: open\|closed }` | — |
| POST | `/periods` | B `{ label, from, to }` | 201 | 400, 409 (solapado) |
| GET | `/periods/:id` | — | 200 + contadores | 404 |
| POST | `/periods/:id/close` | B `{ carryOverTo?: periodId }` (si falta, crea el siguiente) | 200 `{ period, carriedOver: { transactions, alerts }, nextPeriodId }` | 404, 409 `PERIOD_CLOSED` / `INVALID_STATE` (conciliación en curso) |
| POST | `/periods/:id/reopen` | — | 200 (decisión abierta D4) | 404, 409 |

#### Settings
| Método | Ruta | Entrada | Respuesta | Errores |
|---|---|---|---|---|
| GET | `/settings` | — | 200 `{ tolerances: { amountCents, amountPct, days }, processors: [{ name, commissionPct, matchPattern }], fuzzy: { minScore }, severity: { highFromCents, mediumFromCents }, groupMatch: { maxItems: 5, windowDays: 3 }, version }` | — |
| PUT | `/settings` | B el objeto completo + `version` | 200 | 400, 409 `CONFLICT` |

Cada conciliación guarda `settingsSnapshot`. **Porqué**: cambiar tolerancias no altera resultados ya calculados; el resultado es reproducible.

#### Exports
| Método | Ruta | Entrada | Respuesta | Errores |
|---|---|---|---|---|
| POST | `/reconciliations/:id/exports` | B `{ format: "xlsx"\|"pdf" }` | 202 `{ exportId, jobId }` | 404, 409 `INVALID_STATE` |
| GET | `/exports/:id` | — | 200 `{ status, format, sizeBytes?, expiresAt? }` | 404 |
| GET | `/exports/:id/download` | — | 200 stream (`Content-Disposition: attachment`) | 404, 409 (no listo), 410 (caducado) |

Ajuste frente al spec (`GET /reconciliations/:id/export?format=`): el export pasa a job para respetar el límite de RAM del API y no tener una request HTTP abierta 10–20 s. Exportes: celdas que empiezan por `= + - @ \t \r` se prefijan con `'` (CSV/formula injection).

#### Jobs
| Método | Ruta | Entrada | Respuesta | Errores |
|---|---|---|---|---|
| GET | `/jobs/:id` | — | 200 `{ id, queue, state: waiting\|active\|completed\|failed\|delayed, progress: { phase, processed, total }, resourceId, failedReason?, attemptsMade, finishedAt? }` | 404 |

`failedReason` se traduce a mensaje de usuario (sin stack). Polling recomendado: 1 s con `Retry-After` en la respuesta mientras esté `active`.

---

## 4. Configuración y observabilidad

### 4.1 Env validado (`src/config/env.ts`)

```
NODE_ENV=development|test|production   PORT=4000          LOG_LEVEL=info
MONGO_URI=mongodb://localhost:27017/cuadreflow?replicaSet=rs0
REDIS_URL=redis://localhost:6379
API_KEY=...                             CORS_ORIGIN=http://localhost:5173
UPLOAD_DIR=./var/uploads  EXPORT_DIR=./var/exports  MAX_UPLOAD_MB=25
TMP_TTL_HOURS=24  EXPORT_TTL_HOURS=1   SHUTDOWN_TIMEOUT_MS=25000
WORKER_QUEUES=normalize,match,export,maintenance   METRICS_PORT=9464 (workers)
NORMALIZE_CONCURRENCY=2  MATCH_CONCURRENCY=1  EXPORT_CONCURRENCY=2
```
- Se parsea **una vez** al arrancar; si falla, el proceso sale con la lista de variables inválidas. Nadie más lee `process.env`. **Porqué**: falla rápido y en un solo sitio, no a las 3 a. m. en un código poco usado.
- `.env.example` versionado; `.env` en `.gitignore`.

### 4.2 Logs (pino)
- Middleware `requestId`: toma `X-Request-Id` entrante o genera un ULID; lo devuelve en la respuesta y crea `req.log = logger.child({ requestId })` (vía `pino-http`).
- El `requestId` viaja en los datos del job (`{ importId, requestId }`) y el worker crea `logger.child({ requestId, jobId, queue })`. **Porqué**: un solo ID sigue la operación desde el clic hasta el final del worker.
- `redact`: `req.headers["x-api-key"]`, `authorization`, `*.raw` (filas con datos bancarios). No se loguean filas ni montos individuales.
- Dev: `pino-pretty`; prod: JSON a stdout (lo recoge Docker/Loki).

### 4.3 Health y readiness
- `/health` (liveness): responde 200 si el proceso atiende; **no** consulta dependencias. **Porqué**: si Mongo cae, reiniciar el API no lo arregla; con liveness que dependa de Mongo, el orquestador reiniciaría en bucle. (Ajuste frente a F0 del PLAN, que pedía que `/health` verificara Mongo y Redis.)
- `/ready` (readiness): `mongoose.connection.db.admin().ping()` y `redis.ping()` con timeout 1 s; 503 si falla algo o si está en shutdown.
- Workers: mini servidor HTTP en `METRICS_PORT` con `/health`, `/ready` y `/metrics`.

### 4.4 Métricas mínimas (`prom-client`)
| Métrica | Tipo | Etiquetas | Para qué |
|---|---|---|---|
| `process_resident_memory_bytes` (+ default metrics) | gauge | process | Meta RSS ≤ 200 MB del API |
| `cf_job_duration_seconds` | histogram | queue, status | Meta 50k filas < 30 s |
| `cf_job_rows_total` | counter | queue | Throughput (filas/s) |
| `cf_queue_jobs` | gauge | queue, state | Detectar atascos (waiting creciendo) |
| `cf_http_request_duration_seconds` | histogram | method, route, status | Latencia del API (route = patrón, no URL real) |
| `cf_job_peak_rss_bytes` | gauge | queue | Memoria pico por job (muestreo cada 500 ms) |

Además, cada `import`/`reconciliation` guarda `durationMs` y `peakRssMb` en Mongo: `npm run bench` los lee sin necesitar Prometheus.

---

## 5. Estrategia de pruebas

| Nivel | Qué | Herramientas | Notas |
|---|---|---|---|
| Unit | `lib/money`, `lib/dates`, parsers, `applyTemplate`, cada pasada del `engine`, `score`, generación de alertas, cursor | Vitest | Sin I/O; rápidos; la mayoría de los casos límite viven aquí ("Q1,234.50", "(1.234,50)", 29/02, referencias con tildes). |
| Integración API | rutas + validación + error handler + services + repos | Vitest + supertest + **mongodb-memory-server** (`MongoMemoryReplSet`, por las transacciones) | `createApp(deps)` recibe un `queue` falso que registra los `add()`; se verifica contrato (status, forma, `code`). |
| Integración workers | `processor(job)` llamado directamente con un Job falso + Mongo en memoria | Vitest + fixtures CSV/XLSX | Prueba idempotencia: ejecutar 2 veces → mismas filas; matar a mitad (lanzar en el lote 3) y reintentar. |
| Integración colas | encolar → worker real → completed; stalled → re-ejecución; shutdown espera al job | **Redis real** (docker compose o `@testcontainers/redis`) | **No usar ioredis-mock con BullMQ**: BullMQ depende de scripts Lua y comandos que el mock no implementa fielmente. ioredis-mock solo para código propio que use Redis simple (p. ej. `Idempotency-Key`). Suite separada `npm run test:queue`. |
| Rendimiento | `npm run bench`: 50k filas end-to-end, RSS del API y duración | script + datos de F2 | Falla el CI si supera 30 s o 200 MB. |
| Precisión | `npm run accuracy` contra `ground-truth.json` | script | ≥ 85 % auto-match, 100 % errores sembrados alertados. |
| E2E | flujo completo con docker compose | Playwright (en el frontend) | Manual en v1 si no hay tiempo. |

Convenciones: un `describe` por endpoint; fixtures pequeñas versionadas en `test/fixtures`; el archivo de 50k se **genera** (F2), no se versiona.

### Orden de implementación sugerido (encaja con el PLAN)
1. **F0**: `config/env`, `logger`, `lib/http` (AppError, errorHandler, validate, requestId), `createApp`, `/health` `/ready`, `lib/db`, `lib/queue`, `lib/shutdown`, docker-compose (mongo **replica set** de un nodo + redis), test de `/health` y de formato de error.
2. **F1**: `lib/money`/`dates` (TDD) → `templates` → `lib/files` + `POST /imports/preview` → `imports` + `transactions` (modelos e índices) → worker `normalize` (idempotente) → `jobs` → `maintenance` → test de 50k con RSS.
3. **F2**: generador demo + `ground-truth.json`.
4. **F3**: `engine/` puro (TDD por pasada) → `settings` (lo necesita el motor) → worker `match` con `runId` → `matches`/`alerts` (lectura) → `summary` → bench + accuracy.
5. **F4**: `PATCH /matches`, manual match, `aliases`, `periods` (cierre en transacción), `rerun`.
6. **F7**: `exports` (job + descarga + anti formula injection) y `/metrics` completo.

Paginación por cursor y el error único se hacen en F0/F1 porque todo lo demás depende de ellos.

---

## 6. Riesgos y decisiones abiertas para el usuario

1. **D1 — Autenticación en v1.** El spec no la menciona. Propuesta: `X-API-Key` única (un negocio) + CORS cerrado + rate limit en uploads; JWT/usuarios cuando llegue multi-cliente. ¿Basta, o se requiere login desde v1? (Riesgo: datos bancarios expuestos si se despliega público sin auth.)
2. **D2 — Mongo como replica set de un nodo.** Necesario para transacciones (conmutar `activeRunId`, cierre de período con arrastre). Añade una línea al compose y `?replicaSet=rs0`. ¿Aceptado? La alternativa sin transacciones es más frágil.
3. **D3 — Export asíncrono** (`POST .../exports` + descarga) en vez del `GET ...?format=` síncrono del spec. Protege la RAM del API a cambio de un paso más en el frontend. ¿Se aprueba el cambio de contrato?
4. **D4 — Reabrir períodos.** ¿Se permite `POST /periods/:id/reopen` (y qué pasa con los pendientes ya arrastrados), o un cierre es definitivo en v1?
5. **Riesgo técnico — matching CPU-bound en un solo hilo.** Subset-sum 1:N/N:1 puede explotar combinatoriamente en buckets densos (muchos montos iguales en el mismo día). Mitigación prevista: tope de ítems (5), ventana (±3 días), tope de candidatos por bucket y presupuesto de tiempo por pasada; si F3 no llega a 30 s, opción de paralelizar por día con `worker_threads` dentro del worker `match`. Relacionado: el volumen de archivos es local (un host); con varios hosts hará falta S3/MinIO.
