# 03 — Motor de normalización y matching (diseño detallado)

> Estado: diseño previo a la F3. No hay código de producción todavía.
> Base: `docs/superpowers/specs/2026-12-15-cuadreflow-design.md`.
> Objetivo de la F3: 50k vs 50k filas en menos de 30 s, ≥ 85 % de auto-conciliación en datos demo, 100 % de los errores sembrados alertados y cada decisión explicable.

Este documento fija **qué** hace el motor y **por qué**. Cada sección cierra con un bloque "Por qué", pensado para reutilizarlo en otros proyectos de conciliación (inventarios, facturas contra pagos, nómina contra banco).

---

## 0. Principios que guían todo el diseño

1. **Normalizar una vez, comparar muchas.** Todo lo costoso (parseo de fechas, limpieza de referencias, extracción de tokens) ocurre en el worker `normalize` y se guarda en `transactions`. El worker `match` solo compara enteros y strings ya limpios.
2. **Enteros en todas partes.** El monto se guarda en centavos (`amountCents`, entero) y la fecha como número de día (`day` = días desde 1970-01-01). Nunca hay `float` ni objetos `Date` en el bucle caliente.
3. **De lo más seguro a lo más dudoso.** Las pasadas van ordenadas por confianza: lo que empareja una pasada temprana sale del juego antes de que una pasada laxa pueda emparejarlo mal.
4. **Determinismo.** La misma entrada produce exactamente la misma salida (orden estable y desempates explícitos). Sin esto, los tests de precisión no son reproducibles y el usuario no confía en el resultado.
5. **Explicabilidad.** Cada match lleva su `breakdown` y cada alerta su `motivo` con los números concretos. Una conciliación que no se puede explicar a un contador no se vende.

---

## 1. Normalización

Salida del normalizador por fila (campos que se guardan en `transactions`):

| Campo | Tipo | Ejemplo | Uso |
|---|---|---|---|
| `source` | `'bank' \| 'sales'` | `bank` | lado del cruce |
| `rowKey` | string | `bank:imp42:000123` | id estable (archivo + número de fila), sirve al ground truth del demo |
| `day` | int | `20802` | días desde 1970-01-01 (fecha calendario, sin zona horaria) |
| `amountCents` | int | `123450` | con signo: positivo = dinero que entra al comercio |
| `currency` | string | `GTQ` | v1 solo cruza misma moneda |
| `refRaw` | string | `DEP. TRF 000452311 DISTRIB. EL SOL` | se muestra al usuario |
| `refText` | string | `DISTRIB EL SOL` | texto limpio sin ruido ni números |
| `refNums` | string[] | `['452311']` | boletas, autorizaciones, últimos 4 dígitos |
| `channel` | `'cash'\|'card'\|'transfer'\|'check'\|'unknown'` | `card` | decide si aplica comisión |
| `processor` | string \| null | `VISANET` | procesador POS detectado |
| `rowHash` | string | sha1 | detección de duplicados |

### 1.1 Fechas

Orden de intento (el primero que valida gana; la plantilla puede forzar uno):

| Entrada | Regla |
|---|---|
| Celda Excel tipo fecha (`exceljs` devuelve `Date`) | tomar `getUTCFullYear/Month/Date`. exceljs construye la fecha en UTC; leer componentes locales la desplaza un día en Guatemala (UTC−6). |
| Número en celda (serial Excel) | `day = serial − 25569` (sistema 1900). Si el libro usa el sistema 1904 (`workbook.properties.date1904`), `day = serial − 24107`. Seriales < 61 se corrigen +1 por el bug del 29-feb-1900 de Lotus. Rango válido: 1990–2100; fuera de rango = no es fecha. Si trae fracción (hora), se trunca. |
| `dd/mm/aaaa`, `dd-mm-aaaa`, `dd.mm.aaaa`, `d/m/aa` | regex `^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2}\|\d{4})$`. Año de 2 dígitos: `< 70 → 20aa`, si no `19aa`. |
| `dd-mmm-aa` / `dd mmm aaaa` en español | mapa de meses sin tildes y en mayúsculas: `ENE FEB MAR ABR MAY JUN JUL AGO SEP SET OCT NOV DIC` (+ nombres completos y abreviaturas en inglés `JAN APR AUG DEC`, porque algunos bancos exportan con el locale del servidor). `SET` y `SEP` = septiembre. Se quita el punto final (`dic.`). |
| `aaaa-mm-dd` (ISO, a veces con hora) | se toma solo la parte de fecha. |

**Ambigüedad dd/mm vs mm/dd.** Por defecto GT = `dd/mm`. Al aplicar una plantilla nueva se analiza una muestra de 500 filas: si algún primer componente es > 12 se confirma `dd/mm`; si algún segundo componente es > 12 y ningún primero lo es, se propone `mm/dd` al usuario en el mapeo (no se decide en silencio). La elección queda guardada en la plantilla.

**Validación:** fecha imposible (31/02) = error de fila, no se "corrige". Fecha fuera del período de la conciliación = se importa igual y luego genera alerta `fecha_fuera_de_rango` si empareja.

**Por qué**
- Guardar `day` como entero evita toda la clase de bugs de zona horaria (medianoche UTC que cae el día anterior en GT) y vuelve la ventana de días una resta.
- Leer la fecha de Excel en UTC es el error más común con exceljs y SheetJS; se documenta aquí para no repetirlo.
- La ambigüedad dd/mm se resuelve con datos y con el usuario, nunca por adivinanza: un error ahí produce conciliaciones falsas sin ningún síntoma visible.

### 1.2 Montos

Algoritmo `parseAmountCents(raw, locale)` sobre strings (si la celda ya es número de Excel: `Math.round(n * 100)`, válido porque los montos tienen ≤ 2 decimales y `n*100` queda muy por debajo de 2^53):

