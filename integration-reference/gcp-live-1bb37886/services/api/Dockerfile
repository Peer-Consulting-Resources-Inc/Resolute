# Cloud Run data-API service (ADR 0002, B2), and its email drain (the same
# image, command `node src/notifyJob.js immediate|digest`). Isolated from the
# frontend -- its dependencies live in this service's own package.json, so the
# Vercel build never sees pg / firebase-admin / express.
#
# Build from the REPOSITORY ROOT (the drain reuses services/notify):
#   docker build -f services/api/Dockerfile .
# Only the paths copied below enter the image (no .env, no other service).
# Node 22 LTS: Node 20 reached end of life on 2026-04-30.
FROM node:22-alpine
WORKDIR /app

# package-lock.json pins every transitive version, so each build installs the
# same tree. No install scripts are needed (the only one, protobufjs's, is skipped).
COPY services/api/package.json services/api/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY services/api/src ./src
# The email renderer and providers (src/notifyJob.js imports ../../notify): no
# dependencies of their own beyond Node; the Supabase store is never loaded here.
COPY services/notify/index.js services/notify/render.js services/notify/types.js services/notify/store.js /notify/
COPY services/notify/providers /notify/providers
RUN printf '{ "type": "module", "private": true }\n' > /notify/package.json

# NODE_ENV=production turns on the start-up requirements in src/config.js: the
# database location, FIREBASE_PROJECT_ID and DOCUMENTS_BUCKET must be set, and
# the Firebase Auth emulator is refused (the drain checks its own settings,
# src/notifyJob.js). No credential is ever part of the image: DB_PASSWORD (and
# the SES keys) come from Secret Manager, Google APIs use the service account.
RUN chmod -R a+rX /app /notify
ENV NODE_ENV=production
# Unprivileged at run time; the files stay root-owned and read-only to it.
USER node
# Cloud Run routes traffic to $PORT (defaults to 8080).
EXPOSE 8080
CMD ["node", "src/index.js"]
