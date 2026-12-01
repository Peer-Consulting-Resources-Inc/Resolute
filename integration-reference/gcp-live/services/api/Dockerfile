# Cloud Run data-API service (ADR 0002, B2). Isolated from the frontend — its
# dependencies live in this service's own package.json, not the app's, so the
# Vercel build never sees pg / firebase-admin / express.
# Node 22 LTS: Node 20 reached end of life on 2026-04-30.
FROM node:22-alpine
WORKDIR /app

# package-lock.json pins every transitive version, so each build installs the
# same tree. No install scripts are needed (the only one, protobufjs's, is skipped).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY src ./src

# NODE_ENV=production turns on the start-up requirements in src/config.js: the
# database location, FIREBASE_PROJECT_ID and DOCUMENTS_BUCKET must be set, and
# the Firebase Auth emulator is refused. No credential is ever part of the
# image: DB_PASSWORD comes from Secret Manager, Google APIs use the service
# account (Application Default Credentials).
ENV NODE_ENV=production
# Unprivileged at run time; the files stay root-owned and read-only to it.
USER node
# Cloud Run routes traffic to $PORT (defaults to 8080).
EXPOSE 8080
CMD ["node", "src/index.js"]