1. Quitar espacios, NBSP (` `), símbolos de moneda y códigos: `Q`, `GTQ`, `$`, `USD`, `US$`.
2. Detectar signo negativo: paréntesis `(1,234.50)`, `-` al inicio o al final (`1234.50-`), sufijos `CR`/`DB` (cuando la plantilla los declara; `DB` = negativo en extracto bancario).
3. Separador decimal:
   - Si aparecen `.` y `,`, el **último** que aparece es el decimal (`1.234,50` → coma decimal; `1,234.50` → punto decimal).
   - Si solo aparece uno, una vez, seguido de 1–2 dígitos → decimal (`1234,5`).
   - Si solo aparece uno seguido de exactamente 3 dígitos (`1,234` o `1.234`) → ambiguo; se resuelve con `locale` de la plantilla (GT por defecto: `.` decimal, `,` miles → `1,234` = 1234.00).
   - Si aparece varias veces → separador de miles.
4. Convertir a centavos **con operaciones de string**: parte entera × 100 + decimales rellenados a 2 dígitos. Más de 2 decimales → redondeo half-even y aviso en la fila.
5. Validar `|amountCents| ≤ 10^13` (Q100 000 millones); si no, error de fila.

**Columnas débito/crédito separadas:** `amountCents = crédito − débito`. Si ambas traen valor en la misma fila → error de fila (no se suma en silencio). Si la plantilla tiene una sola columna "Monto" + columna "Tipo" (`D`/`C`, `Débito`/`Crédito`), el tipo pone el signo.

**Convención de signo única:** positivo = dinero que entra al comercio. Banco: abono/crédito positivo, cargo negativo. Ventas: venta positiva, devolución/anulación negativa. El matcher solo cruza **mismo signo**.

**Por qué**
- `parseFloat("1,234.50") * 100` da errores de redondeo (`1.15 * 100 = 114.99999999999999`) y no soporta coma decimal. Hacerlo con strings es exacto.
- "El último separador es el decimal" resuelve el 95 % de los casos sin configuración; el caso ambiguo de 3 dígitos se delega a la plantilla porque no se puede deducir de una sola celda.
- Una convención de signo única evita que cada pasada tenga que preguntar "¿de qué lado viene?".

### 1.3 Referencias

Pipeline `normalizeRef(raw, noiseList)`:

1. `NFD` + quitar diacríticos (`/\p{M}/gu`), `toUpperCase()`. (`Depósito Pérez` → `DEPOSITO PEREZ`.)
2. Sustituir todo lo que no sea `[A-Z0-9]` por espacio; colapsar espacios.
3. Tokenizar por espacio.
4. **Tokens numéricos** (`^\d+$`): con ≥ 4 dígitos se guardan en `refNums` sin ceros a la izquierda (`000452311` → `452311`). Con < 4 dígitos se descartan (son ruido: número de agencia, sucursal). Tokens alfanuméricos con ≥ 4 dígitos (`AUT452311`, `BOL12345`) → se separa el prefijo (`AUT`) y el número va a `refNums`.
5. **Ruido bancario**: se eliminan los tokens de la lista `settings.referenceNoise` (configurable, valor inicial):
   `DEP DEPOSITO DEPOSITOS TRF TRANSF TRANSFERENCIA TRANSFER POS ACH ABONO ACREDITAMIENTO CR DB NC ND PAGO PAGOS REF REFERENCIA NO NUM NUMERO BOLETA BOL AUT AUTORIZACION BI BANCA VIRTUAL ELECTRONICA EN LINEA MOVIL APP AGENCIA AG CAJA VENTANILLA CHEQUE CHQ SA S A LTDA DE DEL LA EL LOS LAS Y`.
   Las palabras de procesador (`VISANET`, `NEONET`, `BAC`, `CREDOMATIC`, `VISA`, `MC`) **no** se tiran: se usan para fijar `processor` y `channel = card`, y luego se quitan de `refText`.
6. `refText` = tokens restantes en su orden original, unidos por espacio. Se guarda también `refSig` = tokens únicos ordenados (firma para alias, ver §4.3).

Ejemplo: `"DEP. TRF No.000452311 Distrib. El Sol, S.A."` → `refText = "DISTRIB SOL"`, `refNums = ["452311"]`, `refSig = "DISTRIB SOL"`.

**Hash de fila para duplicados:** `rowHash = sha1(source | cuenta | day | amountCents | refText | refNums.join(','))`. No incluye el número de fila (si lo incluyera, dos filas idénticas tendrían hash distinto). Dos filas con el mismo `rowHash` en el mismo import o en imports distintos del período → candidato a `duplicado` (ver §7). El hash de archivo (sha256 del archivo crudo) rechaza la subida repetida antes de procesar.

**Por qué**
- Separar números de texto es la decisión más rentable del motor: una boleta o autorización compartida identifica la pareja casi con certeza (señal fuerte y barata de indexar), mientras que el texto ("DISTRIB EL SOL" vs "DISTRIBUIDORA EL SOL SA") necesita fuzzy. Mezclarlos en un solo string arruina ambas señales.
- Los artículos y sufijos societarios (`EL`, `SA`) inflan la similitud entre referencias que no tienen nada que ver; quitarlos sube la precisión del fuzzy.
- La lista de ruido vive en `settings` porque cada banco tiene su jerga y el usuario la ajustará.

---

## 2. Pipeline de pasadas

### 2.1 Proyección en memoria

El worker `match` lee solo los campos necesarios (cursor con `.lean()`, `batchSize(5000)`, proyección) y llena estructuras **struct-of-arrays** por lado:

```
ids:        string[]        // ObjectId como hex
day:        Int32Array
amount:     Float64Array    // centavos; Float64 representa enteros exactos hasta 2^53
channel:    Uint8Array
processor:  Uint8Array      // índice en settings.processors (0 = ninguno)
refText:    string[]
refNums:    (string[] | null)[]
state:      Uint8Array      // 0 libre, 1 emparejado, 2 bloqueado (período cerrado / duplicado)
```

