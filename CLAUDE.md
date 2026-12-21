# CuadreFlow_Backend

API Node 20+ (ESM) + Express 5 + TypeScript estricto, MongoDB (mongoose, replica set) y BullMQ + Redis.
Plan por fases: `docs/PLAN.md` (léelo al empezar y sigue con la siguiente tarea pendiente).
Decisiones vigentes: `docs/analisis/00-decisiones.md` (prevalecen sobre la spec). Detalle: `docs/analisis/01..04`.

## Cómo correrlo
```bash
cp .env.example .env            # reemplaza los "cambiar-..." (openssl rand -hex 24)
docker compose up -d            # mongo:7 (rs0 + auth + keyFile) y redis:7 (requirepass), solo en 127.0.0.1
npm ci --ignore-scripts         # los install scripts están denegados en package.json (allowScripts)
npm run user:create -- --email dueno@ejemplo.com --name "Dueño" --role owner   # pide la contraseña
npm run dev                     # API en :4000
npm run dev:worker              # workers (WORKER_QUEUES), salud en 127.0.0.1:9464
```

## Comandos
| Comando | Qué hace |
|---|---|
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint` | eslint (flat config, typescript-eslint strict) |
| `npm test` | Vitest + supertest + mongodb-memory-server (ReplSet). **Requiere Redis real**: `docker compose up -d redis` |
| `npm run test:slow` | Prueba de carga de 50k filas (CSV y XLSX) midiendo RSS y tiempo (`test/slow/`) |
| `npm run demo:generate -- --seed 42 --sales 50000 --difficulty default --period 2026-11 --out <dir>` | Demo determinista (03 §8): `banco.csv`, `ventas.xlsx`, `ground-truth.json` (por defecto en `demo-data/`, ignorado por git) |
| `npm run bench` | Bench del job `match` (demo seed 42, ~114k ventas ⇒ ≥50k filas por lado, Mongo en memoria): falla si pasa de 30 s (`--sales`, `--max-ms`) |
| `npm run accuracy` | Métricas 03 §8.2 contra `ground-truth.json` (5 semillas × 3 dificultades, importa con las plantillas de sistema y corre el worker; `--engine-only` para iterar rápido, `--seeds`, `--difficulties`, `--verbose`); sale con 1 si no cumple metas |
| `npm run db:seed` | Siembra plantillas de sistema (idempotente; el API también lo hace al arrancar) |
| `npm run build` / `npm start` / `npm run start:worker` | compila a `dist/` y arranca |
| `npm audit --audit-level=high` | debe salir limpio |

Tests y Redis: usan `TEST_REDIS_URL` o, si no existe, `REDIS_URL` de `.env` con la base **15**, que se vacía (`FLUSHDB`) al inicio de cada archivo. Los archivos de test corren en serie.

## Estructura (01 §1)
- `src/app.ts` `createApp(deps)` sin listen · `src/server.ts` API · `src/worker.ts` workers.
- `src/bootstrap.ts` conexiones + colas + app (lo usan `server.ts` y `src/vercel.ts`) · `api/index.ts` función de Vercel (`vercel.json`; sin desplegar aún).
- `src/config/` `env.ts` (zod, único lector de `process.env`) y `logger.ts` (pino + `redact`).
- `src/lib/http` (AppError, errorHandler, validate, requestId, CORS/Origin, rate limit), `lib/db`, `lib/queue` (ioredis, colas, payloads), `lib/shutdown.ts`.
- `src/modules/<m>/` con capas `routes → controller → service → repo → model` (+ `schemas`, `__tests__`). Hoy: `auth`, `users`, `activity`, `templates`, `imports`, `transactions` (`GET /reconciliations/:id/transactions`: libres), `periods` (API, cierre con arrastre y reapertura), `jobs`, `reconciliations`, `matches`, `alerts` (`GET /reconciliations/:id/alerts`), `aliases`, `settings`, `exports` (`POST /reconciliations/:id/exports`, `GET /exports/:id[/download]`).
- `src/lib/normalize/` normalizador GT puro (fechas → `day`, montos → centavos, referencias → `refText`/`refNums`, hashes). `src/lib/files/` subida (multer + UUID + SHA-256), magic bytes, pre-scan de zip, anti fórmulas.
- `src/workers/normalize/` (parsers CSV/XLSX por streams + `processor.ts`), `src/workers/maintenance/`; `src/workers/export/` (xlsx/pdf de una corrida `done` con cursores `lean()` por lotes, `<id>.tmp` → `rename`); `processors.ts` los cablea. `maintenance` también caduca exports y limpia `EXPORT_DIR`.
- `src/engine/` motor de matching **puro** (sin I/O): `engine.ts` (`runEngine`, generador por etapa: manual → P0 → P1–P3a → P3b → P4 → P5 → sobrantes), `context.ts` (índices, fecha hábil, sRef, tolerancias, netos), `score.ts`, `assign.ts` (greedy con elección mutua), `subsetSum.ts`, `alerts.ts`, `passes/`, `text/similarity.ts` (Jaro-Winkler + token-set propios), `settings.ts` (defaults). Tests en `src/engine/__tests__/`.
- `src/workers/match/` (`load.ts` → motor → `write.ts` con `bulkWrite` por etapa → publicación en transacción). Módulos F3: `reconciliations` (conciliación + corridas `reconciliation_runs`; API `POST /reconciliations`, `POST /reconciliations/:id/rerun`, `GET /reconciliations/:id`), `matches`, `alerts`, `aliases` y `settings` (solo modelo/repo mínimos).
- `src/lib/export/` escritores propios: `xlsx.ts` (`writeXlsx`, streaming, yazl) y `pdf.ts` (`PdfDocument`, sin dependencias).
- `scripts/accuracy/` (`npm run accuracy`) y `scripts/bench/` (`npm run bench`).
- `src/lib/fees/` comisiones POS (modelo de `settings` 03 §6, neto esperado exacto). `src/lib/normalize/rowKey.ts` (`bank:r12` = `source` + `rowNo`).
- `scripts/demo/` generador demo: `model.ts` (puro), `render.ts` (CSV/xlsx deterministas con yazl), `config.ts` (dificultades y comisiones demo), `generate.ts` (CLI). Tests en `test/demo/`.

## Convenciones
- Errores: `throw` de `AppError`/`Errors.*`; el handler responde `{error:{code,message,details,requestId}}` y nunca expone stack.
- Toda entrada pasa por `validate({ body, query, params })` con zod; bodies con `.strict()`. Nada crudo hacia mongoose.
- Deny-by-default: en `/api/v1` todo va detrás de `requireAuth` salvo `POST /auth/login`. Roles con `requireRole('owner')`.
- Sesión: token opaco de 256 bits en cookie `__Host-cf_sid` (`HttpOnly; Secure; SameSite=Strict`); en Redis solo su SHA-256 (`cf:sess:*`).
- `users.sessionVersion` ↔ `sv` de la sesión: `npm run user:password -- --email ...` cambia la contraseña, lo incrementa y cierra las sesiones abiertas.
- Login limitado por IP (`LOGIN_RATE_LIMIT_MAX`) y por cuenta (`LOGIN_ACCOUNT_RATE_LIMIT_MAX`, solo fallos). En logs: IP y hash del correo; nunca el correo ni la query string.
- `businessId` en todos los documentos y primero en los índices (excepción: `users.email`, único global para el login).
- Jobs: payload solo con IDs (`lib/queue/queues.ts`), `jobId` determinista con `-` (BullMQ prohíbe `:`), idempotentes.
- Con `sanitizeFilter` activo, los operadores construidos por el servidor van con `mongoose.trusted({...})`; BinData leído con `lean()` → `toBuffer()`.
- Ingesta: archivos crudos solo en `UPLOAD_DIR` (0700, nombre UUID); nunca se guarda la fila cruda; mensajes de error sin contenido de celdas.
- Dinero en centavos enteros; fechas en UTC.
- `no-console` y prohibido `process.env` fuera de `config/env.ts` (lo vigila eslint).
- Commits sin atribución a Claude/Anthropic.
