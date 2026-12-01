#!/usr/bin/env bash
# Bootstrap a NEW, EMPTY database on Cloud SQL: roles and the auth shim, the
# existing schema, then the post-migration cleanup. Any failing statement aborts
# with a nonzero exit. It refuses a database that already holds tables, views or
# sequences -- it creates a schema, it never alters one that has data.
#
# Credentials come from the environment only -- DB_USER, DB_PASS, DB_NAME,
# BUCKET_NAME -- so nothing secret is ever written into this repository. Run it
# by hand from a trusted shell (read DB_PASS with `read -rs DB_PASS; export
# DB_PASS` so it stays out of the shell history); the admin login's own password
# comes from PGPASSWORD / ~/.pgpass or the prompt. Needs psql and python3.
#
# Connect through the Cloud SQL Auth Proxy rather than exposing the instance:
#   cloud-sql-proxy "$PROJECT:$REGION:resolute-db-instance" --port 5432 &
set -euo pipefail

: "${DB_USER:?set DB_USER}"
: "${DB_PASS:?set DB_PASS}"
: "${DB_NAME:?set DB_NAME}"          # resolute_prod
: "${BUCKET_NAME:?set BUCKET_NAME}"
PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5432}"
ADMIN_USER="${ADMIN_USER:-postgres}"  # only for bootstrap, never for the app

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(dirname "$here")"

echo "==> bootstrapping ${DB_NAME} on ${PGHOST}:${PGPORT}"

# A fresh database only: anything beyond the system catalogs means it is not.
existing="$(psql -X -v ON_ERROR_STOP=1 -h "$PGHOST" -p "$PGPORT" -U "$ADMIN_USER" -d "$DB_NAME" -tA -c \
  "select count(*) from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(toast|temp)'
      and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')")"
if [ "$existing" != "0" ]; then
  echo "refusing: ${DB_NAME} already holds ${existing} table(s), view(s) or sequence(s);" \
       "bootstrap only a new, empty database" >&2
  exit 1
fi

# Roles, the auth shim and grants. resolute.app_user is read by the script.
PGOPTIONS="-c resolute.app_user=${DB_USER}" \
  psql -v ON_ERROR_STOP=1 -h "$PGHOST" -p "$PGPORT" -U "$ADMIN_USER" -d "$DB_NAME" \
       -f "$here/01_bootstrap.sql"

# The app login's password, as a SCRAM-SHA-256 verifier computed here (what
# Postgres stores anyway): the password never appears on a command line (ps,
# /proc/<pid>/cmdline) nor in the SQL the server receives and may log -- python3
# reads DB_PASS from its environment and writes one ALTER ROLE to psql's stdin.
scram_sql='
import base64, hashlib, hmac, os, sys
pw, user = os.environ["DB_PASS"], os.environ["DB_USER"]
if len(pw) < 16 or not (pw.isascii() and pw.isprintable()):
    sys.exit("DB_PASS must be at least 16 printable ASCII characters")
salt, rounds = os.urandom(16), 4096
salted = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt, rounds)
key = lambda label: hmac.new(salted, label, "sha256").digest()
b64 = lambda raw: base64.b64encode(raw).decode()
verifier = "SCRAM-SHA-256$%d:%s$%s:%s" % (rounds, b64(salt), b64(hashlib.sha256(key(b"Client Key")).digest()), b64(key(b"Server Key")))
print("alter role \"%s\" with password \x27%s\x27;" % (user.replace("\"", "\"\""), verifier))
'
DB_USER="$DB_USER" DB_PASS="$DB_PASS" python3 -I -c "$scram_sql" \
  | psql -X -q -v ON_ERROR_STOP=1 -h "$PGHOST" -p "$PGPORT" -U "$ADMIN_USER" -d "$DB_NAME"

# The schema itself: the same migrations that run on Supabase, in version order.
for f in "$repo"/supabase/migrations/*.sql; do
  echo "==> $(basename "$f")"
  psql -v ON_ERROR_STOP=1 -h "$PGHOST" -p "$PGPORT" -U "$ADMIN_USER" -d "$DB_NAME" -f "$f"
done

# Drop what only made sense on Supabase -- including the temporary storage stub
# from 01_bootstrap.sql -- and assert RLS is on. Part of every bootstrap.
echo "==> 02_post_migrate.sql"
PGOPTIONS="-c resolute.app_user=${DB_USER}" \
  psql -v ON_ERROR_STOP=1 -h "$PGHOST" -p "$PGPORT" -U "$ADMIN_USER" -d "$DB_NAME" \
       -f "$here/02_post_migrate.sql"

echo "==> done. Bucket for document storage: ${BUCKET_NAME}"
echo "    The app must connect as ${DB_USER}, never as ${ADMIN_USER}:"
echo "    a superuser bypasses RLS and every access rule in this schema with it."