Memoria estimada para 50k + 50k: ~100k × (≈150 B de strings + 30 B de arrays) ≈ **20–30 MB**. Corre en el proceso del worker, no en el API, así que no compite con el límite de 200 MB del API.

### 2.2 Índices

| Índice | Estructura | Para qué pasada |
|---|---|---|
| `byAmount` | `Map<amountCents, int[]>` de ventas libres, cada lista ordenada por `day` | P1 exacta |
| `byDaySorted` | por cada `day`: índices ordenados por `amount` (array de Int32) | P2 tolerancia, P3 comisión, P5 subset-sum (búsqueda binaria de rango) |
| `byNum` | `Map<refNum, int[]>` (ventas) | P1 y P4 (bloqueo por boleta/autorización) |
| `byToken` | `Map<token, int[]>` solo para tokens con frecuencia de documento ≤ 50 | P4 fuzzy (generación de candidatos) |
| `cardByProcessorDay` | `Map<processor:day, int[]>` de ventas con tarjeta | P3b lote diario |

Los índices se construyen una vez (O(n log n)) y los ítems emparejados no se borran de ellos: se saltan consultando `state[i]`. Borrar de arrays sería O(n) por borrado.

### 2.3 Ventana de fechas (asimétrica)

`lag = bank.day − sale.day`. Se acepta `lagMin ≤ lag ≤ lagMax` con defaults `lagMin = −1`, `lagMax = 3` para efectivo/transferencia y `lagMax = processor.settlementDaysMax` (p. ej. 5) para tarjeta. Si la ventana cruza sábado/domingo se amplía `lagMax` en 2 (feriados GT opcionales en `settings.holidays`).

**Por qué asimétrica:** el banco casi nunca acredita **antes** de la venta (solo anticipos, que se toleran con −1 por diferencias de corte horario), pero sí días después. Una ventana simétrica ±3 duplica los candidatos falsos del lado imposible.

### 2.4 Las pasadas

Todas trabajan solo con ítems `state = 0`, mismo signo y misma moneda. Cada pasada genera **aristas candidatas** `(bankIdx, saleIdx, score, breakdown)` y luego las asigna (§2.5).

| # | Pasada | Regla de candidato | Notas |
|---|---|---|---|
| P0 | Pre-filtros | excluye duplicados exactos de `rowHash` (salvo el primero), cargos bancarios sin ventas negativas posibles (comisiones del banco, ISR) → categoría `cargo_bancario`, no alerta | evita ruido en todas las pasadas |
| P1 | Exacta | `amount` idéntico ∧ `lag` en ventana ∧ (`refNums` compartido **o** `lag ∈ [0,1]`) | consulta `byAmount` y `byNum`. O(n) |
| P2 | Tolerancia | `|bank − sale| ≤ tol(sale)` ∧ `lag` en ventana; `tol = min(max(tolAbs, sale × tolPct), tolCap)`; defaults `tolAbs = 100` (Q1.00), `tolPct = 0.2 %`, `tolCap = 2 500` (Q25) | rango por búsqueda binaria en `byDaySorted` de cada día de la ventana |
| P3a | Comisión por transacción | ventas `channel = card`: `expectedNet = net(sale, processor)` (§6); `|bank − expectedNet| ≤ itemsTol` (1 centavo por componente redondeado, 3 por defecto) | si el procesador de la venta es desconocido, prueba todos los configurados y se queda con el de menor residuo (con menor score de comisión) |
| P3b | Lote diario POS | por `(processor, saleDay)`: `Σ net(ventas del día)` vs un abono del banco con ese `processor` en la ventana; tolerancia `1 centavo × nVentas` | VisaNet y la mayoría de adquirentes liquidan **un abono por lote/día**, que puede agrupar decenas de ventas: el subset-sum de 5 ítems nunca lo encontraría |
| P4 | Fuzzy de referencia | candidatos por `byNum` (número compartido) ∪ `byToken` (tokens raros compartidos) ∪ alias, dentro de la ventana de días **ampliada** (`lagMax + 7`), **sin** exigir monto | aquí aparecen `monto_alterado` y `fecha_fuera_de_rango`: referencia fuerte con monto o fecha fuera de regla → solo sugerencia + alerta, nunca auto |
| P5 | 1:N y N:1 | subset-sum acotado (§5) sobre lo que queda | el más caro; va último porque trabaja sobre el residuo (≈5–10 % de las filas) |

Después de P5, lo que sigue libre genera alertas `pago_no_reportado` (banco) o `venta_sin_cobro` (ventas).

**Caso "indistinguibles":** si en un día hay k abonos y k ventas del mismo monto sin referencias (típico: 6 ventas de Q50.00 en efectivo depositadas una a una), cualquier asignación es igual de correcta para el cuadre. Se emparejan en orden estable (por `rowKey`), con score normal y la marca `breakdown.interchangeable = true`. **Por qué:** penalizarlas bajaría el auto-match sin mejorar la verdad contable; lo importante es que los totales cuadren y que el usuario sepa que el orden es arbitrario.

### 2.5 Cómo se evita el doble emparejamiento

**Opciones evaluadas**

| Opción | Calidad | Costo | Veredicto |
|---|---|---|---|
| Primer candidato que aparece (first-fit) | depende del orden de lectura; no determinista entre corridas si cambia el orden de Mongo | O(n) | descartada |
| **Greedy global por score dentro de cada pasada** | garantiza ≥ 1/2 del óptimo en teoría; en la práctica casi óptimo porque las pasadas separan niveles de confianza | O(E log E), E = aristas candidatas | **recomendada** |
| Emparejamiento óptimo (Húngaro / max-weight matching) sobre todo el grafo | óptima | O(n³) = 1.25·10^14 para 50k: inviable | descartada en global |
| Húngaro por componente conexa pequeña | óptima local | barato si el componente ≤ 30 nodos | **mejora opcional** si el test de precisión muestra conflictos |

