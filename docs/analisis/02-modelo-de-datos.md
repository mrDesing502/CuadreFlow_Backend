# 02 — Modelo de datos (MongoDB + mongoose)

> Estado: propuesta de diseño previa a F1. No hay código todavía.
> Fuente: `docs/superpowers/specs/2026-12-15-cuadreflow-design.md` y `docs/PLAN.md`.
> Objetivo de rendimiento que condiciona todo: 50k filas en < 30 s, RSS del API ≤ 200 MB.

Este documento sirve también como **referencia reutilizable** para otros proyectos de ingesta masiva + procesamiento por lotes sobre MongoDB. Cada decisión lleva su "por qué".

---

## 0. Principios transversales

| # | Principio | Por qué |
|---|---|---|
| P1 | **Montos en centavos enteros** (`amountCents`, entero con signo). Porcentajes en **puntos básicos** enteros (3.5 % = `350`). | La aritmética en coma flotante produce `0.1 + 0.2 ≠ 0.3`; con enteros la igualdad exacta (pasada 1 del matcher) es fiable. Puntos básicos evitan floats en comisiones. |
| P2 | **Fechas en UTC**; las fechas "de calendario" (fecha valor de banco, fecha de venta) se guardan como **medianoche UTC del día local** + un entero `day` (días desde 1970-01-01). | Guatemala es UTC-6 sin horario de verano: guardar `2026-12-01T00:00-06:00` como `06:00Z` hace que un `$gte` por día se corra. El entero `day` es la clave de bucket del matcher y compara en O(1). |
| P3 | **Moneda explícita** en cada transacción (`GTQ` \| `USD`). Nunca se empareja entre monedas. | La moneda forma parte de la clave del bucket; evita falsos positivos Q100 = $100. |
| P4 | **`businessId` en todos los documentos y como primer campo de todos los índices.** | Ver §6. Cuesta casi nada hoy y evita reescribir índices cuando llegue el multi-cliente. |
| P5 | **Transacciones inmutables tras la importación.** El estado de conciliación vive en `matches` y `alerts`, no en `transactions`. | Re-ejecutar una conciliación no reescribe 50k documentos; borrar una corrida es borrar sus hijos. Menos escrituras = menos RAM, menos oplog, menos conflictos. |
| P6 | **Idempotencia por claves deterministas** (`rowHash`, `pairKey`, `alertKey`) con índice único. | BullMQ reintenta jobs. Si un worker muere a mitad de lote, el reintento inserta lo mismo y el índice único descarta los repetidos (`E11000`) en vez de duplicar. |
| P7 | **Hashes en `BinData` de 16 bytes** (primeros 128 bits de SHA-256), no en hex. | 16 bytes vs 64 caracteres: índices 3–4 veces más pequeños; colisión despreciable a esta escala. |
| P8 | **Validación en la frontera (zod) + mongoose `lean`** en lectura e inserción masiva. | Hidratar 50k documentos mongoose cuesta ~10 veces más RAM que objetos planos. Validamos una vez (zod en el parser) y escribimos sin la capa de documento. |

**Sobre el tipo entero:** se usa `Number` de mongoose con validador `Number.isSafeInteger`. El driver serializa enteros dentro de int32 como `int` y los mayores como `double`, y ambos son exactos hasta 2^53 (unos 90 billones de quetzales). No se usa `Decimal128` porque es más lento, incómodo en JS y no aporta nada si ya trabajamos en centavos. Tampoco `BigInt`/`long`, por la fricción con JSON y zod. Si se añade un validador `$jsonSchema` en la base, hay que aceptar `bsonType: ["int", "long", "double"]`.

**Requisito de infraestructura:** Mongo debe correr como **replica set de un nodo** (`--replSet rs0`) incluso en desarrollo. Se necesita para las transacciones multidocumento de §4 y para `w: "majority"`. Hay que añadirlo en la tarea de `docker-compose.yml` de F0.

---

## 1. Esquema por colección

Convenciones: `*` = obligatorio. Todas las colecciones llevan `createdAt` y `updatedAt` (`timestamps: true`), que no se repiten en las tablas.

### 1.1 `settings`: un documento por negocio

| Campo | Tipo | * | Nota |
|---|---|---|---|
| `businessId` | ObjectId | * | Único |
| `timezone` | string | * | `America/Guatemala` |
| `defaultCurrency` | `GTQ`\|`USD` | * | |
| `tolerance.amountCents` | int | * | Diferencia absoluta aceptada en la pasada 2 |
| `tolerance.amountBps` | int | * | Diferencia relativa aceptada (se aplica la mayor de las dos) |
| `tolerance.days` | int | * | Ventana de fecha en la pasada 2 |
| `processors[]` | `{ code, name, feeBps, fixedFeeCents, refPatterns[] }` | | Comisiones por procesador de tarjeta/POS |
| `subsetSum.maxItems` / `windowDays` | int | * | 5 / 3 |
| `fuzzy.minScore` | int (0–100) | * | Umbral de la pasada 4 |
| `autoConfirmScore` | int | * | Desde este score el match se considera auto-aceptado |
| `severity[]` | `{ minAmountCents, level }` | * | Umbrales de severidad por monto, por moneda |
| `version` | int | * | Bloqueo optimista |

```json
{
  "_id": {"$oid": "6760a0000000000000000001"},
  "businessId": {"$oid": "6760a0000000000000000b01"},
  "timezone": "America/Guatemala",
  "defaultCurrency": "GTQ",
  "tolerance": { "amountCents": 100, "amountBps": 50, "days": 2 },
  "processors": [
    { "code": "VISANET", "name": "Visanet", "feeBps": 350, "fixedFeeCents": 0, "refPatterns": ["^VN\\d+"] }
  ],
  "subsetSum": { "maxItems": 5, "windowDays": 3 },
  "fuzzy": { "minScore": 80 },
  "autoConfirmScore": 90,
  "severity": [
    { "currency": "GTQ", "minAmountCents": 0, "level": "low" },
    { "currency": "GTQ", "minAmountCents": 100000, "level": "medium" },
    { "currency": "GTQ", "minAmountCents": 1000000, "level": "high" },
    { "currency": "GTQ", "minAmountCents": 5000000, "level": "critical" }
  ],
  "version": 3
}
```

