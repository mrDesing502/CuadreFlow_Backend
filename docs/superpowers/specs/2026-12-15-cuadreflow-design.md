# Diseño — CuadreFlow — Conciliador Automatizado de Pagos y Comprobantes (Boost IA)

## Context
Comercios y profesionales independientes (Guatemala/Latam) pierden horas cada semana cruzando a mano el estado de cuenta (CSV/Excel) contra su registro de ventas, y no detectan pagos no reportados ni montos alterados. Boost IA lo venderá como producto. La v1 atiende a **un solo negocio**: sube los dos archivos, el sistema normaliza, cruza con fuzzy matching y muestra un tablero de conciliados y alertas explicadas.

**Intención confirmada (interview-me)**
- Éxito: 50k filas en menos de 30 s, RAM del proceso API de unos 200 MB como máximo, al menos 85 % de emparejamiento automático en datos demo y cada alerta con su motivo.
- Fuera de v1: multi-cliente, cobros/planes, API bancaria, OCR de comprobantes, contabilidad, bitácora de auditoría, revisión con teclado y progreso en vivo (SSE).

## Ubicación (dos repos, patrón Bioaqua/Gestia)
- `~/Desktop/CuadreFlow_Backend/`: Node + Express + TS, MongoDB, BullMQ + Redis.
- `~/Desktop/CuadreFlow_Frontend/`: React + Vite + TS.
- Cada repo con `docs/PLAN.md` (fases `- [ ]`), `CLAUDE.md` y `docker-compose.yml` (en backend: mongo + redis).
- Diseño: `CuadreFlow_Backend/docs/superpowers/specs/2026-12-15-cuadreflow-design.md`.
- Commits sin atribución a Claude.

## Funcionalidades v1
**Motor**: cruce 1:1 por monto, fecha y referencia · comisiones de tarjeta/POS (tolerancia % configurable por procesador) · depósitos agrupados 1:N y abonos N:1 · score explicable 0–100 con desglose · aprendizaje de alias desde la revisión manual.
**Alertas**: tipificadas (pago no reportado, venta sin cobro, monto alterado, fecha fuera de rango, duplicado), con severidad por monto · duplicados por hash de fila y de archivo · cierre de período (bloqueo y arrastre de pendientes).
**Entrega**: export Excel (varias hojas) + PDF resumen · generador de datos demo con errores sembrados.
**Entrada**: plantillas para bancos GT conocidos + mapeo manual de columnas guardado como plantilla.

## Arquitectura (enfoque B elegido: BullMQ + Redis)
1. `POST /imports` (multer en disco temporal) → se encola un job `normalize`.
2. Worker `normalize`: stream `csv-parse` / `exceljs` streaming reader → aplica la plantilla (fechas dd/mm/aaaa, montos "Q1,234.50", signos) → `insertMany` por lotes de 1000 en `transactions` → borra el archivo crudo. Hash por fila para duplicados.
3. `POST /reconciliations` → job `match` en un worker separado. Carga una proyección mínima (id, monto en centavos, fecha, referencia normalizada) y la agrupa en buckets por monto y día. Pasadas en orden:
   1. exacta
   2. tolerancia de monto/días
   3. comisión (neto = bruto × (1 − %))
   4. fuzzy de referencia (Jaro-Winkler + token-set, con alias aprendidos)
   5. 1:N/N:1 con subset-sum acotado (máx. 5 ítems, ventana ±3 días)

   Cada pareja guarda `score` y `breakdown`. Lo que no empareja genera alertas tipificadas.
4. Frontend consulta `GET /jobs/:id` (polling, sin SSE).
5. Revisión manual: `PATCH /matches/:id` (confirmar, rechazar o re-emparejar). Al confirmar con referencias distintas se guarda el alias en `aliases`.
6. `POST /periods/:id/close` bloquea el período y copia los pendientes al siguiente.
7. `GET /reconciliations/:id/export?format=xlsx|pdf` (exceljs streaming writer, pdfkit).

**Colecciones Mongo**: `templates`, `imports`, `transactions` (source: bank|sales), `reconciliations`, `matches`, `alerts`, `aliases`, `periods`, `settings` (tolerancias y comisiones).
**Librerías**: express, zod, multer, csv-parse, exceljs, bullmq, ioredis, mongoose, fastest-levenshtein o talisman (Jaro-Winkler), pdfkit, pino, vitest, supertest.
**Frontend**: TanStack Table + TanStack Virtual, TanStack Query, Zustand (estado de revisión), React Hook Form + Zod (mapeo), Tailwind + shadcn/ui.

## Fases (cada una cabe en una sesión)
- **F0 Fundaciones**: crear repos, docker-compose (mongo, redis), Express + TS + Vitest, Vite + TS, `docs/PLAN.md` y spec en ambos.
- **F1 Ingesta y normalización**: plantillas y mapeo, worker de normalización por streams, hash de duplicados, tests con CSV/XLSX reales de ejemplo y uno de 50k filas (medir RAM).
- **F2 Generador demo**: script que produce banco + ventas con errores sembrados conocidos (sirve de *ground truth* para medir el 85 %).
- **F3 Motor de matching**: las 5 pasadas, score y breakdown, alertas tipificadas, benchmark de 50k filas en menos de 30 s y test de precisión contra F2.
- **F4 API de revisión, alias y períodos**: endpoints de matches, alias, cierre de período y settings.
- **F5 Frontend — carga y mapeo**: subida, vista previa, mapeo de columnas, selector de plantilla y polling del job.
- **F6 Frontend — tablero y revisión**: KPIs, tabla virtualizada de conciliados, alertas y pendientes, panel de detalle con breakdown, acciones de revisión.
- **F7 Exportación y cierre**: Excel + PDF, UI de cierre de período, pulido y README de demo.

## Delegación (según CLAUDE.md)
- Las fases F0–F2 y F4–F7 las implementa `estandar-sonnet` o `fullstack-web-engineer` en Sonnet con esfuerzo medio.
- La F3 (motor) la implementa `experto-opus` con esfuerzo medio por ser el núcleo y la parte más delicada.
- Antes de vender: `security-auditor` en Opus revisa subida de archivos, CSV injection en exports e inyección NoSQL.

## Verificación
- `docker compose up -d` levanta mongo y redis. En backend: `npm test` en verde (unitarios del normalizador y del matcher, integración con supertest).
- `npm run bench`: 50k filas demo en menos de 30 s y RSS máximo del API de 200 MB o menos (se mide con `process.memoryUsage`).
- `npm run accuracy`: al menos 85 % de auto-match y 100 % de los errores sembrados detectados como alerta.
- E2E manual o con Playwright: subir los archivos demo → mapear → conciliar → revisar una alerta → exportar Excel y PDF → cerrar el período.

## Pendiente de confirmar al empezar F1
- Qué bancos de GT llevan plantilla predefinida (por defecto: los que aporte el usuario con un archivo de ejemplo anonimizado).