**Recomendación: greedy por score, por pasada, con desempate determinista y "mejor mutuo" para auto.**

1. La pasada produce todas sus aristas (con tope de 20 candidatos por ítem, los de mejor score).
2. Se ordenan por `score desc, |Δmonto| asc, |lag| asc, bank.rowKey asc, sale.rowKey asc`.
3. Se recorre: si `state[bank] == 0 && state[sale] == 0` → se confirma, ambos pasan a `state = 1`.
4. Una arista solo queda como **auto** si además es la mejor opción de ambos extremos (mutual best) y no existe otra arista de ese ítem a ≤ 3 puntos de score (`ambiguityGap`). Si no, se guarda como **sugerida**.
5. Los grupos 1:N/N:1 se confirman de forma atómica: todos los miembros libres o ninguno.

**Por qué greedy y no óptimo:** el orden de pasadas ya resuelve la mayor parte de los conflictos (una pareja exacta nunca compite con una fuzzy) y el óptimo solo gana en componentes ambiguos, que justamente son los que deben ir a revisión humana. La regla de mutual best + `ambiguityGap` convierte esa ambigüedad en "sugerido" en vez de arriesgar un falso positivo. Si el benchmark de precisión mostrara pérdidas por conflictos, se agrega Húngaro solo a componentes conexos de ≤ 30 nodos (librería pequeña o implementación propia de ~80 líneas).

**Garantía en base de datos (defensa en profundidad):** cada documento de `matches` guarda `bankIds[]`, `saleIds[]` y `active: boolean`. Índices únicos multikey parciales:
`{ reconciliationId: 1, bankIds: 1 }` y `{ reconciliationId: 1, saleIds: 1 }` con `partialFilterExpression: { active: true }`. Un índice único multikey en MongoDB impide que dos documentos distintos compartan un valor del array, así que ni un bug del motor ni un re-emparejamiento manual concurrente pueden dejar una transacción en dos matches activos. Rechazar un match pone `active: false`.

### 2.6 Complejidad y presupuesto de tiempo (50k vs 50k)

Supuestos: un mes de datos (~30 días → ~1 700 ventas por día), 70 % se resuelve en P1, 15 % en P2–P3, 5 % en P4, el resto en P5 o queda libre.

| Etapa | Complejidad | Estimado |
|---|---|---|
| Leer proyección de Mongo (100k docs, lean, proyección) | O(n) | 1.5–3 s |
| Construir índices | O(n log n) | < 0.3 s |
| P1 exacta | O(n) búsquedas en hash | < 0.2 s |
| P2/P3 tolerancia y comisión | O(n · w · (log d + k)), w = 5–9 días, d ≈ 1 700, k ≤ 20 | < 1 s |
| P3b lote diario | O(n) | < 0.1 s |
| P4 fuzzy | ~5k ítems libres × ≤ 20 candidatos × ~2 µs (JW + token-set) | < 0.5 s |
| P5 subset-sum | ≤ 5k objetivos × presupuesto por bucket (§5) | ≤ 5 s (tope duro 8 s) |
| Escribir `matches` y `alerts` (insertMany por lotes de 1 000, `ordered: false`) | O(n) | 3–6 s |
| **Total** | | **≈ 8–16 s**, margen ~2× sobre los 30 s |

Medición real del fuzzy en esta máquina (Node 26, 1M pares de referencias de 2–4 palabras): Jaro-Winkler propio **1.10 µs/par**; 1M de comparaciones = 1.1 s. El cuello de botella real es la escritura a Mongo, no el cálculo.

**Por qué:** el diseño evita a propósito el producto cartesiano (50k × 50k = 2 500 millones de pares ≈ 45 min solo de JW). Todo candidato nace de un índice (monto, día, número o token raro). Esa técnica se llama *blocking* y es la base de cualquier motor de *record linkage* escalable.

---

## 3. Score 0–100 y breakdown

### 3.1 Fórmula

```
score = round( 45·sMonto + 20·sFecha + 25·sRef + 10·sComision + ajustes ), acotado a [0, 100]
```

| Componente | Peso | Cálculo (cada s ∈ [0,1]) |
|---|---|---|
| `sMonto` | 45 | `residuo = |bank − esperado|` (esperado = venta o neto tras comisión). `1` si residuo ≤ 1 centavo × componentes; lineal hasta `0` en `tol`; `0` fuera de tolerancia |
| `sFecha` | 20 | por `lag` en días hábiles: 0–1 → `1.0`; 2 → `0.8`; 3 → `0.6`; hasta `lagMax` → `0.4`; fuera de ventana → `0` |
| `sRef` | 25 | `max` de: número compartido en `refNums` → `1.0`; alias aprendido → `0.95`; fuzzy `0.6·JW + 0.4·tokenSet` sobre `refText`; si algún lado no tiene referencia → `0.5` (neutro) |
| `sComision` | 10 | sin ajuste necesario → `1.0`; comisión del procesador configurado y residuo ≤ tolerancia → `1.0`; procesador inferido (no venía en la venta) → `0.6`; tasa implícita dentro del rango global pero sin procesador → `0.3` |

`ajustes` (aparecen en el breakdown con su motivo):
- `+5` unicidad mutua: el único candidato de ambos lados en la ventana.
- `−10` ambigüedad: hay otra arista del mismo ítem a ≤ 3 puntos.
- `−2` por cada ítem del grupo 1:N/N:1 por encima de 2 (más ítems = más probabilidad de coincidencia casual).

Para grupos 1:N: `sMonto` sobre la suma, `sFecha` = el peor `lag` del grupo, `sRef` = promedio de los miembros.

### 3.2 Breakdown guardado en `matches`