**Por qué:** cada conciliación copia los valores vigentes en `reconciliations.settingsSnapshot`. Así, si el usuario cambia la tolerancia, la corrida anterior sigue explicando su resultado.

### 1.2 `templates`: plantillas de banco y mapeos guardados

| Campo | Tipo | * | Nota |
|---|---|---|---|
| `businessId` | ObjectId \| null | | `null` = plantilla de sistema (bancos GT semilla) |
| `scope` | `system`\|`business` | * | |
| `name` | string | * | Único por negocio |
| `source` | `bank`\|`sales` | * | |
| `bankCode` | string | | `BI`, `BANRURAL`, `BAM`... |
| `fileType` | `csv`\|`xlsx` | * | |
| `sheet` | string \| int | | Solo xlsx |
| `headerRow` | int | * | Filas basura antes del encabezado (frecuente en bancos GT) |
| `headerFingerprint` | BinData(16) | * | Hash de los encabezados normalizados, para autodetectar la plantilla |
| `columns` | `{ date, amount?, debit?, credit?, reference?, description?, currency? }` | * | Nombre o índice de columna |
| `parse` | `{ dateFormat, decimalSep, thousandsSep, currencySymbols[], signMode }` | * | `signMode`: `signed` \| `debitCredit` \| `parenthesisNegative` |
| `defaultCurrency` | `GTQ`\|`USD` | * | |
| `version` | int | * | |

```json
{
  "_id": {"$oid": "6760a0000000000000000001"},
  "businessId": null, "scope": "system", "name": "Banco Industrial — CSV estado de cuenta",
  "source": "bank", "bankCode": "BI", "fileType": "csv", "headerRow": 6,
  "headerFingerprint": {"$binary": {"base64": "q8Zk3n0f...==", "subType": "00"}},
  "columns": { "date": "Fecha", "debit": "Débito", "credit": "Crédito", "reference": "No. Documento", "description": "Descripción" },
  "parse": { "dateFormat": "dd/MM/yyyy", "decimalSep": ".", "thousandsSep": ",", "currencySymbols": ["Q", "GTQ"], "signMode": "debitCredit" },
  "defaultCurrency": "GTQ", "version": 1
}
```

### 1.3 `periods`: período contable (mensual)

| Campo | Tipo | * | Nota |
|---|---|---|---|
| `businessId` | ObjectId | * | |
| `key` | string | * | `2026-12`, único por negocio |
| `startsAt` / `endsAt` | Date | * | UTC, `endsAt` exclusivo |
| `status` | `open`\|`closing`\|`closed` | * | Máquina de estados, ver §4 |
| `activeReconciliationId` | ObjectId \| null | | Corrida vigente (la que ve el tablero) |
| `carryover` | `{ toPeriodId, importId, count }` | | Se rellena al cerrar |
| `carriedIn` | `{ fromPeriodId, importId, count }` | | En el período destino |
| `closedAt` | Date | | |
| `writeSeq` | int | * | Contador "toque" para serializar escrituras con el cierre (§4.2) |
| `version` | int | * | Bloqueo optimista |

```json
{
  "_id": {"$oid": "6760a0000000000000000012"},
  "businessId": {"$oid": "6760a0000000000000000b01"},
  "key": "2026-12", "startsAt": {"$date": "2026-12-01T06:00:00Z"}, "endsAt": {"$date": "2027-01-01T06:00:00Z"},
  "status": "open", "activeReconciliationId": {"$oid": "6760a0000000000000000003"},
  "carriedIn": { "fromPeriodId": {"$oid": "6760a0000000000000000011"}, "importId": {"$oid": "6760a0000000000000000c11"}, "count": 37 },
  "writeSeq": 214, "version": 9
}
```

Los límites del período sí son instantes reales (medianoche de Guatemala = 06:00Z). Las fechas de calendario de las transacciones siguen P2.

### 1.4 `imports`: un archivo subido (o un arrastre)

| Campo | Tipo | * | Nota |
|---|---|---|---|
| `businessId` | ObjectId | * | |
| `periodId` | ObjectId | * | El usuario elige el período al subir |
| `kind` | `file`\|`carryover` | * | El arrastre de pendientes se modela como un import sintético (§4.3) |
| `source` | `bank`\|`sales` | * | |
| `templateId` | ObjectId | | |
| `templateSnapshot` | objeto | | Copia de `columns` + `parse` usada; reproducibilidad |
| `fileName` | string | | Saneado; nunca se usa como ruta |
| `fileHash` | BinData(16) | * (kind=file) | SHA-256 truncado del archivo completo |
| `sizeBytes` | int | | |
| `status` | `queued`\|`processing`\|`done`\|`failed` | * | |
| `jobId` | string | | BullMQ |
| `stats` | `{ rows, inserted, dupInFile, dupCrossImport, outOfPeriod, rejected }` | * | |
| `errorsSample[]` | `{ row, code, message }` | | **Máximo 50**: nunca un array sin límite (límite de 16 MB por documento) |
| `dateRange` | `{ minDay, maxDay }` | | |
| `currencies[]` | string | | |
| `failedReason` | string | | |
| `finishedAt` | Date | | |
| `expiresAt` | Date | | Solo si `failed` → TTL (§5) |

