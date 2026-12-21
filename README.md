# CuadreFlow Backend - API de conciliación bancaria

[![CI](https://github.com/mrDesing502/CuadreFlow_Backend/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/mrDesing502/CuadreFlow_Backend/actions/workflows/ci.yml)

Backend de **CuadreFlow**, un sistema de **conciliación bancaria** para negocios que cobran con efectivo, transferencias y tarjeta (POS). El usuario sube el extracto del banco y el reporte de ventas del mes; la API **normaliza** los archivos por streams, **concilia** cada venta con su movimiento bancario con un motor de matching por etapas (exacto, tolerancia, comisión POS, lote diario, texto aproximado y suma de subconjuntos), genera **alertas** tipificadas con severidad para lo que no cuadra, permite la **revisión manual**, el **cierre de período** con arrastre de pendientes y la **exportación** a Excel y PDF. Está construida con **Node.js, Express 5, TypeScript estricto, MongoDB y BullMQ + Redis**.

> **Repositorios del proyecto**
>
> | Repositorio             | Descripción                                                                                              | Enlace                                              |
> | ----------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
> | **Backend** (este repo) | API Express, workers de cola, motor de matching, generador de datos demo y pruebas                       | https://github.com/mrDesing502/CuadreFlow_Backend   |
> | **Frontend**            | Aplicación web: carga de archivos, revisión, alertas, exportación y cierre de mes                        | https://github.com/mrDesing502/CuadreFlow_Frontend  |

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-43853D?style=for-the-badge&logo=node.js&logoColor=white)
![Express](https://img.shields.io/badge/Express-000000?style=for-the-badge&logo=express&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-47A248?style=for-the-badge&logo=mongodb&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-DC382D?style=for-the-badge&logo=redis&logoColor=white)
![Zod](https://img.shields.io/badge/Zod-3E67B1?style=for-the-badge&logo=zod&logoColor=white)
![Vitest](https://img.shields.io/badge/Vitest-6E9F18?style=for-the-badge&logo=vitest&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2496ED?style=for-the-badge&logo=docker&logoColor=white)
![GitHub Actions](https://img.shields.io/badge/GitHub_Actions-2088FF?style=for-the-badge&logo=githubactions&logoColor=white)
![Git](https://img.shields.io/badge/Git-F05032?style=for-the-badge&logo=git&logoColor=white)
![GitHub](https://img.shields.io/badge/GitHub-181717?style=for-the-badge&logo=github&logoColor=white)

---

## Tecnologías utilizadas

Este proyecto fue desarrollado utilizando las siguientes tecnologías:

- **Lenguaje principal:** TypeScript 6 en modo estricto (módulos ES)
- **Entorno de ejecución:** Node.js 20.12 o superior (el CI corre con Node 22)
- **Framework web:** Express 5, con `helmet` para las cabeceras de seguridad y `pino` / `pino-http` para los logs
- **Base de datos:** MongoDB 7 como replica set de un nodo (para usar transacciones), con **Mongoose 9**
- **Colas y caché:** **BullMQ** sobre Redis 7 (colas `normalize`, `match`, `export` y `maintenance`), sesiones y límites de peticiones
- **Validación:** Zod 4 en variables de entorno y en toda entrada de la API (`body`, `query` y `params`)
- **Seguridad:** contraseñas con argon2, sesión con token opaco en cookie `HttpOnly`, lista blanca de CORS y límites de peticiones en Redis
- **Archivos:** lectores propios de CSV y XLSX por streams y escritores propios de XLSX y PDF, sin dependencias de hojas de cálculo pesadas
- **Pruebas:** Vitest, Supertest y `mongodb-memory-server` (ReplSet) con Redis real
- **Calidad de código:** ESLint (flat config, typescript-eslint)
- **Contenedores:** Docker Compose para MongoDB y Redis
- **Integración continua:** GitHub Actions (`.github/workflows/ci.yml`)
- **Control de versiones:** Git y GitHub

---

# Cómo montar el proyecto

## Requisitos previos

Antes de instalar y ejecutar el proyecto, asegúrate de tener instaladas las siguientes herramientas:

- [Git](https://git-scm.com/)
- [Node.js](https://nodejs.org/) (versión 20.12 o superior)
- [Docker](https://www.docker.com/) (levanta MongoDB 7 y Redis 7 con `docker compose`)

Puedes comprobar las versiones instaladas con los siguientes comandos:

```bash
git --version
node --version
npm --version
docker --version
```

## 1. Clonar el repositorio

```bash
git clone https://github.com/mrDesing502/CuadreFlow_Backend.git
```

## 2. Entrar a la carpeta del proyecto

```bash
cd CuadreFlow_Backend
```

## 3. Instalar las dependencias

```bash
npm ci --ignore-scripts
```

Se usa `--ignore-scripts` porque los scripts de instalación de las dependencias están denegados a propósito (`allowScripts` en `package.json`): argon2, esbuild, `mongodb-memory-server` y `msgpackr-extract` funcionan con binarios precompilados o con JavaScript puro, así que ninguna dependencia ejecuta código arbitrario al instalarse. Esto reduce el riesgo de la cadena de suministro.

## 4. Configurar las variables de entorno

Copia la plantilla y reemplaza todos los valores `cambiar-...` en tu propio archivo `.env` (ignorado por Git; **nunca lo subas al repositorio**). Puedes generar contraseñas con `openssl rand -hex 24`:

```bash
cp .env.example .env
```

| Variable                                                                          | Para qué sirve                                                                                               | Notas                                                                                  |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `MONGO_ROOT_USER`, `MONGO_ROOT_PASSWORD`                                          | Superusuario de MongoDB; solo lo usa `docker compose`                                                        | Obligatorias para levantar Mongo                                                       |
| `MONGO_APP_DB`, `MONGO_APP_USER`, `MONGO_APP_PASSWORD`                            | Base y usuario `readWrite` que usa la aplicación (la app no usa root)                                        | Obligatorias para levantar Mongo                                                       |
| `REDIS_PASSWORD`                                                                  | Contraseña de Redis (`requirepass`)                                                                          | Obligatoria para levantar Redis                                                        |
| `NODE_ENV`                                                                        | `development`, `test` o `production`                                                                         | Por defecto `development`                                                              |
| `PORT`                                                                            | Puerto de la API                                                                                             | Por defecto `4000`                                                                     |
| `LOG_LEVEL`                                                                       | Nivel de log de pino                                                                                         | Por defecto `info`                                                                     |
| `TRUST_PROXY`                                                                     | Saltos de proxy de confianza: `false`, un número o IPs/subredes separadas por coma                           | Obligatoria y explícita, sin valor por defecto                                         |
| `CORS_ORIGINS`                                                                    | Lista blanca de orígenes separados por coma (nunca `*`)                                                      | Obligatoria; en producción todos deben ser `https`                                     |
| `MONGO_URI`                                                                       | Conexión a MongoDB con usuario y contraseña de la app y `replicaSet=`                                        | Obligatoria; la contraseña debe tener 12 caracteres o más (salvo `NODE_ENV=test`)      |
| `REDIS_URL`                                                                       | Conexión a Redis con contraseña                                                                              | Obligatoria; la contraseña debe tener 12 caracteres o más                              |
| `SESSION_TTL_HOURS`                                                               | Duración de la sesión en horas                                                                               | Por defecto `12`                                                                       |
| `BODY_LIMIT`                                                                      | Tamaño máximo del cuerpo JSON (por ejemplo `100kb`)                                                          | Por defecto `100kb`                                                                    |
| `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX`, `LOGIN_RATE_LIMIT_MAX`                  | Ventana y máximos del límite de peticiones general y del login                                               | Por defecto 15 min, `300` y `10`                                                       |
| `SHUTDOWN_TIMEOUT_MS`                                                             | Espera máxima para el apagado ordenado                                                                       | Por defecto `25000`                                                                    |
| `WORKER_QUEUES`                                                                   | Colas que atiende el proceso worker (`normalize`, `match`, `export`, `maintenance`)                          | Por defecto todas                                                                      |
| `WORKER_HEALTH_PORT`                                                              | Puerto de salud del worker (solo en `127.0.0.1`)                                                             | Por defecto `9464`                                                                     |
| `NORMALIZE_CONCURRENCY`, `MATCH_CONCURRENCY`, `EXPORT_CONCURRENCY`                | Concurrencia de cada cola                                                                                    | Por defecto `2`, `1` y `2`                                                             |
| `UPLOAD_DIR`, `MAX_UPLOAD_MB`, `UPLOAD_RATE_LIMIT_MAX`                            | Carpeta temporal de subidas, tamaño máximo por archivo y subidas por usuario y hora                          | Por defecto `./var/uploads`, `20` y `10`                                               |
| `LOGIN_ACCOUNT_RATE_LIMIT_MAX`, `EXPORT_RATE_LIMIT_MAX` | Logins fallidos por cuenta y ventana; exportaciones por usuario y hora | Por defecto `20` y `20` |
| `IMPORT_MAX_ROWS`, `UPLOAD_ORPHAN_HOURS`                                          | Tope de filas por importación y horas tras las que se barren las subidas huérfanas                           | Por defecto `200000` y `2`                                                             |
| `EXPORT_DIR`, `EXPORT_TTL_HOURS`                                                  | Carpeta de archivos exportados (API y workers deben verla) y horas de vida de cada exportación              | Por defecto `./var/exports` y `1`                                                      |
| `TEST_REDIS_URL`                                                                  | Redis para la suite de pruebas                                                                               | Opcional; si falta se usa `REDIS_URL` con la base `15`                                 |

> **Importante:** no subas contraseñas ni el archivo `.env` al repositorio. `.env.example` solo contiene marcadores.

## 5. Levantar MongoDB y Redis

```bash
docker compose up -d
```

Levanta `mongo:7` (replica set `rs0`, con autenticación y `keyFile`) y `redis:7` (con `requirepass`). Los puertos se publican **solo en `127.0.0.1`**. Para detenerlos:

```bash
docker compose down
```

## 6. Crear el primer usuario

No hay registro público: los usuarios se crean por línea de comandos. El comando pide la contraseña por teclado (también acepta la variable `CF_NEW_PASSWORD`):

```bash
npm run user:create -- --email <correo> --name "<nombre>" --role owner
```

Los roles disponibles son `owner` y `reviewer`.

Para cambiar una contraseña (cierra todas las sesiones abiertas de ese usuario):

```bash
npm run user:password -- --email <correo>
```

## 7. Ejecutar el proyecto

La API y los workers son dos procesos separados. Abre dos terminales:

```bash
npm run dev          # API en http://localhost:4000
npm run dev:worker   # workers de cola; salud en http://127.0.0.1:9464
```

Comprueba que la API responde en `http://localhost:4000/health` (vida) y `http://localhost:4000/ready` (MongoDB y Redis). Para validar el proyecto con las mismas comprobaciones que corre el CI:

```bash
npm run lint && npm run typecheck && npm test
```

> **Nota:** `npm test` requiere un Redis real (`docker compose up -d redis`); BullMQ no funciona con mocks.

---

# Estructura del proyecto

```text
CuadreFlow_Backend/
├── .github/
│   └── workflows/
│       └── ci.yml                      # CI: typecheck, lint, tests, build y auditoría
├── docker/
│   └── mongo/                          # entrypoint.sh (keyFile) e init-app-user.sh
├── docs/
│   ├── PLAN.md                         # Plan por fases, decisiones y pendientes
│   └── analisis/                       # Decisiones (00) y análisis 01–04
├── scripts/
│   ├── accuracy/                       # npm run accuracy: métricas del motor
│   ├── bench/                          # npm run bench: tiempo del job match
│   ├── demo/                           # Generador de datos demo determinista
│   ├── create-user.ts                  # npm run user:create
│   ├── set-password.ts                 # npm run user:password
│   └── seed.ts                         # npm run db:seed (plantillas de sistema)
├── src/
│   ├── config/                         # env.ts (zod) y logger.ts (pino + redact)
│   ├── engine/                         # Motor de matching puro (sin I/O)
│   │   ├── passes/                     # Pasadas P0, P1–P3a, P3b, P4 y P5
│   │   └── text/                       # Similitud Jaro-Winkler y token-set propios
│   ├── lib/
│   │   ├── db/                         # Conexión a Mongo
│   │   ├── export/                     # Escritores propios de XLSX y PDF
│   │   ├── fees/                       # Comisiones POS (neto esperado exacto)
│   │   ├── files/                      # Subida, magic bytes, pre-scan de zip y anti fórmulas
│   │   ├── http/                       # Errores, validate, requestId, CORS, límites de peticiones
│   │   ├── normalize/                  # Normalizador de fechas, montos, referencias y hashes
│   │   └── queue/                      # ioredis, colas y payloads
│   ├── modules/                        # routes → controller → service → repo → model
│   │   ├── activity/  aliases/  alerts/  auth/  exports/  imports/  jobs/
│   │   ├── matches/  periods/  reconciliations/  settings/  templates/
│   │   └── transactions/  users/
│   ├── workers/
│   │   ├── normalize/                  # Parsers CSV/XLSX por streams
│   │   ├── match/                      # load → motor → write (bulkWrite por etapa)
│   │   ├── export/                     # Generación de xlsx y pdf
│   │   ├── maintenance/                # Barridos, cierre de período y purga por retención
│   │   └── processors.ts               # Cablea cada cola con su procesador
│   ├── app.ts                          # createApp(deps): middlewares y rutas, sin listen
│   ├── server.ts                       # Proceso de la API
│   └── worker.ts                       # Proceso de los workers
├── test/                               # Pruebas de sistema, demo y carga (slow)
├── .env.example                        # Plantilla de variables de entorno
├── docker-compose.yml                  # MongoDB 7 (rs0) y Redis 7
├── eslint.config.js
├── package.json                        # Scripts y dependencias
├── package-lock.json
├── tsconfig.json
├── tsconfig.build.json
├── vitest.config.ts
└── README.md                           # Documentación principal del proyecto
```

## Descripción de carpetas importantes

| Carpeta                | Descripción                                                                                                      |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `src/modules/`         | Un módulo por recurso, con capas `routes → controller → service → repo → model`, esquemas Zod y pruebas.         |
| `src/engine/`          | Motor de matching puro, sin base de datos ni red, determinista y probado de forma aislada.                       |
| `src/workers/`         | Procesadores de las colas BullMQ: normalización, conciliación, exportación y mantenimiento.                      |
| `src/lib/`             | Piezas transversales: errores HTTP, validación, subida de archivos, normalizador, comisiones y escritores de archivos. |
| `src/config/`          | Único lugar que lee `process.env` (lo vigila ESLint) y configuración del logger.                                 |
| `scripts/`             | Generador demo, medición de precisión (`accuracy`), medición de tiempo (`bench`) y creación de usuarios.         |
| `docker/`              | Scripts de arranque de MongoDB: `keyFile` del replica set y usuario de la aplicación.                            |
| `docs/`                | Plan por fases (`PLAN.md`) y análisis de decisiones (`analisis/`).                                               |
| `.github/workflows/`   | Pipeline de integración continua que corre en cada Pull Request y push a `dev` y `main`.                         |

---

# Documentación del proyecto

## Descripción general

CuadreFlow Backend recibe el extracto bancario y el reporte de ventas de un período (un mes), los normaliza a un formato común y decide, con un motor de reglas y puntajes, qué venta corresponde a qué movimiento del banco. Lo que no se puede emparejar con seguridad se convierte en una alerta (por ejemplo, una venta sin cobro o un pago no reportado) o en un match sugerido que una persona revisa. Al terminar, el período se cierra, los pendientes pasan al mes siguiente y el resultado se exporta a Excel o PDF. Las decisiones de diseño vigentes están en `docs/analisis/00-decisiones.md`.

## Objetivo general

Proveer una API segura y escalable que automatice la conciliación bancaria de un negocio, reduzca el trabajo manual del cierre mensual y deje trazabilidad de quién confirmó, rechazó, cerró o reabrió cada cosa.

## Objetivos específicos

- Normalizar archivos CSV y XLSX grandes por streams, con memoria acotada y sin guardar nunca la fila cruda.
- Conciliar de forma automática la mayor parte de las ventas con alta precisión y detectar los errores sembrados.
- Tipificar las diferencias en alertas con severidad por monto para priorizar la revisión.
- Permitir la revisión manual con control de versiones (bloqueo optimista) y aprendizaje de alias.
- Cerrar períodos con arrastre de pendientes y permitir reabrirlos con motivo obligatorio.
- Aplicar una retención configurable de los datos de períodos cerrados.
- Exportar el resultado a XLSX y PDF mediante jobs asíncronos.

## Funcionalidades

- **Autenticación:** inicio y cierre de sesión, con sesión propia en Redis y roles `owner` y `reviewer`.
- **Plantillas:** mapeo de columnas por banco o sistema de ventas (de sistema y propias), con vista previa de un archivo.
- **Importación:** subida de archivos de banco y de ventas, con validación de tipo real (magic bytes), pre-análisis de zip y normalización en segundo plano.
- **Conciliación:** corridas del motor por período (`POST /reconciliations` y reejecución), con herencia de las decisiones manuales.
- **Revisión:** listar y consultar matches, confirmarlos, rechazarlos, reemparejarlos o crear uno manual.
- **Alias:** aprendizaje de equivalencias entre nombres del banco y de ventas a partir de las decisiones del usuario.
- **Períodos:** crear, listar, consultar, cerrar con arrastre de pendientes y reabrir con motivo.
- **Configuración:** tolerancias del motor, comisiones por procesador y retención (12 meses por defecto).
- **Exportación:** XLSX (con escape de fórmulas) y PDF de una corrida terminada, con descarga y caducidad.
- **Trabajos:** consulta del estado de cualquier job (`normalize`, `match`, `export`, `maintenance`).
- **Demo:** generador determinista de banco, ventas y verdad de referencia para probar el motor.

## Usuarios del sistema

| Rol        | Cómo se autentica                                | Qué puede hacer                                                                                                                                  |
| ---------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `owner`    | Usuario y contraseña (cookie `__Host-cf_sid`)    | Todo lo del revisor, más crear, editar y borrar plantillas y alias, cambiar la configuración, y cerrar o reabrir períodos.                       |
| `reviewer` | Usuario y contraseña (cookie `__Host-cf_sid`)    | Importar archivos, lanzar conciliaciones, revisar matches, consultar períodos, configuración y trabajos, y exportar.                             |

Cada negocio tiene entre 2 y 3 usuarios (por ejemplo, el dueño y el contador). No hay registro público: los usuarios se crean con `npm run user:create`.

## Flujo principal

```mermaid
flowchart LR
  U["Subida<br/>POST /imports"] --> N["Normalización<br/>job normalize"]
  N --> M["Conciliación<br/>job match (motor por etapas)"]
  M --> R["Revisión<br/>PATCH /matches/:id"]
  R --> C["Cierre de período<br/>POST /periods/:id/close"]
  C --> E["Exportación<br/>POST /reconciliations/:id/exports"]
  C -.->|"arrastra pendientes"| S["Período siguiente"]
  C -.->|"POST /periods/:id/reopen"| R
```

1. El usuario sube el extracto del banco y el reporte de ventas del período con `POST /api/v1/imports`.
2. El job `normalize` los lee por streams, normaliza fechas, montos y referencias, y borra el archivo crudo.
3. Con `POST /api/v1/reconciliations` se encola el job `match`, que ejecuta el motor y publica una corrida nueva.
4. El usuario revisa los matches sugeridos y las alertas, y confirma, rechaza o reempareja.
5. El `owner` cierra el período: los pendientes se arrastran al mes siguiente.
6. Cualquier usuario exporta la corrida a XLSX o PDF y descarga el archivo antes de que caduque.

## Arquitectura

- **Monolito modular con dos procesos:** `server.ts` (API) y `worker.ts` (workers, según `WORKER_QUEUES`).
- **Colas BullMQ:** `normalize` (concurrencia 2), `match` (1), `export` (2) y `maintenance` (barridos cada hora). Los jobs solo transportan IDs y son idempotentes, con `jobId` determinista.
- **MongoDB como replica set de un nodo** para poder usar transacciones (publicación de corridas, cierre y reapertura de períodos).
- **Motor de matching puro:** `src/engine/` no hace I/O; el worker `match` carga los datos, ejecuta el motor y escribe con `bulkWrite` por etapa.
- **`createApp(deps)` sin `listen`:** permite probar la API con Supertest sin abrir un puerto.
- **Capas por módulo:** `routes → controller → service → repo → model`.
- **Multi-cliente preparado:** todos los documentos llevan `businessId`, que además es el primer campo de los índices (excepción: `users.email`, único global para el login).
- **Dinero y fechas:** dinero en centavos enteros; fechas en UTC.

## Modelo de datos

Las colecciones están definidas con Mongoose en `src/modules/*/*.model.ts`:

| Colección             | Descripción                                                                                                          |
| --------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `users`               | Usuarios con `role` (`owner` o `reviewer`), contraseña con argon2 y estado activo. `email` único global.            |
| `activity`            | Registro inmutable de acciones (login, logout, confirmar, rechazar, cerrar y reabrir período, cambios de ajustes).   |
| `templates`           | Plantillas de mapeo de columnas para los archivos de banco y de ventas.                                              |
| `imports`             | Cada archivo subido: fuente, estado de normalización y período al que pertenece (incluye imports de arrastre).      |
| `transactions`        | Filas normalizadas e inmutables (monto en centavos, día, texto y números de referencia, hashes).                     |
| `periods`             | Período mensual con estado `open`, `closing`, `closed` o `purging`, arrastre y datos de cierre y reapertura.         |
| `reconciliations`     | Una conciliación por negocio y período, con la corrida activa.                                                       |
| `reconciliation_runs` | Cada corrida del motor (`queued`, `running`, `done`, `failed` o `superseded`) con su configuración y estadísticas.   |
| `matches`             | Emparejamientos de la corrida (`auto`, `suggested`, `confirmed` o `rejected`) con puntaje y desglose.                |
| `alerts`              | Alertas tipificadas con severidad, monto y motivo legible (`open`, `resolved` o `dismissed`).                        |
| `aliases`             | Equivalencias de nombres aprendidas de las decisiones del usuario.                                                   |
| `settings`            | Tolerancias del motor, comisiones por procesador y retención (con `version` para bloqueo optimista).                 |
| `exports`             | Exportaciones solicitadas (`queued`, `processing`, `done`, `failed` o `expired`) y su caducidad.                     |

## Reglas de negocio

**Motor de matching por etapas** (`src/engine/engine.ts`): primero las decisiones manuales heredadas, luego P0 (filtros), P1 (monto y referencia exactos), P2 (tolerancia de monto), P3a (comisión POS esperada), P3b (lote diario de tarjeta), P5 (suma de subconjuntos y rachas de efectivo), P4 (texto aproximado) y, por último, los sobrantes. La asignación es voraz con elección mutua.

| Puntaje | Resultado                                                    |
| ------- | ------------------------------------------------------------ |
| 85 o más | Match **automático** (`auto`)                               |
| 60 a 84  | Match **sugerido** (`suggested`), requiere revisión         |
| Menos de 60 | No se empareja; queda como alerta                        |

El puntaje combina monto (45), fecha (20), referencia (25) y comisión (10).

**Precisión medida** (`npm run accuracy`, dificultad `default`, 5 semillas): **93,66 %** automático, **99,85 %** de precisión y **97,59 %** de detección de errores sembrados. La dificultad `hard` da cifras menores; el detalle por dificultad está en `docs/PLAN.md`.

**Alertas y severidades:** los tipos son `pago_no_reportado`, `venta_sin_cobro`, `monto_alterado`, `fecha_fuera_de_rango`, `duplicado` y `pendiente_acreditacion`. La severidad es `low`, `medium`, `high` o `critical` según el monto (umbrales por defecto: Q500, Q5 000 y Q25 000).

**Períodos:**

- Estados: `open` → `closing` → `closed` (y `purging` mientras se purga por retención).
- Al cerrar (`owner`), un job crea los imports de arrastre en el mes siguiente con los pendientes y las alertas abiertas.
- Se puede reabrir con un motivo obligatorio (10 a 500 caracteres) si el período siguiente aún no está cerrado ni tiene una corrida en curso; al reabrir se recalcula el arrastre.
- No se puede importar ni revisar en un período que no esté `open` (`409 PERIOD_CLOSED`).

**Retención:** configurable en `settings` (12 meses por defecto). Un job diario de mantenimiento purga los períodos cerrados que superan el plazo.

**Otras reglas:** las transacciones son inmutables; el estado vive en `matches` y `alerts`; cada reejecución es una corrida nueva (`runId`) que hereda las decisiones manuales; los PATCH usan `version` (bloqueo optimista, `409 CONFLICT` si está desactualizada).

## Endpoints de la API

Todas las rutas de negocio cuelgan de `/api/v1`. Salvo `POST /auth/login`, todo exige sesión (deny-by-default). Los errores devuelven `{ "error": { "code", "message", "details", "requestId" } }`.

| Método   | Ruta                                  | Descripción                                                          | Autenticación         |
| -------- | ------------------------------------- | -------------------------------------------------------------------- | --------------------- |
| `GET`    | `/health`                             | Vida del proceso (sin prefijo `/api/v1`)                             | Ninguna               |
| `GET`    | `/ready`                              | Estado de MongoDB y Redis (sin prefijo `/api/v1`)                    | Ninguna               |
| `POST`   | `/api/v1/auth/login`                  | Inicia sesión y devuelve la cookie                                   | Ninguna               |
| `POST`   | `/api/v1/auth/logout`                 | Cierra la sesión                                                     | Sesión                |
| `GET`    | `/api/v1/auth/me`                     | Usuario de la sesión actual                                          | Sesión                |
| `GET`    | `/api/v1/templates`                   | Lista plantillas                                                     | Sesión                |
| `GET`    | `/api/v1/templates/:id`               | Detalle de una plantilla                                             | Sesión                |
| `POST`   | `/api/v1/templates`                   | Crea una plantilla                                                   | `owner`               |
| `PATCH`  | `/api/v1/templates/:id`               | Actualiza una plantilla                                              | `owner`               |
| `DELETE` | `/api/v1/templates/:id`               | Elimina una plantilla                                                | `owner`               |
| `POST`   | `/api/v1/imports/preview`             | Vista previa de un archivo con una plantilla                         | Sesión                |
| `POST`   | `/api/v1/imports`                     | Sube un archivo y encola su normalización                            | Sesión                |
| `POST`   | `/api/v1/imports/direct/token`        | Permiso firmado para subir el archivo directo a Vercel Blob (ruta fijada por el servidor, 20 MB, 5 min); con disco, 409 `DIRECT_UPLOAD_DISABLED` | `owner` |
| `POST`   | `/api/v1/imports/direct`              | Registra lo subido con ese permiso (una sola vez): mismas revisiones que `POST /imports` y encola la normalización | `owner` |
| `GET`    | `/api/v1/imports/:id`                 | Estado de una importación                                            | Sesión                |
| `GET`    | `/api/v1/jobs/:id`                    | Estado de un job (`normalize`, `match`, `export` o `maintenance`)    | Sesión                |
| `POST`   | `/api/v1/reconciliations`             | Crea una conciliación y encola el job `match`                        | Sesión                |
| `GET`    | `/api/v1/reconciliations/:id`         | Detalle de la conciliación y de su corrida activa                    | Sesión                |
| `POST`   | `/api/v1/reconciliations/:id/rerun`   | Reejecuta el motor como corrida nueva                                | Sesión                |
| `GET`    | `/api/v1/reconciliations/:id/matches` | Lista los matches de la corrida activa (paginación por cursor)       | Sesión                |
| `POST`   | `/api/v1/reconciliations/:id/matches` | Crea un match manual                                                 | Sesión                |
| `GET`    | `/api/v1/reconciliations/:id/alerts`  | Lista las alertas de la corrida activa, con filtros y cursor         | Sesión                |
| `GET`    | `/api/v1/reconciliations/:id/transactions` | Lista los movimientos sin pareja, con búsqueda y cursor              | Sesión                |
| `POST`   | `/api/v1/reconciliations/:id/exports` | Solicita una exportación (`xlsx` o `pdf`)                            | Sesión                |
| `GET`    | `/api/v1/matches/:id`                 | Detalle de un match                                                  | Sesión                |
| `PATCH`  | `/api/v1/matches/:id`                 | Confirma, rechaza o reempareja (con `version`)                       | Sesión                |
| `GET`    | `/api/v1/exports/:id`                 | Estado de una exportación                                            | Sesión                |
| `GET`    | `/api/v1/exports/:id/download`        | Descarga el archivo exportado                                        | Sesión                |
| `GET`    | `/api/v1/aliases`                     | Lista alias                                                          | Sesión                |
| `POST`   | `/api/v1/aliases`                     | Crea un alias                                                        | `owner`               |
| `DELETE` | `/api/v1/aliases/:id`                 | Elimina un alias                                                     | `owner`               |
| `GET`    | `/api/v1/settings`                    | Configuración efectiva (tolerancias, comisiones y retención)         | Sesión                |
| `PUT`    | `/api/v1/settings`                    | Reemplaza la configuración (con `version`)                           | `owner`               |
| `GET`    | `/api/v1/periods`                     | Lista períodos                                                       | Sesión                |
| `POST`   | `/api/v1/periods`                     | Crea un período                                                      | Sesión                |
| `GET`    | `/api/v1/periods/:id`                 | Detalle de un período con sus contadores                             | Sesión                |
| `POST`   | `/api/v1/periods/:id/close`           | Cierra el período con arrastre de pendientes (`202`)                 | `owner`               |
| `POST`   | `/api/v1/periods/:id/reopen`          | Reabre el período con `version` y `reason`                           | `owner`               |

## Seguridad

- **Sesión:** token opaco de 256 bits en la cookie `__Host-cf_sid` (`HttpOnly; Secure; SameSite=Strict`); en Redis solo se guarda su SHA-256. Un usuario desactivado pierde el acceso al instante.
- **Contraseñas:** argon2; el login usa un hash ficticio si el correo no existe, de modo que el tiempo y el `401` son iguales.
- **Deny-by-default:** todo `/api/v1` va detrás de `requireAuth`, salvo el login; los roles se aplican con `requireRole('owner')`.
- **CORS y Origin:** lista blanca de orígenes (nunca `*`); además se rechazan con `403` los métodos que mutan con un `Origin` fuera de la lista.
- **Entrada validada:** toda entrada pasa por Zod con `.strict()`; `sanitizeFilter` está activo en Mongoose y el parser de query es `simple`.
- **Límites de peticiones en Redis:** límite general, del login y de subidas por usuario y hora.
- **Subidas:** nombre UUID, límite de tamaño, verificación de magic bytes, pre-análisis de zip y lector XLSX que rechaza DOCTYPE; el archivo crudo se borra tras normalizar y nunca se guarda la fila cruda.
- **Exportaciones:** escape de fórmulas en las celdas de texto del XLSX.
- **Errores:** nunca exponen la traza ni el contenido de las celdas.
- **Infraestructura:** puertos de Docker solo en `127.0.0.1`, Redis con `requirepass` y MongoDB con autenticación; la aplicación no usa el usuario root.
- **Logs:** pino con `redact` de datos sensibles.
- **Cadena de suministro:** scripts de instalación denegados y `npm audit --audit-level=high` en el CI.
- **Secretos:** `.env` no se versiona y `.env.example` no contiene valores reales.

## Comandos disponibles

| Comando                                                                                | Descripción                                                                                 |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `npm run dev`                                                                          | API en modo desarrollo con recarga (`tsx watch`).                                           |
| `npm run dev:worker`                                                                   | Workers en modo desarrollo con recarga.                                                     |
| `npm run build`                                                                        | Compila a `dist/` (`tsc -p tsconfig.build.json`).                                           |
| `npm start` / `npm run start:worker`                                                   | Arranca la API o los workers compilados.                                                    |
| `npm run user:create -- --email <correo> --name <nombre> --role <owner\|reviewer>`      | Crea un usuario (pide la contraseña).                                                       |
| `npm run user:password -- --email <correo>`                                            | Cambia la contraseña (la pide) y cierra las sesiones abiertas del usuario.                  |
| `npm run db:seed`                                                                      | Siembra las plantillas de sistema (idempotente; la API también lo hace al arrancar).        |
| `npm run typecheck`                                                                    | Revisa los tipos (`tsc --noEmit`).                                                          |
| `npm run lint`                                                                         | ESLint.                                                                                     |
| `npm test` / `npm run test:watch`                                                      | Pruebas con Vitest, una vez o en modo vigilancia.                                           |
| `npm run test:slow`                                                                    | Prueba de carga de 50 000 filas (CSV y XLSX) midiendo memoria y tiempo.                     |
| `npm run demo:generate -- --seed 42 --sales 50000 --difficulty default --period 2026-11 --out <carpeta>` | Genera datos demo deterministas.                                          |
| `npm run bench`                                                                        | Mide el job `match` con datos demo; falla si pasa de 30 s.                                  |
| `npm run accuracy`                                                                     | Mide precisión y detección del motor contra la verdad de referencia.                        |
| `npm audit --audit-level=high`                                                         | Auditoría de dependencias (debe salir limpia).                                              |

## Pruebas

Con Redis en marcha (`docker compose up -d redis`), ejecuta toda la suite:

```bash
npm test
```

Las pruebas usan **Vitest**, **Supertest** y **mongodb-memory-server** (ReplSet). **Requieren un Redis real**: usan `TEST_REDIS_URL` o, si no existe, `REDIS_URL` de `.env` con la base **15**, que se vacía (`FLUSHDB`) al inicio de cada archivo. Los archivos de prueba corren en serie. El CI (`.github/workflows/ci.yml`) levanta un Redis de servicio y ejecuta `typecheck`, `lint`, `test`, `build` y `npm audit --audit-level=high` en cada Pull Request y push hacia `dev` y `main`.

Pruebas de rendimiento y precisión (más lentas, fuera de `npm test`):

```bash
npm run test:slow   # 50 000 filas CSV y XLSX midiendo RSS y tiempo
npm run bench       # job match con ~114 000 ventas; falla si pasa de 30 s
npm run accuracy    # 5 semillas x 3 dificultades; sale con 1 si no cumple las metas
```

### Demo con datos generados

El generador crea un extracto bancario, un reporte de ventas y la verdad de referencia con una semilla fija, de modo que el resultado es reproducible:

```bash
npm run demo:generate -- --seed 42 --sales 50000 --difficulty default --period 2026-11 --out demo-data/demo
```

Produce `banco.csv`, `ventas.xlsx` y `ground-truth.json`. Las dificultades son `easy`, `default` y `hard`. Por defecto escribe en `demo-data/`, que Git ignora. Las tarifas de comisión del demo son inventadas, solo para pruebas.

## Convenciones de código

Para mantener el proyecto limpio y legible:

- TypeScript estricto y módulos ES; imports relativos con extensión `.js`.
- Errores con `throw` de `AppError` / `Errors.*`; el manejador responde el formato estándar y nunca expone la traza.
- Toda entrada pasa por `validate({ body, query, params })` con Zod y bodies `.strict()`; nada crudo hacia Mongoose.
- Los operadores construidos por el servidor van con `mongoose.trusted({...})` porque `sanitizeFilter` está activo.
- `businessId` en todos los documentos y primero en los índices.
- Jobs con payload solo de IDs y `jobId` determinista con `-` (BullMQ prohíbe `:`), idempotentes.
- Dinero en centavos enteros; fechas en UTC.
- `no-console` y prohibido `process.env` fuera de `src/config/env.ts` (lo vigila ESLint).

## Convención de commits

Se usa el formato `feat(<ámbito>): <explicación>` para funcionalidades nuevas y `fix(<ámbito>): <explicación>` para correcciones, en español y sin atribuciones automáticas:

```text
feat(ci): agrega workflow de ci para proteger las ramas main y dev
feat(base): agrega fundaciones de la api con auth, salud, colas y tests
fix(matching): sube la detección de errores sembrados del motor
```

## Cómo contribuir

1. Crea una nueva rama a partir de `dev` (nunca trabajes directo sobre `dev` ni `main`):

```bash
git switch dev && git pull
git switch -c feat/nueva-funcionalidad
```

2. Realiza tus cambios siguiendo las convenciones y añade o actualiza las pruebas.
3. Verifica que todo pase en verde (con Redis en marcha):

```bash
npm run lint && npm run typecheck && npm test
```

4. Guarda y sube tus cambios:

```bash
git add .
git commit -m "feat(<ámbito>): describir nueva funcionalidad"
git push -u origin feat/nueva-funcionalidad
```

5. Abre un Pull Request hacia la rama `dev`. El check `ci` debe pasar antes de integrar.

## Autor

- **Nombre:** José Guillermo Rodríguez Samcam
- **Proyecto:** CuadreFlow, conciliación bancaria (Backend)
- **GitHub:** [https://github.com/joguisam-gt](https://github.com/joguisam-gt)

## Licencia

Este es un repositorio **privado**. Todos los derechos reservados: el proyecto no se distribuye bajo ninguna licencia de código abierto y no incluye un archivo `LICENSE`.

---

## Lista de verificación antes de entregar

- [x] El nombre y la descripción del proyecto están completos.
- [x] Las tecnologías utilizadas están actualizadas.
- [ ] Las instrucciones de instalación y ejecución funcionan.
- [x] Las variables de entorno están documentadas sin valores reales.
- [x] La estructura corresponde al proyecto real.
- [x] Las funcionalidades y reglas de negocio están descritas.
- [x] El modelo de datos y los endpoints de la API están documentados.
- [x] Las pruebas se pueden ejecutar con `npm test`.
- [ ] Los enlaces funcionan.
- [x] No se incluyeron contraseñas, tokens ni datos privados.
- [x] Los datos del autor están completos.