```json
{
  "score": 89,
  "pass": "P3a",
  "kind": "1:1",
  "breakdown": {
    "monto":    { "peso": 45, "s": 1.0, "puntos": 45, "detalle": "Neto esperado Q965.84 = Q1,000.00 − comisión 3.05 % (Q30.50) − IVA comisión (Q3.66); banco Q965.84" },
    "fecha":    { "peso": 20, "s": 0.8, "puntos": 16, "detalle": "Acreditado 2 días hábiles después" },
    "ref":      { "peso": 25, "s": 0.5, "puntos": 12.5, "detalle": "El banco no trae referencia" },
    "comision": { "peso": 10, "s": 1.0, "puntos": 10, "detalle": "VisaNet crédito 3.05 % + IVA" },
    "ajustes":  [ { "puntos": 5, "motivo": "Único candidato en ±5 días" } ]
  },
  "interchangeable": false
}
```

### 3.3 Umbrales

| Rango | Estado | Acción |
|---|---|---|
| `score ≥ 85` **y** mutual best **y** pasada ≠ P4 | `auto` | conciliado sin intervención |
| `60 ≤ score < 85`, o cualquier match de P4, o 1:N con más de una solución | `suggested` | cola de revisión |
| `< 60` | sin match | genera alerta |

Casos de referencia (para calibrar los tests):
- Monto exacto, mismo día, sin referencia, único: 45 + 20 + 12.5 + 10 + 5 = **92.5 → auto**.
- Monto exacto, 3 días después, sin referencia, con otro candidato igual: 45 + 12 + 12.5 + 10 − 10 = **69.5 → sugerido**.
- Referencia con boleta idéntica pero monto fuera de tolerancia: 0 + 20 + 25 + 10 = **55 → sin match automático**, P4 lo propone como sugerido con alerta `monto_alterado`.

**Por qué estos pesos**
- El monto pesa casi la mitad porque es la única señal que siempre existe y que el contador verifica; sin monto correcto (`sMonto = 0`) el máximo posible es 55, por debajo del umbral de sugerido: **ninguna combinación de fecha y referencia puede auto-conciliar un monto distinto**. Es una restricción dura expresada con pesos.
- La referencia pesa más que la fecha porque una boleta compartida es mucho más discriminante que un día de diferencia, pero menos que el monto porque muchos bancos GT no traen referencia útil (de ahí el valor neutro 0.5: ausencia de dato ≠ evidencia en contra).
- La comisión es un componente aparte (y no parte del monto) para que el breakdown diga explícitamente "esta diferencia es la comisión de VisaNet", que es la pregunta número uno del usuario.
- 85 como umbral de auto deja fuera cualquier pareja con dos debilidades a la vez. Los umbrales viven en `settings` y se calibran con `npm run accuracy` (§8), no a ojo.

---

## 4. Fuzzy matching

### 4.1 Comparación de librerías

Benchmark real ejecutado al escribir este documento (Node 26.5, Apple Silicon, 1M pares de referencias sintéticas de 2–4 palabras):

| Opción | Versión / licencia | Métrica | µs/par | Tamaño | Comentario |
|---|---|---|---|---|---|
| **Implementación propia JW + token-set** | — / propia | Jaro-Winkler + token-set | **1.10** | ~80 líneas | sin dependencias, buffers reutilizados, control total del umbral de boost |
| talisman | 1.1.6 / MIT | JW, Jaro, Dice, muchas más | 1.27 | 0.8 MB | correcta y completa, pero sin releases activos desde hace años; no trae token-set |
| natural | 8.2.6 / MIT | `JaroWinklerDistance`, Levenshtein, NLP | 1.51 | **14 MB** | toolkit de NLP entero para usar una función; arrastra dependencias que no necesitamos |
| fastest-levenshtein | 1.0.16 / MIT | solo distancia de Levenshtein | 0.26 | mínimo | la más rápida, pero Levenshtein castiga abreviaturas ("DISTRIB" vs "DISTRIBUIDORA") y no hay JW |
| fuse.js | 7.5.0 / Apache-2.0 | Bitap, búsqueda en listas | 14.17 | mediano | pensada para buscar en un catálogo desde un input de UI; para comparar un par concreto es 13× más lenta y su score no es una similitud normalizada |

Nota del benchmark: la diferencia máxima entre la JW propia y la de talisman fue 0.18 porque talisman aplica el **umbral de boost de Winkler (0.7)**: solo suma el bonus de prefijo si la similitud base supera 0.7. La implementación propia debe aplicarlo igual (es el comportamiento estándar).

**Recomendación: implementación propia de Jaro-Winkler + token-set ratio**, con tests contra talisman como oráculo (talisman solo como `devDependency` en los tests de equivalencia).

**Por qué**
- Es la más rápida de las que sirven (Levenshtein puro no sirve para abreviaturas, que son el 80 % del ruido bancario).
- Necesitamos **token-set**, que ninguna de las librerías JS ofrece: "SOL EL DISTRIBUIDORA" vs "DISTRIBUIDORA EL SOL SA" deben dar ~1.0. Token-set = comparar intersección de tokens contra cada lado (estilo `fuzzywuzzy.token_set_ratio`), con JW por token para tolerar abreviaturas.
- Cero dependencias en el núcleo del producto: nada que auditar ni que abandonen.
- Los ~80 líneas se prueban fácil con casos de tabla y contra el oráculo.

Definición de la similitud de referencia:
```
tokenSet(a, b): A, B = conjuntos de tokens. Para cada token de la intersección exacta → 1.
  Para los restantes, emparejar cada token de A con su mejor token de B por JW (≥ 0.85 cuenta, si no 0).
  sim = Σ coincidencias / min(|A|, |B|)        // min: el banco suele truncar, no penalizar al lado corto
  si min(|A|,|B|) == 1 y el token tiene < 4 letras → sim × 0.5   // "SOL" solo es demasiado débil
fuzzyRef = 0.6 · JW(refTextA, refTextB) + 0.4 · tokenSet(A, B)
```

### 4.2 Generación de candidatos para P4