```json
{
  "_id": {"$oid": "6760a0000000000000000001"},
  "businessId": {"$oid": "6760a0000000000000000b01"},
  "periodId": {"$oid": "6760a0000000000000000012"},
  "kind": "file", "source": "bank",
  "templateId": {"$oid": "6760a0000000000000000001"},
  "fileName": "estado_BI_dic2026.csv",
  "fileHash": {"$binary": {"base64": "3JmQ0b9x...==", "subType": "00"}},
  "sizeBytes": 4182311, "status": "done", "jobId": "normalize:6760a00000000000000i0001",
  "stats": { "rows": 25012, "inserted": 25012, "dupInFile": 3, "dupCrossImport": 0, "outOfPeriod": 2, "rejected": 0 },
  "errorsSample": [], "dateRange": { "minDay": 20423, "maxDay": 20453 }, "currencies": ["GTQ"],
  "finishedAt": {"$date": "2026-12-15T17:02:11Z"}
}
```

### 1.5 `transactions`: filas normalizadas (la colección grande)

| Campo | Tipo | * | Nota |
|---|---|---|---|
| `businessId` | ObjectId | * | |
| `periodId` | ObjectId | * | Desnormalizado del import, para listados y purga |
| `importId` | ObjectId | * | |
| `source` | `bank`\|`sales` | * | |
| `rowNo` | int | * | Fila original en el archivo (soporte y export) |
| `date` | Date | * | Medianoche UTC del día local (P2) |
| `day` | int | * | Días desde la época: clave del bucket |
| `amountCents` | int | * | Con signo: + entra, − sale |
| `currency` | `GTQ`\|`USD` | * | |
| `refRaw` | string | | Referencia tal cual (máx. 120) |
| `refNorm` | string | | Minúsculas, sin tildes, sin espacios repetidos ni prefijos ruido |
| `refTokens` | string[] | | Tokens para token-set (máx. 10) |
| `description` | string | | Máx. 200 |
| `counterparty` | string | | Si la plantilla lo trae |
| `processorCode` | string | | Detectado por `refPatterns` |
| `contentHash` | BinData(16) | * | Hash del contenido normalizado (source, day, amount, currency, refNorm, description) |
| `rowHash` | BinData(16) | * | `H(contentHash ‖ n)`, donde n = ocurrencia n-ésima de ese contenido en el archivo |
| `dup` | `{ inFile: bool, ofTxId?: ObjectId }` | | Marca de duplicado (no se descarta) |
| `outOfPeriod` | bool | | Fecha fuera del rango del período → alerta |
| `carriedFromTxId` | ObjectId | | Solo en imports `carryover` |

```json
{
  "_id": {"$oid": "6760a0000000000000000001"},
  "businessId": {"$oid": "6760a0000000000000000b01"},
  "periodId": {"$oid": "6760a0000000000000000012"},
  "importId": {"$oid": "6760a0000000000000000001"},
  "source": "bank", "rowNo": 142,
  "date": {"$date": "2026-12-03T00:00:00Z"}, "day": 20425,
  "amountCents": 123450, "currency": "GTQ",
  "refRaw": "DEP. VN 004512 POS", "refNorm": "dep vn 004512 pos", "refTokens": ["dep", "vn", "004512", "pos"],
  "description": "DEPOSITO VISANET LOTE 004512", "processorCode": "VISANET",
  "contentHash": {"$binary": {"base64": "kP1x...==", "subType": "00"}},
  "rowHash": {"$binary": {"base64": "Zt9a...==", "subType": "00"}},
  "dup": { "inFile": false }, "outOfPeriod": false
}
```

**Por qué dos hashes:** dos ventas idénticas de Q50 el mismo día sin referencia son legítimas. Un índice único solo sobre el contenido las colapsaría y se perdería dinero. `rowHash` incluye el número de ocurrencia, de modo que es único y determinista (un reintento produce los mismos hashes), y `contentHash` sirve para *marcar* duplicados sin rechazarlos. El contador de ocurrencias es un `Map<contentHash, n>` en el worker: unos 3 MB para 50k filas.

**No se guarda la fila cruda completa.** Basta con `rowNo` + campos normalizados. Guardar `raw` duplicaría el tamaño y puede contener datos personales innecesarios.

### 1.6 `reconciliations`: una corrida del motor

| Campo | Tipo | * | Nota |
|---|---|---|---|
| `businessId`, `periodId` | ObjectId | * | |
| `runNo` | int | * | Correlativo por período |
| `status` | `queued`\|`running`\|`done`\|`failed`\|`superseded` | * | |
| `jobId` | string | | |
| `importIds[]` | ObjectId | * | Imports `done` del período al encolar (foto fija) |
| `settingsSnapshot` | objeto | * | Copia de `settings` |
| `seededFrom` | ObjectId | | Corrida anterior de la que se heredan decisiones manuales |
| `stats` | `{ bankCount, salesCount, matchedByPass: {exact, tolerance, commission, fuzzy, subset, manual}, autoMatchBps, alertsByType, durationMs, peakRssMb }` | | |
| `startedAt`, `finishedAt` | Date | | |
| `expiresAt` | Date | | Al pasar a `superseded`/`failed` (TTL, §5) |

```json
{
  "_id": {"$oid": "6760a0000000000000000003"},
  "businessId": {"$oid": "6760a0000000000000000b01"},
  "periodId": {"$oid": "6760a0000000000000000012"},
  "runNo": 3, "status": "done", "jobId": "match:6760a0000000000000000r03",
  "importIds": [{"$oid": "6760a0000000000000000001"}, {"$oid": "6760a0000000000000000002"}, {"$oid": "6760a0000000000000000c11"}],
  "settingsSnapshot": { "tolerance": { "amountCents": 100, "amountBps": 50, "days": 2 }, "fuzzy": { "minScore": 80 } },
  "seededFrom": {"$oid": "6760a0000000000000000002"},
  "stats": { "bankCount": 25012, "salesCount": 24988, "matchedByPass": { "exact": 18110, "tolerance": 1904, "commission": 1650, "fuzzy": 812, "subset": 231, "manual": 14 }, "autoMatchBps": 9081, "alertsByType": { "unreported_payment": 410, "unpaid_sale": 388, "amount_altered": 25, "date_out_of_range": 9, "duplicate": 6 }, "durationMs": 11840, "peakRssMb": 141 },
  "startedAt": {"$date": "2026-12-15T17:05:00Z"}, "finishedAt": {"$date": "2026-12-15T17:05:12Z"}
}
```

