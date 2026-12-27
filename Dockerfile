# Website build of Sales Inventory Pro (Railway, or any Docker host).
# Data lives in Supabase (DATABASE_URL). Without it, a local database is kept in DATA_DIR.
FROM node:22-slim AS build
WORKDIR /app
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm run build:server

FROM node:22-slim
WORKDIR /app

COPY package.json package-lock.json ./
ARG VITE_API_URL
ENV VITE_API_URL=$VITE_API_URL
RUN npm run build
RUN npm ci --omit=dev && npm cache clean --force
ENV NODE_ENV=production ELECTRON_SKIP_BINARY_DOWNLOAD=1 DATA_DIR=/data PORT=3000
ARG VITE_API_URL
ENV VITE_API_URL=$VITE_API_URL
RUN npm run build
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
RUN mkdir -p /data && chown node:node /data
EXPOSE 3000
USER node
CMD ["node", "dist-server/index.cjs"]