No se compara contra todos. Candidatos = unión de:
1. `byNum[n]` para cada `n` de `refNums` (número compartido).
2. `byToken[t]` para tokens con frecuencia de documento ≤ 50 (los tokens comunes como `COMERCIAL` no generan candidatos).
3. Ventas cuyo `refSig` tiene un alias registrado hacia el `refSig` del abono.

Filtro de ventana de días ampliada y tope de 20 candidatos por ítem (ordenados por número de tokens compartidos). Solo entonces se calcula JW.

### 4.3 Alias aprendidos

Colección `aliases`: `{ bankSig, salesSig, hits, rejects, lastUsedAt }`, índice único `{ bankSig, salesSig }`.

- **Aprender:** cuando el usuario **confirma** un match (o re-empareja) y `fuzzyRef < 0.85`, se hace upsert `hits += 1`. Ejemplo: `"TRANSFERENCIAS GRUPO K"` ↔ `"ALIMENTOS KOMPLETOS SA"`.
- **Solo firmas de texto (`refSig`), nunca números:** los números de boleta son únicos por transacción; aprenderlos no generaliza y llenaría la colección de basura.
- **Desaprender:** si el usuario rechaza un match que se apoyó en un alias, `rejects += 1`. El alias se usa solo si `hits ≥ 1 && hits > 2·rejects`.
- **Efecto en el score:** `sRef = 0.95`. Un alias nunca auto-concilia por sí solo: sigue haciendo falta monto y fecha (por la restricción del §3.3).
- Se cargan todos los alias al iniciar el job (son pocos miles como mucho) en un `Map<bankSig, Set<salesSig>>`.

**Por qué:** el alias captura conocimiento que ningún algoritmo de similitud puede deducir (razón social vs nombre comercial, pagos de terceros). Guardarlo por firma de tokens ordenados lo hace robusto al orden y al ruido que cambia entre extractos.

---

## 5. Subset-sum acotado para 1:N y N:1

**Casos de negocio**
- **1:N** (un abono = varias ventas): depósito en ventanilla del efectivo de varias ventas, transferencia que paga varias facturas.
- **N:1** (varios abonos = una venta): pagos parciales, anticipo + saldo.

**Por qué no la programación dinámica clásica:** la DP de subset-sum es O(n · T) con T = monto objetivo en centavos; un depósito de Q50 000 es T = 5 000 000 → millones de celdas por objetivo y no limita el número de ítems. Con máximo 5 ítems, una búsqueda en profundidad con poda es mucho más barata y además permite **encontrar todas las soluciones** para detectar ambigüedad.

### 5.1 Algoritmo (1:N; N:1 es simétrico intercambiando lados)

Para cada abono libre `B` (objetivo `T = B.amount`, tolerancia `tol = 1 centavo × k` o la de comisión si son ventas con tarjeta, usando `net(venta)` como valor):

1. **Bucket de candidatos:** ventas libres, mismo signo, `0 < amount ≤ T + tol`, `B.day − 3 ≤ sale.day ≤ B.day + 1` (spec: ±3 días; el +1 cubre anticipos). Si el abono tiene `refNums` o tokens que coinciden con alguna venta, esas van primero.
2. **Recorte:** si hay más de `K = 40` candidatos, quedarse con los 40 de mejor afinidad (referencia compartida, menor `lag`). C(40,5) = 658 008 combinaciones como peor caso antes de poda.
3. Ordenar candidatos por monto **descendente** y precalcular `prefixTopK[i][r]` = suma de los `r` mayores desde `i` (para la cota superior).
4. DFS `(i, depth, sum)` con poda:
   - `sum > T + tol` → cortar (y como está ordenado descendente, seguir con el siguiente ítem más pequeño, no cortar la rama entera).
   - `sum + prefixTopK[i][5 − depth] < T − tol` → cortar: ni tomando los más grandes que quedan se llega.
   - `depth == 5` → cortar.
   - `|sum − T| ≤ tol` y `depth ≥ 2` → registrar solución.
5. Detenerse al encontrar **2 soluciones distintas** (basta para saber que es ambigua) o al agotar el presupuesto.
6. Para k = 2 se usa un atajo O(n) con hash (`T − a` en un `Map`) antes de la DFS: cubre la mayoría de casos reales.

### 5.2 Límites de tiempo

- **Por bucket:** presupuesto de **50 000 nodos** visitados (≈ 5 ms). Se cuentan nodos y no milisegundos porque es determinista (el mismo input da el mismo resultado en cualquier máquina; con `Date.now()` el resultado dependería de la carga del servidor).
- **Global de la pasada:** 8 s de reloj como salvavidas; al agotarse, los objetivos restantes se marcan `unresolved_budget` y se reportan como alerta normal con el motivo "no se exploró la combinación por límite".
- **Orden de objetivos:** primero los abonos con menos candidatos (resuelven rápido y liberan ítems), y a igualdad, mayor monto (más impacto contable).

### 5.3 Decisión con las soluciones

| Resultado | Acción |
|---|---|
| 1 solución, score ≥ 85 | `auto`, grupo atómico |
| 1 solución, score < 85 | `suggested` |
| ≥ 2 soluciones | `suggested` con la de mejor score, `breakdown.alternativas = 1+`; nunca auto |
| 0 soluciones o presupuesto agotado | queda libre → alerta |

**Por qué:** con montos pequeños y muchos candidatos, la probabilidad de que una combinación **casual** sume exacto es alta (con 40 ventas de Q25–Q200 hay decenas de pares que suman Q300). Por eso: tope de ítems, ventana corta, penalización por ítem extra en el score y "dos soluciones = humano decide".

---

## 6. Comisiones POS en `settings`

### 6.1 Modelo

