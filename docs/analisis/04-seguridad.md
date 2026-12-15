# 04 — Modelo de amenazas del diseño (STRIDE + OWASP 2025)

Autor: agente `security-auditor` (Opus 5.5, solo lectura), 2026-12-15. Fuente: spec y PLAN.
Activos: PII financiera (nombres, cuentas, montos), integridad de la conciliación y de los períodos cerrados, y disponibilidad del worker.

| Amenaza (STRIDE / OWASP) | Impacto | Control | Fase |
|---|---|---|---|
| S/E: API sin autenticación (A01/A07) | Cualquiera lee o altera conciliaciones | Login de un solo admin (argon2) con cookie `httpOnly`, `Secure` y `SameSite=strict`, o API key comparada con `timingSafeEqual`. Middleware que deniega por defecto en todas las rutas salvo `/health` | F0 |
| D: Subida gigante o en ráfaga | Disco o RAM agotados | multer `limits` (fileSize 20 MB, files 1, fields 10), `express.json({limit:'100kb'})`, rate limit con store en Redis (subidas: 10/h) | F1 |
| T: Extensión falsa o MIME falso | Se parsea contenido inesperado | Comprobar los magic bytes (`PK\x03\x04` para xlsx; texto UTF-8/Latin1 sin NUL para csv). Rechazar `.xlsm`, `.xls` y macros | F1 |
| D: XLSX como zip bomb | OOM o CPU del worker | Antes de parsear, leer el directorio central con yauzl: total descomprimido ≤150 MB, ratio ≤100, ≤50 entradas. Contador de bytes en el stream como respaldo | F1 |
| T/I: XXE en el XML del xlsx | Lectura de archivos locales / SSRF | exceljs usa saxes (no resuelve entidades). Aun así, rechazar cualquier `<!DOCTYPE` en las partes XML | F1 |
| T: Path traversal en el nombre del archivo | Escritura fuera del directorio temporal | `diskStorage` con nombre `randomUUID()`. `originalname` solo se guarda como metadato saneado (≤255, sin `/\..`, sin control). Directorio temporal 0700 y fuera del repo | F1 |
| D: Filas o celdas gigantes en el stream | RAM por encima de 200 MB | csv-parse con `max_record_size` (64 KB) y número de columnas fijo. Tope de filas (200k), de columnas (50) y de largo de celda (1 KB). Backpressure real con `for await` | F1 |
| D: ReDoS al normalizar montos, fechas y referencias | Worker bloqueado | Truncar antes de aplicar regex (monto ≤32, referencia ≤128). Solo regex lineales sin cuantificadores anidados, con tests de casos adversos. Opcional: `re2` | F1 |
| D/T: Nombres de columna como claves (`__proto__`, `$`, `.`) | Prototype pollution / operadores Mongo | Mapear con `Map` u `Object.create(null)`. Validar las plantillas con zod (`/^[\w .-]{1,64}$/`). Nunca guardar la fila cruda con sus claves originales | F1 |
| T: Inyección NoSQL en filtros, orden y paginación (A05) | Fuga o alteración de datos | Activar `mongoose.set('sanitizeFilter',true)` y `strictQuery`. Usar `app.set('query parser','simple')`. Validar todo `req.query` y `params` con zod `.strict()`. Sort con lista blanca, `limit ≤ 200`, ObjectId validado | F1 |
| I/E: Mongo y Redis expuestos (A02) | Volcado de PII y jobs manipulados | Exponer los puertos de compose solo en `127.0.0.1:` (Docker se salta el firewall). Mongo con usuario de mínimo privilegio, Redis con `requirepass`. Credenciales en `.env` validado con zod | F0 |
| I: PII en Redis, logs y errores (A09/A10) | Fuga de datos financieros | El job lleva solo `importId`. `removeOnComplete/Fail` con `age`. pino `redact` (cuentas, nombres, montos, cookies). Errores genéricos y sin stack hacia el cliente | F0 |
| I: Retención indefinida | Más datos expuestos ante una brecha | Borrar el archivo crudo en `finally`, también si el job falla. Cron que purga temporales huérfanos (más de 1 h). Enmascarar cuentas (últimos 4 dígitos). Plazo de retención definido | F1 |
| T: Formula injection en el export Excel | RCE o exfiltración en el Excel del cliente | Las celdas de texto que empiezan con `= + - @ \t \r` llevan un `'` delante. Los montos se escriben como número, no como texto. Aplicar también a nombres de hoja y alias | F7 (helper y test en F1) |
| T/R: Editar matches de un período cerrado | Cuadre alterado después del cierre | El backend rechaza escrituras con `locked`. Registro mínimo en pino (quién, qué, cuándo) para PATCH y close | F4 |
| I: CORS y cabeceras (A02) | CSRF o robo de datos desde otro origen | `cors` con origen desde env (sin `*`), `helmet()`, `trust proxy` explícito, verificar `Origin` en peticiones que mutan datos | F0 |
| Cadena de suministro (A03) | Dependencia vulnerable o maliciosa | multer ≥2.0.2 (CVE-2025-47935/47944). Auditar el árbol de exceljs. Lockfile commiteado, `npm ci --ignore-scripts` y `npm audit` en CI | F0 |
| D: Coste de CPU del matching | Worker saturado | Concurrencia 1, `lockDuration` y timeout por job, `--max-old-space-size`, tope de filas antes de encolar | F1 (y F3) |

## Requisitos no negociables para F0/F1
1. Autenticación obligatoria en todas las rutas desde F0, aunque v1 atienda a un solo negocio.
2. Puertos de compose en `127.0.0.1`, Mongo con auth y Redis con contraseña. `.env` en `.gitignore` y `.env.example` con placeholders.
3. `env.ts` con zod que falla al arrancar si faltan secretos o el origen CORS.
4. helmet, CORS con lista blanca, límite de body, query parser `simple`, `sanitizeFilter`, y errores genéricos en el handler global.
5. Toda entrada pasa por zod `.strict()`. Nada de `req.query` o `req.body` crudo hacia mongoose.
6. multer con nombre UUID, límites y verificación de magic bytes. Pre-scan del zip antes de usar exceljs.
7. Topes duros en el parser (bytes, filas, columnas, celda) y regex lineales sobre texto ya truncado.
8. Borrado del crudo en `finally` más cron de huérfanos. Los jobs solo transportan IDs. pino `redact` configurado.
9. Rate limit respaldado en Redis (general y de subidas).
10. Tests de abuso en F1: zip bomb, `.exe` renombrado a `.csv`, fila de 10 MB, `__proto__` como columna, `?sort[$where]=`, y celda `=HYPERLINK(...)`.
11. Lockfile, `npm audit` sin críticos ni altos alcanzables, y multer ≥2.0.2.

## Preguntas abiertas
1. ¿Cómo será el acceso: login de un admin con cookie (recomendado) o API key? ¿Se despliega en internet o solo en local/LAN?
2. ¿Cuánto tiempo se guardan las transacciones? ¿Qué PII hace falta de verdad (nombre del pagador, cuenta completa)?
3. ¿Habrá más de una persona usando el sistema? (Si la respuesta es sí, la trazabilidad mínima pasa a una colección.)
