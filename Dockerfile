# One image for staging and production (lab 4, adr/0008). The container migrates the schema on
# start (MIGRATE_ON_START) with the same code everywhere, so a migration that succeeded on staging
# runs the same way on production. CI never talks to those databases.

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: the `prepare` script installs git hooks, which a build has no use for.
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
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