```json
{
  "processors": [
    {
      "code": "VISANET",
      "aliases": ["VISANET", "VISA NET", "VNET"],
      "settlement": { "mode": "daily_batch", "daysMin": 1, "daysMax": 3 },
      "fees": [
        { "cardType": "debit",  "installments": 1, "pct": 0.0, "fixedCents": 0 },
        { "cardType": "credit", "installments": 1, "pct": 0.0, "fixedCents": 0 },
        { "cardType": "credit", "installments": 3, "pct": 0.0, "fixedCents": 0 }
      ],
      "defaultFee": { "pct": 0.0, "fixedCents": 0 },
      "vatOnFee": { "enabled": true, "rate": 0.12 },
      "withholdings": [
        { "name": "Retención IVA", "base": "sale_vat", "rate": 0.0, "enabled": false }
      ],
      "rounding": "per_transaction"
    },
    { "code": "BAC_CREDOMATIC", "aliases": ["BAC", "CREDOMATIC"], "...": "..." },
    { "code": "NEONET", "aliases": ["NEONET", "NEO NET"], "...": "..." }
  ],
  "feeInferenceRange": { "minPct": 0.01, "maxPct": 0.08 }
}
```

Los porcentajes van en **0** a propósito en la plantilla: dependen del contrato de cada comercio, del tipo de tarjeta y de las cuotas, y deben cargarse desde el contrato o el estado de liquidación del procesador. El IVA de 12 % sobre la comisión y las retenciones que aplican los operadores de tarjeta según el régimen tributario del comercio se modelan como opciones; **hay que validar con el contador del cliente qué retenciones le aplican** antes de activarlas.

### 6.2 Cálculo del neto esperado (centavos, redondeo half-up por paso)

```
fee         = round(gross × pct) + fixedCents
feeVat      = vatOnFee.enabled ? round(fee × vatOnFee.rate) : 0
saleVat     = round(gross × 0.12 / 1.12)            // IVA incluido en la venta
withholding = Σ round(base(w) × w.rate)              // base: gross | sale_vat
net         = gross − fee − feeVat − withholding
tolerancia  = 1 centavo × nº de pasos redondeados (3 por defecto; × nVentas en lote diario)
```

### 6.3 Inferencia cuando falta información

Si la venta no indica procesador o tipo de tarjeta: se prueba cada `fees[]` del procesador detectado en el abono (o de todos) y se elige el de menor residuo (`sComision = 0.6`). Si ninguno cuadra pero la tasa implícita `1 − bank/gross` cae dentro de `feeInferenceRange` → candidato con `sComision = 0.3` (queda en sugerido por puntaje) y el breakdown muestra "tasa implícita 3.4 %; configure la comisión de este procesador". Fuera del rango → no es comisión.

**Por qué**
- Tabla de tarifas por `cardType` × `installments` porque las cuotas (Visa cuotas) cobran tasas muy distintas a débito: una sola tasa por procesador dejaría todas las ventas en cuotas como "monto alterado".
- `settlement.mode` distingue liquidación por transacción de lote diario: cambia qué pasada aplica (P3a vs P3b).
- Retenciones como lista con `base` genérica para no reescribir código cuando cambie la normativa o el régimen.
- La inferencia convierte el error de configuración más común (no cargar la comisión) en una sugerencia accionable en lugar de cientos de alertas.

---

## 7. Alertas tipificadas y severidad

| Tipo | Disparador | Motivo (plantilla de texto) |
|---|---|---|
| `pago_no_reportado` | abono del banco sin match tras P5 | "Abono de Q{m} del {fecha} ({ref}) sin venta registrada en ±{w} días" |
| `venta_sin_cobro` | venta sin match tras P5, excluye `channel` en `settings.nonBankChannels` (p. ej. crédito a clientes) | "Venta {id} por Q{m} del {fecha} sin acreditación en el banco" |
| `monto_alterado` | P4 encontró referencia fuerte (`sRef ≥ 0.9` o número compartido) con `sMonto = 0` y sin explicación por comisión | "Boleta {n} coincide, pero el banco muestra Q{b} y la venta Q{s} (diferencia Q{d}, {p} %)" |
| `fecha_fuera_de_rango` | match por monto + referencia con `lag` fuera de ventana, o fecha fuera del período conciliado | "Acreditado {lag} días después (máximo esperado {lagMax})" |
| `duplicado` | `rowHash` repetido en el período; o dos ventas idénticas compitiendo por un solo abono con referencia compartida | "Fila idéntica a {otraFila} del import {archivo}" |

Subtipos opcionales en `detalle` (no tipos nuevos, para no romper los reportes): `comision_fuera_de_contrato` (dentro de `monto_alterado`, cuando la tasa implícita difiere de la configurada).

### 7.1 Severidad

```
severidad = max(baseDelTipo, nivelPorMonto)
nivelPorMonto: < Q500 → baja · < Q5,000 → media · < Q25,000 → alta · ≥ Q25,000 → crítica   (umbrales en settings)
baseDelTipo:   monto_alterado → media · duplicado → media · pago_no_reportado → baja ·
               venta_sin_cobro → baja · fecha_fuera_de_rango → baja
```
Para `monto_alterado` el monto que cuenta es la **diferencia**, no el total.

**Ajuste de fin de período:** una `venta_sin_cobro` con tarjeta cuyo `day + lagMax` cae después del cierre del período no se alerta: se marca `pendiente_acreditacion` y pasa al período siguiente con el arrastre de pendientes. Si tampoco aparece allí, recién entonces se alerta.

Cada alerta guarda `{ type, severity, motivo, amountCents, transactionIds[], evidence: { matchId?, candidatos?[] } }` para que el frontend muestre "por qué" sin recalcular nada.

**Por qué:** la severidad por monto ordena la cola de revisión por impacto económico (lo que le importa al dueño del negocio). `monto_alterado` y `duplicado` arrancan en media porque son las señales típicas de fraude o error humano, aunque el monto sea pequeño. El ajuste de fin de período elimina la principal fuente de falsas alarmas: ventas del 30–31 que el banco acredita el día 2.

---

## 8. Generador demo y métrica de precisión

### 8.1 Generador (`npm run demo:generate -- --seed 42 --sales 50000`)

