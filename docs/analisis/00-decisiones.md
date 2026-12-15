# 00 — Decisiones consolidadas (2026-12-15)

Índice del análisis previo al código. Los detalles y su porqué están en cada documento:
- `01-arquitectura-y-api.md`: procesos, colas, contrato REST, observabilidad, pruebas.
- `02-modelo-de-datos.md`: colecciones, índices, escritura masiva, consistencia, retención.
- `03-motor-matching.md`: normalización GT, pasadas, score, fuzzy, subset-sum, comisiones, demo y precisión.
- `04-seguridad.md`: STRIDE/OWASP y requisitos no negociables de F0/F1.

## Decisiones del usuario
| Tema | Decisión |
|---|---|
| Acceso | Login con usuario y contraseña (argon2) y sesión con cookie `httpOnly`, `Secure`, `SameSite=strict` |
| Usuarios | 2–3 por negocio (p. ej. dueño y contador), con roles `owner` y `reviewer`. Trazabilidad mínima: colección `activity` con quién confirmó, rechazó, cerró o reabrió |
| Retención | Configurable en `settings` (12 meses por defecto). La purga se hace por período cerrado |
| Períodos | Se pueden reabrir con un motivo obligatorio, que queda registrado. Al reabrir se recalcula el arrastre de pendientes |
| Despliegue | En internet (producto vendible). HTTPS detrás de proxy y `trust proxy` explícito |

## Decisiones técnicas (del orquestador, a partir de los agentes)
- Monolito modular: `server.ts` (API) + `worker.ts` (`WORKER_QUEUES`). Colas `normalize` (concurrencia 2), `match` (1), `export` (2) y `maintenance` (cada hora). Los jobs solo transportan IDs.
- Mongo como replica set de un nodo (`--replSet rs0`) para usar transacciones. Redis con contraseña. Los puertos de compose solo en `127.0.0.1`.
- `/health` es liveness y `/ready` comprueba Mongo y Redis.
- Errores con formato `{code,message,details,requestId}`. Paginación por cursor opaco. Versionado optimista (`version`) en los PATCH.
- Export asíncrono por job (`POST /exports` → `GET /exports/:id/download`), en lugar del GET síncrono de la spec.
- Transacciones inmutables. El estado vive en `matches` y `alerts`, y cada re-ejecución es una corrida nueva (`runId`) que hereda las decisiones manuales.
- `businessId` en todos los documentos y como primer campo de los índices, preparado para multi-cliente.
- Motor: P0 filtros → P1 exacta → P2 tolerancia → P3a comisión → P3b lote diario POS → P4 fuzzy → P5 subset-sum. Greedy con elección mutua. Score: monto 45, fecha 20, referencia 25, comisión 10. Automático con 85 o más; sugerido de 60 a 84.
- Fuzzy con implementación propia de Jaro-Winkler + token-set, sin dependencias (talisman solo como referencia en los tests).
- Pruebas: mongodb-memory-server (ReplSet) + Redis real (ioredis-mock no sirve con BullMQ).

## Pendiente con el cliente
- Tarifas reales de VisaNet, BAC y Neonet, retenciones e IVA sobre la comisión (por ahora en 0).
- Bancos de GT con plantilla predefinida (se piden archivos de ejemplo anonimizados).
