# Imagen única para `api` y `worker` (solo cambia el comando). Node 22 sobre Debian (glibc):
# argon2 trae su binario precompilado (prebuilds/), así que no hace falta ningún install script.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.docker.json ./
COPY src ./src
COPY scripts/*.ts ./scripts/
# Salida: dist/src/{server,worker}.js y dist/scripts/*.js (create-user, set-password, seed) (sin tsx).
RUN npx tsc -p tsconfig.docker.json

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Directorios compartidos API <-> worker; el volumen nombrado hereda este dueño (uid 1000).
RUN mkdir -p /data/uploads /data/exports && chown -R node:node /data \
    # Comprueba de verdad que el binario nativo de argon2 carga y hashea.
    && node -e "import('argon2').then(async a=>{const h=await a.hash('comprobacion-12345');if(!(await a.verify(h,'comprobacion-12345')))process.exit(1)}).catch(e=>{console.error(e);process.exit(1)})"
USER node
EXPOSE 4000
CMD ["node", "dist/src/server.js"]