### 1.7 `matches`: parejas (1:1, 1:N, N:1)

| Campo | Tipo | * | Nota |
|---|---|---|---|
| `businessId`, `reconciliationId`, `periodId` | ObjectId | * | |
| `pairKey` | BinData(16) | * | `H(sort(bankTxIds) ‖ "|" ‖ sort(salesTxIds))`: idempotencia |
| `kind` | `1:1`\|`1:N`\|`N:1` | * | |
| `pass` | `exact`\|`tolerance`\|`commission`\|`fuzzy`\|`subset`\|`manual` | * | |
| `bankTxIds[]` / `salesTxIds[]` | ObjectId | * | Máximo 5 por lado (límite de subset-sum) |
| `bankAmountCents` / `salesAmountCents` / `diffCents` | int | * | Desnormalizados: la tabla no hace `$lookup` |
| `currency` | string | * | |
| `dayMin` / `dayDiff` | int | * | |
| `refBank` / `refSales` | string | | Primeras referencias, para mostrar sin `$lookup` |
| `score` | int 0–100 | * | |
| `breakdown` | `{ amount, date, reference, commission, alias }` cada uno `{ pts, max, note }` | * | Explicabilidad |
| `status` | `auto`\|`confirmed`\|`rejected` | * | |
| `reviewedAt` | Date | | |
| `inheritedFrom` | ObjectId | | Match de la corrida anterior del que se heredó la decisión manual |
| `version` | int | * | Bloqueo optimista en `PATCH` |

```json
{
  "_id": {"$oid": "6760a0000000000000000001"},
  "businessId": {"$oid": "6760a0000000000000000b01"},
  "reconciliationId": {"$oid": "6760a0000000000000000003"},
  "periodId": {"$oid": "6760a0000000000000000012"},
  "pairKey": {"$binary": {"base64": "a1B2...==", "subType": "00"}},
  "kind": "1:1", "pass": "commission",
  "bankTxIds": [{"$oid": "6760a0000000000000000001"}], "salesTxIds": [{"$oid": "6760a0000000000000000077"}],
  "bankAmountCents": 123450, "salesAmountCents": 127927, "diffCents": -4477, "currency": "GTQ",
  "dayMin": 20424, "dayDiff": 1, "refBank": "dep vn 004512 pos", "refSales": "fac 8812",
  "score": 86,
  "breakdown": {
    "amount": { "pts": 30, "max": 40, "note": "neto = bruto × (1 − 3.50 %) ± Q0.02" },
    "date": { "pts": 18, "max": 20, "note": "1 día de diferencia" },
    "reference": { "pts": 8, "max": 25, "note": "sin coincidencia de referencia" },
    "commission": { "pts": 15, "max": 15, "note": "procesador VISANET" },
    "alias": { "pts": 0, "max": 0, "note": "" }
  },
  "status": "auto", "version": 0
}
```

**Por qué desnormalizar montos y referencias:** la tabla de conciliados se pagina sobre `matches` sola. Un `$lookup` por página a `transactions` multiplicaría la latencia. Los datos copiados no cambian, porque las transacciones son inmutables (P5).

### 1.8 `alerts`

| Campo | Tipo | * | Nota |
|---|---|---|---|
| `businessId`, `reconciliationId`, `periodId` | ObjectId | * | |
| `alertKey` | BinData(16) | * | `H(type ‖ sort(txIds))`: idempotencia y herencia entre corridas |
| `type` | `unreported_payment`\|`unpaid_sale`\|`amount_altered`\|`date_out_of_range`\|`duplicate` | * | |
| `severity` | `low`\|`medium`\|`high`\|`critical` | * | |
| `severityRank` | int 1–4 | * | Para ordenar e indexar (los strings no ordenan bien) |
| `amountCents` | int | * | Monto absoluto afectado |
| `currency` | string | * | |
| `txIds[]` | ObjectId | * | |
| `matchId` | ObjectId | | Para `amount_altered` (pareja con diferencia) |
| `day` | int | * | |
| `reason` | `{ code, message, params }` | * | Motivo legible: requisito "cada alerta con su motivo" |
| `status` | `open`\|`resolved`\|`dismissed` | * | |
| `carried` | bool | | Viene de un período anterior |
| `resolvedAt` | Date | | |

```json
{
  "_id": {"$oid": "6760a0000000000000a00001"},
  "businessId": {"$oid": "6760a0000000000000000b01"},
  "reconciliationId": {"$oid": "6760a0000000000000000003"},
  "periodId": {"$oid": "6760a0000000000000000012"},
  "alertKey": {"$binary": {"base64": "Qz7c...==", "subType": "00"}},
  "type": "unreported_payment", "severity": "high", "severityRank": 3,
  "amountCents": 1500000, "currency": "GTQ",
  "txIds": [{"$oid": "6760a0000000000000000912"}], "day": 20431,
  "reason": { "code": "NO_SALE_MATCH", "message": "Depósito de Q15,000.00 del 09/12/2026 sin venta registrada en ±3 días", "params": { "windowDays": 3 } },
  "status": "open", "carried": false
}
```

**Los pendientes son alertas.** Toda transacción sin pareja genera `unreported_payment` (banco) o `unpaid_sale` (ventas). Así la pestaña "pendientes" y el arrastre al cerrar se resuelven con una consulta indexada sobre `alerts`, sin marcar 50k transacciones.