- PRNG con semilla (`mulberry32`): mismo seed = mismos archivos byte a byte.
- **Ventas:** mezcla configurable — efectivo 30 %, tarjeta 50 % (VisaNet 60 / BAC 25 / Neonet 15; débito, crédito, cuotas), transferencia 20 %. Montos log-normales (mediana ~Q180, cola hasta Q40 000), 20 % de montos "redondos" repetidos (Q50, Q100) para provocar casos indistinguibles.
- **Banco generado a partir de las ventas (verdad conocida):**
  - transferencias: 1:1, `lag` 0–2, referencia con ruido (prefijos `DEP/TRF`, truncado a 20 caracteres, abreviaturas, 5 % sin referencia, 3 % con error tipográfico);
  - efectivo: depósitos que agrupan 2–5 ventas (1:N) en `lag` 0–3;
  - tarjeta: 70 % lote diario neto por procesador, 30 % por transacción neta; comisión e IVA con la configuración demo;
  - 2 % de ventas pagadas en 2–3 abonos parciales (N:1);
  - cargos bancarios sueltos (comisiones de cuenta) que no deben alertarse como pagos.
- **Errores sembrados** (porcentajes sobre ventas, configurables):

| Error | % | Cómo se siembra |
|---|---|---|
| `pago_no_reportado` | 1.0 | abono sin venta |
| `venta_sin_cobro` | 1.0 | venta sin abono (fuera de los últimos `lagMax` días, para no chocar con el arrastre) |
| `monto_alterado` | 0.5 | abono con la misma boleta y monto ±(Q5–Q500) |
| `fecha_fuera_de_rango` | 0.3 | abono con `lag` 8–20 días |
| `duplicado` | 0.3 | fila de banco o de ventas repetida |

- **Salida:** `banco.csv` (formato tipo banco GT: `dd/mm/aaaa`, débito/crédito separados, `Q1,234.50`), `ventas.xlsx` (fechas Excel nativas, una columna con seriales), y `ground-truth.json`:

```json
{
  "seed": 42,
  "groups": [ { "id": "g1", "kind": "1:1|1:N|N:1|batch", "bank": ["bank:r12"], "sales": ["sales:r7"] } ],
  "errors": [ { "type": "monto_alterado", "bank": ["bank:r903"], "sales": ["sales:r455"] } ],
  "ignorable": [ "bank:r77" ]
}
```
Se usa `rowKey` (archivo + fila) y no ObjectId porque los ids de Mongo se crean al importar; el normalizador guarda `rowKey` para poder cruzar.

### 8.2 Métricas (`npm run accuracy`)

Definiciones sobre los grupos verdaderos `G` (sin errores sembrados) y los matches producidos `M`:

| Métrica | Fórmula | Meta |
|---|---|---|
| **Auto-match** | `|{g ∈ G : ∃ m auto con exactamente los mismos ids}| / |G|` (también reportado por filas) | **≥ 85 %** |
| **Detección de errores sembrados** | errores con una alerta del tipo esperado que referencia sus ids / total errores | **100 %** (se reporta también la detección sin importar el tipo) |
| **Precisión de auto** | auto correctos / total auto (un auto con ids parcialmente correctos cuenta como falso positivo) | **≥ 99 %** |
| **Tasa de falsos positivos auto** | `1 − precisión de auto` | ≤ 1 % |
| **Precisión de sugeridos** | sugeridos correctos / total sugeridos | informativa (≥ 70 % esperado) |
| **Falsas alarmas** | alertas que no corresponden a ningún error sembrado ni a un grupo sin resolver / total alertas | ≤ 2 % |
| **Rendimiento** | tiempo total y RSS pico del worker | < 30 s |

Los grupos `interchangeable` se evalúan **por multiconjunto de montos** dentro del día: si el motor emparejó dos ventas de Q50 cruzadas respecto de la verdad, no es un error contable y no cuenta como falso positivo (se reporta aparte).

### 8.3 Protocolo para no sobreajustar

- Correr con **5 semillas** y 3 niveles de dificultad (`easy`, `default`, `hard`: más ruido de referencia, más lag, más montos repetidos). La meta se exige en `default` en todas las semillas; `hard` es informativo.
- Calibrar pesos y umbrales con las semillas 1–3; validar con 4–5 sin tocar nada. Si solo pasa en las de calibración, está sobreajustado.
- El reporte imprime la **matriz de confusión por pasada** (qué pasada produjo cada falso positivo); así se sabe qué regla ajustar en vez de mover pesos a ciegas.
- `npm run accuracy` sale con código ≠ 0 si una meta falla: se puede usar en CI.

**Por qué:** la precisión de auto importa más que el porcentaje de auto-match. Un 85 % de auto con 1 % de falsos positivos es un producto vendible; un 95 % con 5 % de falsos positivos destruye la confianza (el cliente tendría que revisar todo igual). Por eso la meta de precisión es más estricta que la de cobertura, y por eso el generador siembra trampas (montos repetidos, referencias truncadas) en lugar de datos limpios.

---

## 9. Riesgos y decisiones abiertas

| Riesgo / pendiente | Mitigación |
|---|---|
| Formatos reales de bancos GT distintos a lo supuesto | F1 pide archivos anonimizados; la lista de ruido y los formatos son configurables |
| Tarifas reales de VisaNet/BAC/Neonet y retenciones aplicables | campos en 0 por defecto; confirmar con contrato y contador del cliente |
| Escritura a Mongo domina el tiempo | `insertMany` sin orden, lotes de 1 000, sin índices secundarios innecesarios en `matches` durante la carga |
| Conflictos que el greedy resuelva peor que el óptimo | medir con la matriz de confusión; activar Húngaro por componente ≤ 30 nodos solo si hace falta |
| Feriados de Guatemala en la ventana de días hábiles | `settings.holidays` editable; sin feriados configurados se usa solo fin de semana |
| Multimoneda (USD) | v1: no se cruza entre monedas; las filas USD quedan en su propio universo y se reportan aparte |
