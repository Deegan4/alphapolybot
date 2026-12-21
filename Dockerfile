# The hosted dry-run bot (src/server). See docs/HOSTING.md.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY vite.server.config.ts tsconfig.json tsconfig.node.json ./
COPY src ./src
RUN npm run build:server

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data
# The bundle is ESM and has its dependencies inlined: no node_modules here
RUN echo '{"type":"module"}' > package.json
COPY --from=build /app/dist-server ./dist-server
CMD ["node", "dist-server/main.js"]