### 1.9 `aliases`: aprendizaje desde la revisión manual

| Campo | Tipo | * | Nota |
|---|---|---|---|
| `businessId` | ObjectId | * | |
| `kind` | `reference`\|`counterparty` | * | |
| `a` / `b` | string | * | Par normalizado **ordenado** (`a < b`): el alias es simétrico, se guarda una sola vez |
| `hits` | int | * | Veces confirmado (sube la confianza) |
| `rejections` | int | * | Veces rechazado |
| `fromMatchId` | ObjectId | | Origen |
| `lastUsedAt` | Date | | |

```json
{
  "_id": {"$oid": "6760a0000000000000000001"},
  "businessId": {"$oid": "6760a0000000000000000b01"},
  "kind": "reference", "a": "distribuidora el sol", "b": "dist sol sa",
  "hits": 4, "rejections": 0, "fromMatchId": {"$oid": "6760a0000000000000000321"},
  "lastUsedAt": {"$date": "2026-12-15T17:30:00Z"}
}
```

Al confirmar se hace `upsert` con `$inc: { hits: 1 }`: dos confirmaciones simultáneas no crean duplicados gracias al índice único.

---

## 2. Índices

Regla: **cada índice existe por una consulta concreta**. Se sigue la regla **ESR** (Equality → Sort → Range): primero los campos de igualdad, luego el de orden y al final los de rango. Así Mongo no necesita una etapa `SORT` en memoria (que falla al pasar de 100 MB) y examina solo lo que devuelve.

### 2.1 Tabla de índices

| Colección | Índice | Opciones | Consulta que lo justifica |
|---|---|---|---|
| settings | `{businessId:1}` | unique | Cargar configuración |
| templates | `{businessId:1, name:1}` | unique | CRUD; impide nombres repetidos |
| templates | `{businessId:1, source:1, headerFingerprint:1}` | | Autodetectar plantilla al subir (se consulta con `businessId ∈ [id, null]`) |
| periods | `{businessId:1, key:1}` | unique | Resolver el período por mes; impide dos "2026-12" |
| imports | `{businessId:1, fileHash:1}` | unique, `partialFilterExpression: {kind:"file", status:{$in:["queued","processing","done"]}}` | **Archivo duplicado**: la inserción del import falla con `E11000` → HTTP 409. Atómico, sin "consultar y luego insertar". Los `failed` no bloquean el reintento (`$in` en índices parciales requiere Mongo ≥ 6.0; usamos 7). |
| imports | `{businessId:1, periodId:1, status:1, createdAt:-1}` | | Listar imports del período; tomar los `done` al encolar la conciliación |
| imports | `{expiresAt:1}` | TTL `expireAfterSeconds:0` | Purga de imports fallidos |
| transactions | `{importId:1, rowHash:1}` | **unique** | **Hash de fila por import**: idempotencia del worker `normalize` y del arrastre |
| transactions | `{importId:1, day:1}` | | **Carga del matcher**: `find({importId:{$in:[...]}})` por import, ordenado por día → buckets construidos en streaming. También vista previa paginada de un import. |
| transactions | `{businessId:1, source:1, contentHash:1}` | | **Duplicado entre imports**: por lote de 1000, `find({businessId, source, contentHash:{$in: hashesDelLote}})` |
| transactions | `{businessId:1, periodId:1}` | | Purga por período (§5); exports |
| reconciliations | `{businessId:1, periodId:1, runNo:-1}` | unique | Última corrida; correlativo |
| reconciliations | `{businessId:1, periodId:1}` | unique, `partialFilterExpression: {status:{$in:["queued","running"]}}` | **Una sola corrida activa por período**: el segundo `POST /reconciliations` simultáneo falla con `E11000` → 409 |
| reconciliations | `{expiresAt:1}` | TTL 0 | Corridas reemplazadas o fallidas |
| matches | `{reconciliationId:1, pairKey:1}` | unique | Idempotencia del job `match` |
| matches | `{businessId:1, reconciliationId:1, status:1, score:1, _id:1}` | | **Tabla paginada** de conciliados filtrada por estado, de menor score a mayor (revisar primero lo dudoso), cursor `(score, _id)` |
| matches | `{reconciliationId:1, bankTxIds:1}` | multikey | Re-emparejar: encontrar el match que contiene una transacción |
| matches | `{reconciliationId:1, salesTxIds:1}` | multikey | Ídem, lado ventas |
| matches | `{expiresAt:1}` | TTL 0 | Hijos de corridas reemplazadas |
| alerts | `{reconciliationId:1, alertKey:1}` | unique | Idempotencia |
| alerts | `{businessId:1, reconciliationId:1, status:1, type:1, severityRank:-1, _id:-1}` | | **Filtro por tipo** (+ severidad como igualdad o rango) ordenado por severidad, cursor |
| alerts | `{businessId:1, reconciliationId:1, status:1, severityRank:-1, _id:-1}` | | **Sin filtro de tipo**: "todas las abiertas, las graves primero". También sirve para el arrastre (`status:"open"`) |
| alerts | `{expiresAt:1}` | TTL 0 | Hijos de corridas reemplazadas |
| aliases | `{businessId:1, kind:1, a:1, b:1}` | unique | Upsert al confirmar; **búsqueda por prefijo** `a: /^dist/` (regex anclado y sensible a mayúsculas = recorrido de rango en el índice) |
| aliases | `{businessId:1, kind:1, b:1}` | | Búsqueda por prefijo en el otro lado del par |

**Total en `transactions`: 4 índices + `_id`.** Es deliberadamente poco: cada índice extra encarece cada `insertMany` de la colección grande.

