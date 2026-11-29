# One image for staging and production (lab 4, adr/0008). The container migrates the schema on
# start (MIGRATE_ON_START) with the same code everywhere, so a migration that succeeded on staging
# runs the same way on production. CI never talks to those databases.

FROM node:24-alpine AS build
WORKDIR /app
# npm workspaces (lab 5): every workspace manifest must be present for `npm ci`.
COPY package.json package-lock.json ./
COPY packages/delivery-engine/package.json ./packages/delivery-engine/
# --ignore-scripts: the `prepare` script installs git hooks, which a build has no use for.
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY packages/delivery-engine/tsconfig.json packages/delivery-engine/tsconfig.build.json ./packages/delivery-engine/
COPY packages/delivery-engine/src ./packages/delivery-engine/src
COPY src ./src
RUN npm run build

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/delivery-engine/package.json ./packages/delivery-engine/
# Links node_modules/@uw/delivery-engine to the workspace; only its compiled dist is shipped.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/packages/delivery-engine/dist ./packages/delivery-engine/dist
COPY --from=build /app/dist ./dist
COPY migrations ./migrations

# The commit this image was built from; /version reports it (CD waits for it to change).
ARG GIT_SHA=unknown
ENV APP_GIT_SHA=$GIT_SHA \
    MIGRATE_ON_START=true \
    HTTP_HOST=0.0.0.0 \
    HTTP_PORT=3000

USER node
EXPOSE 3000
CMD ["node", "dist/app/start.main.js"]
