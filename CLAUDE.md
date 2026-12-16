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
| `npm run db:seed` | Siembra plantillas de sistema (idempotente; el API también lo hace al arrancar) |
| `npm run build` / `npm start` / `npm run start:worker` | compila a `dist/` y arranca |
| `npm audit --audit-level=high` | debe salir limpio |

Tests y Redis: usan `TEST_REDIS_URL` o, si no existe, `REDIS_URL` de `.env` con la base **15**, que se vacía (`FLUSHDB`) al inicio de cada archivo. Los archivos de test corren en serie.

## Estructura (01 §1)
- `src/app.ts` `createApp(deps)` sin listen · `src/server.ts` API · `src/worker.ts` workers.
- `src/config/` `env.ts` (zod, único lector de `process.env`) y `logger.ts` (pino + `redact`).
- `src/lib/http` (AppError, errorHandler, validate, requestId, CORS/Origin, rate limit), `lib/db`, `lib/queue` (ioredis, colas, payloads), `lib/shutdown.ts`.
- `src/modules/<m>/` con capas `routes → controller → service → repo → model` (+ `schemas`, `__tests__`). Hoy: `auth`, `users`, `activity`, `templates`, `imports`, `transactions`, `periods` (mínimo), `jobs`.
- `src/lib/normalize/` normalizador GT puro (fechas → `day`, montos → centavos, referencias → `refText`/`refNums`, hashes). `src/lib/files/` subida (multer + UUID + SHA-256), magic bytes, pre-scan de zip, anti fórmulas.
- `src/workers/normalize/` (parsers CSV/XLSX por streams + `processor.ts`), `src/workers/maintenance/`; `processors.ts` los cablea (`match`/`export` siguen como esqueletos). `src/engine/`: motor puro (F3).
- `src/lib/fees/` comisiones POS (modelo de `settings` 03 §6, neto esperado exacto). `src/lib/normalize/rowKey.ts` (`bank:r12` = `source` + `rowNo`).
- `scripts/demo/` generador demo: `model.ts` (puro), `render.ts` (CSV/xlsx deterministas con yazl), `config.ts` (dificultades y comisiones demo), `generate.ts` (CLI). Tests en `test/demo/`.

## Convenciones
- Errores: `throw` de `AppError`/`Errors.*`; el handler responde `{error:{code,message,details,requestId}}` y nunca expone stack.
- Toda entrada pasa por `validate({ body, query, params })` con zod; bodies con `.strict()`. Nada crudo hacia mongoose.
- Deny-by-default: en `/api/v1` todo va detrás de `requireAuth` salvo `POST /auth/login`. Roles con `requireRole('owner')`.
- Sesión: token opaco de 256 bits en cookie `__Host-cf_sid` (`HttpOnly; Secure; SameSite=Strict`); en Redis solo su SHA-256 (`cf:sess:*`).
- `businessId` en todos los documentos y primero en los índices (excepción: `users.email`, único global para el login).
- Jobs: payload solo con IDs (`lib/queue/queues.ts`), `jobId` determinista con `-` (BullMQ prohíbe `:`), idempotentes.
- Con `sanitizeFilter` activo, los operadores construidos por el servidor van con `mongoose.trusted({...})`; BinData leído con `lean()` → `toBuffer()`.
- Ingesta: archivos crudos solo en `UPLOAD_DIR` (0700, nombre UUID); nunca se guarda la fila cruda; mensajes de error sin contenido de celdas.
- Dinero en centavos enteros; fechas en UTC.
- `no-console` y prohibido `process.env` fuera de `config/env.ts` (lo vigila eslint).
- Commits sin atribución a Claude/Anthropic.