**Por qué no hay índice por monto/fecha para el matching:** los buckets por `(currency, amountCents)` y por `(currency, day)` se arman **en memoria del worker** a partir de una sola lectura secuencial. Consultar Mongo por cada candidato serían 50k idas y vueltas; una lectura plana de ~50k documentos proyectados tarda menos de 1 s. Para el matcher, el índice útil es el que hace barata esa lectura (`{importId, day}`).

**Por qué no hay `{reconciliationId}` sueltos:** los índices compuestos con `businessId, reconciliationId` como prefijo ya sirven para cualquier consulta que filtre por ese prefijo.

### 2.2 Paginación por cursor (no `skip`)

`skip(N)` recorre y descarta N entradas: la página 400 cuesta 400 veces más que la primera. Con cursor, cada página cuesta lo mismo.

```js
// matches, orden (score asc, _id asc). El cursor es opaco: base64("86:6760a...m00001")
filter = {
  businessId, reconciliationId, status: "auto",
  $or: [ { score: { $gt: lastScore } }, { score: lastScore, _id: { $gt: lastId } } ]
}
sort  = { score: 1, _id: 1 };  limit = 101  // 100 + 1 para saber si hay página siguiente
```

Los conteos del tablero (KPIs) **no** se calculan con `countDocuments` en cada página: salen de `reconciliations.stats`, que el worker escribe al terminar, y se ajustan con `$inc` en cada `PATCH`.

### 2.3 Cómo medir (obligatorio en F1 y F3)

- `explain("executionStats")` de cada consulta de la tabla: debe mostrar `IXSCAN`, **sin etapa `SORT`**, y `totalDocsExamined ≈ nReturned`.
- `db.transactions.stats().indexSizes` tras cargar 50k filas, para validar §5.
- `autoIndex: false` en producción. Los índices se crean con un script de migración versionado (`npm run db:indexes`) y no al arrancar la app: así se evita bloquear el arranque y quedan registrados.

---

## 3. Escritura masiva y RAM acotada

### 3.1 Normalización (worker `normalize`)

```
stream (csv-parse | exceljs WorkbookReader)
  → parse + zod por fila
  → acumular en lote de 1000
  → [await] dedupe entre imports: 1 find por lote (contentHash $in)
  → [await] Transaction.insertMany(lote, { ordered: false, lean: true })
  → progreso al job cada lote; stats al import cada 10 lotes
```

- **`for await` sobre el stream = contrapresión natural:** el parser no lee más filas mientras se espera la inserción. Memoria ≈ 1 lote (~1 MB) + el `Map` de ocurrencias.
- **`ordered: false`:** el servidor inserta todo lo válido aunque falle una fila y procesa el lote en paralelo internamente. Se captura `MongoBulkWriteError`: los errores `11000` (fila ya insertada en un intento previo) se cuentan como éxito idempotente; cualquier otro código hace fallar el job.
- **`lean: true`** en `insertMany` de mongoose omite la hidratación y la validación de documento, que ya hizo zod. Es el mayor ahorro de CPU y RAM de la ingesta.
- **Lote de 1000:** 1000 × ~450 B ≈ 450 KB por comando, lejos del límite de 48 MB por mensaje. Con 50k filas son 50 idas y vueltas. Lotes mayores apenas mejoran y suben el pico de RAM; menores multiplican la latencia de red.
- **Archivo crudo:** el hash del archivo se calcula al vuelo durante la subida (stream → `crypto.createHash`) y el import se inserta *antes* de encolar (el índice único detecta el duplicado). El worker borra el archivo en `finally`, tanto si tiene éxito como si falla.

### 3.2 Matching (worker `match`)

```js
Transaction.find(
  { importId: { $in: reconciliation.importIds } },
  { _id: 1, source: 1, day: 1, amountCents: 1, currency: 1, refNorm: 1, refTokens: 1, processorCode: 1, dup: 1 }
).sort({ importId: 1, day: 1 }).lean().cursor({ batchSize: 2000 })
```

- **Proyección mínima + `lean` + cursor:** se trae solo lo que usa el algoritmo. Se guardan en estructuras compactas (por ejemplo `Float64Array` para montos y `Int32Array` para días, indexadas por posición, y `string[]` para referencias). Unos 50k × ~150 B ≈ 8–15 MB, bien por debajo del presupuesto.
- **`batchSize: 2000`:** limita lo que el driver tiene en memoria por cada `getMore`.
- **El matcher corre en un proceso distinto del API** (BullMQ worker): el límite de 200 MB del API no se ve afectado por el pico del matching. Igual se mide `peakRssMb` del worker y se guarda en `stats`.
- **Escritura de resultados:** `bulkWrite` con operaciones `insertOne` en trozos de 1000, `ordered: false`, para `matches` y `alerts`. Se escriben al terminar cada pasada (no al final de todo), para que la RAM no acumule todas las parejas. Los `E11000` sobre `pairKey`/`alertKey` se ignoran (reintento idempotente). Las decisiones manuales heredadas (§4.4) entran en el mismo flujo.
- **Al terminar:** una sola actualización de `reconciliations` (stats + `done`) y el cambio de `periods.activeReconciliationId` (§4.4).

### 3.3 Write concern y read concern

| Operación | Write concern | Por qué |
|---|---|---|
| Por defecto (todo) | `{ w: "majority", j: true }` | En el replica set de un nodo cuesta lo mismo que `w:1` + journal y no cambia cuando se añadan secundarios. Un lote confirmado sobrevive a un reinicio. |
| Nunca | `w: 0` | Sin confirmación no hay forma de saber qué lotes reintentar: rompe la idempotencia. |
| Lecturas del matcher | `readConcern: "local"` | Los imports `done` son inmutables; no hace falta `majority` ni `snapshot`. |
| Transacciones de §4.2 | `readConcern: "snapshot"`, `w: "majority"` | Valores por defecto recomendados para transacciones. |

Pool de conexiones: `maxPoolSize` 10 en el API y 5 en cada worker. La ingesta es secuencial por job; más conexiones no aceleran nada.

---

## 4. Consistencia

### 4.1 Máquina de estados del período

```
open ──(close: fence)──▶ closing ──(arrastre terminado)──▶ closed
```

- Toda escritura de negocio sobre un período (subir import, conciliar, `PATCH` de match o alerta, crear alias desde una revisión) exige `status: "open"`.
- `closed` es terminal en v1: no hay reapertura (evita recalcular arrastres en cadena). Si se necesita en el futuro, se modelará como `reopen` explícito que invalide el arrastre del período siguiente.

### 4.2 Evitar ediciones concurrentes con el cierre

**Problema:** un `PATCH /matches/:id` lee "período abierto", el cierre ocurre y luego el `PATCH` escribe sobre un período ya cerrado.

**Solución: "tocar al padre" dentro de una transacción multidocumento.** Toda escritura de revisión hace, en la misma transacción:

```js
session.withTransaction(async () => {
  const p = await Period.updateOne(
    { _id: periodId, businessId, status: "open" },
    { $inc: { writeSeq: 1 } }, { session });
  if (p.matchedCount === 0) throw new PeriodClosedError();          // → 409
  const m = await Match.updateOne(
    { _id: matchId, businessId, version: clientVersion },
    { $set: { status: "confirmed", reviewedAt: now }, $inc: { version: 1 } }, { session });
  if (m.matchedCount === 0) throw new StaleVersionError();          // → 409, recargar
  // + upsert de alias, + $inc de stats en reconciliations
});
```

- El primer paso del cierre (`open → closing`) también escribe el documento del período. Dos transacciones que escriben el mismo documento chocan (`WriteConflict`, que `withTransaction` reintenta), así que el `PATCH` y el cierre quedan **serializados**: o el `PATCH` entra antes del cierre o ve `closing` y falla. No existe ningún intervalo intermedio.
- **Versionado optimista en `matches`** (`version`): dos personas revisando la misma pareja no se pisan; la segunda recibe 409 y recarga. Es más barato que bloquear y basta para revisión humana.
- Las transacciones se reservan para escrituras pequeñas (≤ unos 10 documentos). **No** se usan para la ingesta ni para el arrastre: una transacción con miles de documentos retiene caché y oplog, y se aborta a los 60 s por defecto.

### 4.3 Cierre y arrastre de pendientes (sin transacción gigante)

1. **Fence:** `Period.findOneAndUpdate({_id, status:"open", version:v}, {$set:{status:"closing"}, $inc:{version:1}})`. Si no hay corrida `done` activa o hay una `running`, se rechaza antes.
2. **Período destino:** `upsert` de `periods {businessId, key:"2027-01"}` (el índice único evita duplicados).
3. **Import sintético:** `upsert` de `imports {kind:"carryover", periodId: destino, source}`, uno por fuente.
4. **Copia en lotes:** cursor sobre `alerts {reconciliationId: activa, status:"open", type ∈ [unreported_payment, unpaid_sale]}` → lee las transacciones referidas → `insertMany` en el import de arrastre con `rowHash = H(txIdOriginal)` y `carriedFromTxId`, `ordered:false`. **Idempotente**: si el proceso muere, el job se reanuda desde `closing` y los `E11000` descartan lo ya copiado.
5. **Fin:** `status:"closed"`, `closedAt`, `carryover.count`; en el destino, `carriedIn`. El import de arrastre pasa a `done`.

El período cerrado queda **intacto** (se copia, no se mueve): sus reportes y exports siguen siendo reproducibles. La alerta del período siguiente lleva `carried: true` y el motivo original.

### 4.4 Re-ejecutar una conciliación (idempotencia)

- **Cada ejecución es una corrida nueva** (`runNo` + 1) con sus propios `matches`/`alerts`. No se borra ni se edita la anterior mientras corre la nueva: el tablero sigue mostrando la vigente.
- **Una sola corrida activa por período:** garantizado por el índice único parcial (§2.1).
- **Reintento de un job:** `pairKey`/`alertKey` únicos por corrida → el reintento no duplica.
- **Las decisiones humanas sobreviven:** al empezar, la corrida nueva lee de la anterior (`seededFrom`) los matches `confirmed` y `rejected`.
  - `confirmed` cuyas transacciones siguen existiendo → se insertan primero (`pass: "manual"`, `inheritedFrom`) y sus transacciones salen del pool.
  - `rejected` → se convierten en restricción negativa: el motor no vuelve a proponer esa `pairKey`.
  - Las alertas `dismissed` se heredan por `alertKey`.
- **Publicación atómica:** al terminar, `Period.updateOne({_id, status:"open"}, {$set:{activeReconciliationId: nueva}})` y la anterior pasa a `superseded` con `expiresAt = now + 7 d`. Sus hijos reciben `expiresAt` con un `updateMany` por `reconciliationId` y el TTL los limpia sin bloquear. Si el período ya no está `open`, la corrida nueva queda `superseded` sin publicarse.

---

## 5. Retención y tamaño

### 5.1 Datos temporales

| Dato | Mecanismo | Plazo |
|---|---|---|
| Archivo crudo subido | Disco, no Mongo. `unlink` en `finally` del worker + barrido horario del directorio de multer (archivos > 2 h) | Minutos |
| Imports `failed` (+ sus transacciones parciales) | `expiresAt` + TTL para el import; el worker hace `deleteMany({importId})` de las transacciones al fallar, y un barrido diario elimina huérfanas por seguridad | 7 días |
| Corridas `superseded`/`failed` y sus `matches`/`alerts` | `expiresAt` + TTL | 7 días |
| Jobs BullMQ en Redis | `removeOnComplete: { age: 86400 }`, `removeOnFail: { age: 604800 }` | 1 / 7 días |

**Por qué TTL solo para lo temporal:** el monitor TTL corre cada 60 s y borra documento a documento. Va bien para limpiezas pequeñas y continuas, pero no para dar de baja un año de datos de golpe.

**Datos de negocio (períodos cerrados):** se conservan **12 meses**. Después, un job mensual de purga exporta el período (xlsx + JSON gzip) y borra con `deleteMany({businessId, periodId})` en este orden: `alerts`, `matches`, `reconciliations`, `transactions`, `imports` y por último el período. Así se borra por período de forma consistente y se puede auditar. El plazo exacto lo debe confirmar el negocio (puede haber obligaciones fiscales de conservar más tiempo).

### 5.2 Tamaño estimado (50k filas/mes, 12 meses)

Supuesto: 50k filas/mes en total (≈25k de banco + 25k de ventas), ~90 % emparejado, ~5 % alertas.

| Colección | Docs/mes | Bytes/doc (BSON) | Datos/mes | Índices/mes | 12 meses (datos + índices, sin comprimir) |
|---|---|---|---|---|---|
| transactions | 50 000 | ~450 | 22 MB | ~9 MB (5 índices) | ~370 MB |
| matches (corrida vigente) | ~22 000 | ~650 | 14 MB | ~5 MB | ~230 MB |
| alerts | ~2 500 | ~400 | 1 MB | ~0.5 MB | ~18 MB |
| imports, reconciliations, periods, aliases, templates, settings | < 100 | — | < 0.5 MB | — | < 10 MB |
| **Total** | | | | | **~630 MB lógicos → ~250–350 MB en disco** |

- WiredTiger comprime los datos con snappy (2–3 veces) y los índices con prefijos, de ahí el rango en disco.
- Corridas reemplazadas: sobrecarga temporal de ~20 MB por re-ejecución durante 7 días.
- **Conjunto de trabajo:** el período activo (~30 MB de datos + índices) cabe holgado en caché. Fijar `--wiredTigerCacheSizeGB 0.5` en docker-compose para que Mongo no reclame el 50 % de la RAM del host.
- Si el volumen real fuera de 50k filas **por fuente**, todo se multiplica por 2 (~0.6–0.7 GB en disco al año). Sigue siendo pequeño para Mongo: no hace falta particionar ni crear colecciones por mes.

---

## 6. Preparación para multi-cliente (sin implementar tenancy)

**Qué se hace ya en v1:**

1. `businessId` obligatorio en **todos** los documentos (salvo las plantillas de sistema, con `null`).
2. `businessId` es el **primer campo de todos los índices de consulta**, y los únicos se definen *por negocio* (`fileHash`, `periods.key`, `aliases`, `templates.name`). Dos clientes podrán subir el mismo archivo o tener el mismo mes sin chocar.
3. **Todas las consultas filtran por `businessId`**, incluidas las que ya llevan `reconciliationId` o `_id`. En v1 el valor sale de una constante de configuración (`DEFAULT_BUSINESS_ID`, sembrada en F0) y se inyecta en `req.ctx.businessId` mediante un middleware.
4. Los repositorios reciben `businessId` como parámetro explícito; ningún servicio llama a `Model.find` directamente.

**Qué queda para después (no se implementa ahora):** colección `businesses` y usuarios, auth con `businessId` en el token, plugin de mongoose que rechace consultas sin `businessId`, cuotas por negocio en BullMQ (colas o `groupId` por tenant) y, si algún día hiciera falta, sharding con clave `{businessId: 1, _id: 1}`. Los índices ya están preparados para esa clave.

**Por qué ahora y no después:** añadir un campo y reconstruir índices sobre millones de documentos en producción exige una migración con doble escritura y tiempo de inactividad o de reindexado. Hoy cuesta 12 bytes por documento y una línea por consulta. Además, filtrar siempre por `businessId` es la base del aislamiento de datos (la defensa contra IDOR que revisará `security-auditor`).

---

## 7. Resumen reutilizable (patrón para otros proyectos)

1. Dinero en enteros (centavos y puntos básicos); fechas de calendario como medianoche UTC + entero de día.
2. Datos importados inmutables; el estado derivado vive en colecciones hijas por "corrida" que se pueden descartar.
3. Idempotencia = clave determinista + índice único + `ordered:false` que ignora `E11000`.
4. Unicidad de negocio garantizada con índices únicos (también parciales) en vez de "consultar y luego insertar".
5. Ingesta: stream + lotes de 1000 + `lean` + contrapresión con `for await`.
6. Procesamiento: una lectura con proyección mínima, cursor y `batchSize`; estructuras compactas en memoria; escrituras por lotes.
7. Concurrencia: versionado optimista para la edición humana; "tocar al padre" en una transacción corta para fences; operaciones grandes reanudables por estados, no transacciones gigantes.
8. Índices ESR, paginación por cursor, KPIs precalculados; todo verificado con `explain`.
9. TTL para lo temporal; purga explícita por período para los datos de negocio.
10. Clave de tenant desde el día 1 en documentos, índices y consultas.

## 8. Impacto en `docs/PLAN.md` (para aplicar al implementar)

- F0: mongo como replica set de un nodo (`--replSet rs0` + healthcheck que ejecute `rs.initiate`), `--wiredTigerCacheSizeGB 0.5`, sembrar `DEFAULT_BUSINESS_ID` y `settings`, script `npm run db:indexes` con `autoIndex:false`.
- F1: `rowHash` con ocurrencia + `contentHash`; import ligado a período; borrar el archivo crudo en `finally` y barrido horario.
- F3: escribir resultados por pasada; heredar decisiones manuales de `seededFrom`; publicación atómica de la corrida.
- F4: `PATCH` con transacción + `version`; el cierre como job reanudable `open → closing → closed`.
