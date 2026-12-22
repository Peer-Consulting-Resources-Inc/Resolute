# Cloud SQL / GCP bootstrap

The database half of moving the portal off Supabase onto Cloud SQL, Firebase
Auth and Cloud Storage, proven against a real Postgres. The production portal
still talks to Supabase; the GCP stack (`VITE_BACKEND=gcp`, `services/api`) runs
locally and is prepared for a first staging deployment
(`docs/STAGING-DEPLOYMENT.md`) — nothing here has been run against a live
instance.

## Order

```bash
# A NEW, EMPTY database only: bootstrap.sh refuses one that already holds a
# table, view or sequence (it never alters a database that has data).
export DB_USER=resolute_app DB_NAME=<new database> BUCKET_NAME=…
read -rs DB_PASS && export DB_PASS   # 16+ printable ASCII; kept out of history
cloud-sql-proxy "$PROJECT:$REGION:$INSTANCE" --port 5432 &
./gcp/bootstrap.sh                                  # runs all three steps below
psql -v ON_ERROR_STOP=1 -d "$DB_NAME" -f gcp/verify_bootstrap.sql   # read-only check
# DISPOSABLE test databases only (writes fixtures; refuses without the flag):
psql -v ON_ERROR_STOP=1 -v disposable_test_db=1 -v app_user="$DB_USER" -d "$TEST_DB" -f gcp/test_security.sql
```

1. `01_bootstrap.sql` — the `anon` / `authenticated` / `service_role` roles the
   existing GRANTs name, the fail-closed `auth.uid()` shim the policies call,
   the `auth.users` identity-mapping table, the app login (refused if it
   already exists with any extra power), the `auth.resolve_app_user()` identity
   resolver, and a **temporary**
   `storage.buckets` / `storage.objects` stub so the two migrations that touch
   Supabase Storage apply unchanged.
2. `supabase/migrations/*.sql` — unchanged, in version order.
3. `02_post_migrate.sql` — drops what only made sense on Supabase, including the
   whole `storage` schema (stub and its policies), asserts RLS is on, hardens
   the guards and definer search paths, closes the direct profile write paths,
   creates the account primitives `auth.provision_app_user()` and
   `auth.activate_app_user()`, (section 10) the order-document table,
   functions and workflow guard, (section 11) server-set message
   authorship, the trigger-written activity trail and in-app notifications,
   (section 12) the client's payment report and the billing owner's
   verification, (section 13) account editing and deactivation /
   reactivation, (section 14) the company profile, client contacts and a
   client directory scoped to Admin and each client's own company, and
   (section 15) payment terms and statements, vendor payouts and
   subscriptions, message attachments, notification preferences and the staff
   email fan-out with its drain.

**An already-bootstrapped database** (e.g. staging bootstrapped from an
earlier commit) takes new sections by re-running the file — additive and
idempotent, no existing row is rewritten:

```bash
PGOPTIONS="-c resolute.app_user=$DB_USER" psql -v ON_ERROR_STOP=1 -d "$DB_NAME" -f gcp/02_post_migrate.sql
psql -v ON_ERROR_STOP=1 -d "$DB_NAME" -f gcp/verify_bootstrap.sql
```

(Verified locally: a database bootstrapped at `d91e3279` with fixture data,
then upgraded — verify and `test_security.sql` pass, order rows byte-identical.)

Every step runs with `ON_ERROR_STOP=1` under `set -euo pipefail`: the first
failing statement stops the bootstrap with a nonzero exit.
`verify_bootstrap.sql` then confirms the stub is gone, the application tables
and core guards exist, and every public table has RLS enabled.

**The live database** never takes a whole file again: it takes the guarded
migrations in `gcp/migrations/`, one at a time. `20261222000000` (order
documents: plain text, 100 MB) comes with a read-only check and a rollback of the
same name in `gcp/checks/` and `gcp/rollback/`. From the repository root, with
`PGHOST`, `PGPORT`, `PGUSER` and `PGDATABASE` set and a user who is a member of
the role that owns `public.order_documents`:

```bash
T=integration-reference/gcp-live-1bb37886/gcp; N=20261222000000_document_types_and_sizes.sql
psql -X -v phase=before -f $T/checks/$N                                   # note FINGERPRINT=...
gcp/migrate.sh --app-user <api login> $T/migrations/$N                    # dry run, rolled back
CONFIRM_DATABASE=resolute_live RESOLUTE_CHANGE_APPROVAL=<reference> \
  gcp/migrate.sh --apply --app-user <api login> $T/migrations/$N
psql -X -v phase=after -v before='<fingerprint>' -f $T/checks/$N          # CHECK_RESULT=PASS
```

`migrate.sh` brackets every run with the fee migration's preflight, which this one
does not need. Without it, `psql -X -f $T/migrations/$N` is the dry run and
`psql -X -v apply=true -v confirm_db=resolute_live -f $T/migrations/$N` applies; the
rollback file takes the same two forms (then check with `phase=rolledback`).
The migration refuses a database whose two functions or two checks differ from the
live ones, one it was already applied to, and one bootstrapped from this
`02_post_migrate.sql`, which already carries the new limits.

## What was actually verified

On PostgreSQL 15 (the live instance's major version), fresh databases, run both
by a local superuser **and** by a *simulated* Cloud SQL admin — a non-superuser
with CREATEROLE/CREATEDB, member of a `cloudsqlsuperuser` role. The simulation
is not Cloud SQL itself; the real instance is still unverified.

- `bootstrap.sh` applies all **47** migrations plus `02_post_migrate.sql` with
  zero errors either way: **15 tables, 39 policies, 66 functions**, RLS on all
  15 tables. Nothing in it needs superuser or BYPASSRLS.
- The `public` schema is identical to a run that applies every non-storage
  statement without the stub, and to the pre-hardening bootstrap — the stub and
  the security changes below alter nothing in `public`.
- `verify_bootstrap.sql` and `test_security.sql` pass for both admins.

Earlier, on Postgres 17 at 30 migrations, RLS was measured through injected
claims:

  | session | profiles | clients (PII) | directory |
  | --- | --- | --- | --- |
  | client | 1 (own) | 1 (own) | — |
  | screener | 2 (roster) | **0** | 2 |
  | superuser, same claims | 2 | **2** | — |

## Security model

- **No BYPASSRLS anywhere.** `service_role` is NOLOGIN, has no BYPASSRLS and no
  members — only a GRANT target for the migrations. The migrations' SECURITY
  DEFINER functions read past RLS as **table owner** (no table FORCEs RLS).
- **The app login is created by `01_bootstrap.sql`, in SQL** — `LOGIN NOINHERIT`,
  no SUPERUSER / BYPASSRLS / CREATEROLE / CREATEDB, member of exactly
  `authenticated` and `anon`, owning nothing. Never create it through the Cloud
  SQL API (Terraform `google_sql_user`, console, gcloud): those users get
  `cloudsqlsuperuser` + CREATEROLE, and in PostgreSQL 15 CREATEROLE can grant
  itself any non-superuser role. A pre-existing login with any other shape —
  or a compatibility role with LOGIN/BYPASSRLS/memberships — **stops the
  bootstrap and is not altered**; drop it and re-run.
- **Identity lookup:** `auth.resolve_app_user(firebase_uid)` → `(id, role,
  status)`, exact match, at most one row; SECURITY DEFINER owned by the table
  owner, `search_path = pg_catalog, pg_temp`, EXECUTE for the app login only.
  `auth.users` is readable by no application role.
- **`auth.uid()` fails closed.** No `sub` in the transaction's claims → NULL only
  for operator sessions (superuser or the CREATEROLE admin, as the migrations'
  "trusted maintenance" checks expect); every other login gets an error —
  fresh or reused connection, after commit or rollback, inside SECURITY
  DEFINER functions. *Assumption:* whoever runs the bootstrap and migrations
  holds CREATEROLE (Cloud SQL's `postgres` user does).
- **No claim-controlled escape hatch.** Any session can set the custom setting
  `request.jwt.claim.role`, so `02_post_migrate.sql` replaces
  `can_confirm_payments()` and `profiles_guard_privilege_columns()` with GCP
  versions that ignore it: payments are confirmed only by a profile with
  `can_confirm_payments`; protected profile columns change only in operator
  sessions. Same owner, grants and triggers; `search_path = pg_catalog, pg_temp`.
  `verify_bootstrap.sql` fails if any function still reads the claim role.
- **Temporary objects cannot shadow anything.** Every SECURITY DEFINER function
  pins a search path of trusted schemas with `pg_temp` last (`02_post_migrate.sql`
  moves the migrations' `search_path = public` to `pg_catalog, public, pg_temp`;
  function and operator lookup is unchanged), and `TEMPORARY` on the database is
  revoked from PUBLIC, so no application role can create temporary tables or
  types at all. `verify_bootstrap.sql` fails on any definer function -- including
  one a future migration adds -- without such a path, and on any untrusted role
  holding TEMP or CREATE in `public`.
- **Accounts are created and activated only through two database primitives**
  (`02_post_migrate.sql` section 7). `auth.provision_app_user(firebase_uid,
  email, role, name, client_code, super_admin, can_confirm_payments,
  permissions) → uuid` inserts the UID mapping and a **`pending`** profile in
  one statement and returns the generated `profiles.id`;
  `auth.activate_app_user(id)` moves `pending → active` (idempotent) and
  returns the Firebase UID for the backend to enable. Both authorize from the
  caller's own profile row (share-locked), never from claims, against
  `auth.account_required_authority()` — the one statement of the rules: an
  **active admin** for client and production `user` accounts; a **super
  admin** for admin accounts, `super_admin`, and elevated or cross-role
  capability grants; the **billing owner** (super admin holding
  `can_confirm_payments`) for billing. A NULL operator identity is refused.
  Unknown roles, capabilities, scopes and client codes are refused; an existing
  UID or email is refused and left untouched. SECURITY DEFINER owned by the
  table owner, `search_path = pg_catalog, pg_temp`, EXECUTE for `authenticated`
  only. Activation passes the privilege guard with an owner-only, per-transaction
  row in `auth.profile_privileged_changes` — no application role can write it.
- **Profiles are created and removed only by provisioning** (section 8), in
  three independent layers: no application role holds INSERT or DELETE on
  `profiles` (UPDATE of `name` only), the `profiles_admin_write` FOR ALL policy
  is gone, and triggers refuse INSERT / DELETE / TRUNCATE unless run by the
  table owner and freeze `id`, `email` and `created_at` outside operator
  sessions. No application role holds TRUNCATE (which ignores RLS),
  REFERENCES or TRIGGER on any public table, and the default privileges no
  longer hand them out.
- **Role helpers answer only for active accounts** (section 9): `is_admin()`,
  `is_staff()`, `is_super_admin()`, `can_work_production()`, `my_role()`,
  `my_client_code()` and `can_confirm_payments()` ignore a profile that is not
  `active`, so claims naming a pending or deactivated account hold no role.

- `bootstrap.sh` sets the app login's password as a SCRAM-SHA-256 verifier
  computed client-side (python3 reads `DB_PASS` from its environment and pipes
  one `ALTER ROLE` into psql): the password is on no command line and never
  reaches the server — only the verifier, which is what Postgres stores (and
  what a `log_statement` of `ddl`/`mod`/`all` would log).

**Unresolved (not changed here):**

- **Supabase still has the DELETE + INSERT escalation** that section 8 closes
  here: the same `profiles_admin_write` policy and UPDATE-only guard let any
  admin delete a profile and re-insert it with elevated columns through
  PostgREST, and the blanket table grants include TRUNCATE. Fixing production
  needs its own Supabase migration (outside this layer).
- No deactivation, edit or removal primitive yet (only provision and activate);
  order intake is still `service_role`-only (`intake_create_order`).

## Provisioning orchestration (`services/api/src/provisioning.js`)

Firebase and PostgreSQL share no transaction, so the API orders the steps so
that **every partial state is unusable**: the gate admits only a token from an
enabled Firebase account whose profile is `active`, so a disabled Firebase
account or a `pending` profile can never sign in, whatever else failed.
Steps 1–4 are implemented (`/api/admin/users`, see `services/api/README.md`) and
used by the frontend's GCP mode (Admin → Users). Step 5 exists only as Firebase's
own password-reset email, requested from the browser (`sendPasswordResetEmail`)
after activation; it is untested against a real Firebase project, and there is
no invitation email or reconciliation job.

1. **Authorize** the request: a dry run of `auth.provision_app_user` with a
   throwaway UID, rolled back — the database's own decision on the caller, the
   rules, the input and an unused email, before anything exists in Firebase.
   Step 3 decides again.
2. **Create the Firebase account disabled** — `createUser({ email, disabled:
   true })`, no password — tagged with the custom claim
   `resoluteProvisioning: 1` (the API never authorizes on token claims).
   Failure here: nothing exists in the database; if the account was created
   but could not be tagged it is deleted (created in this request, still
   disabled, unmapped).
3. **Provision** — `auth.provision_app_user(uid, …)` inside the admin's
   `withUserClaims` transaction: mapping + `pending` profile, atomic. On any
   failure (database error, refused because the admin's rights changed since
   step 1, duplicate) the Firebase account stays disabled and unmapped; the
   request may delete it **only** under the deletion rule below.
4. **Activate** — a separate, explicit, re-authorized step: first the database
   (`auth.activate_app_user`: the caller's current rights against the
   account's stored privileges, then `pending → active`), then — only if the
   Firebase account's email still matches the profile — `updateUser(uid, {
   disabled: false })` and the tag is dropped. If enabling fails the profile is
   active but the account is still disabled — still unusable; retry is
   idempotent.
5. **Invite** (partial: Firebase's reset email only, see above) — only after activation: a password-setup (reset) link from
   `generatePasswordResetLink`, sent to the account's own address. The link is
   a credential: never returned in an API response (unlike today's
   `api/admin/users.js`), never logged, short-lived; a resend generates a new
   one.

- **Duplicate submissions.** Firebase refuses a second account for an email;
  the database refuses a mapped UID or a used email (serialized, so
  concurrent requests cannot both pass). A retry finding an existing Firebase
  account resolves it by state: unmapped, disabled, never signed in and tagged
  by this flow → adopt it (step 3); anything else → 409, untouched.
- **Unknown database outcome** (e.g. the connection drops at COMMIT): the
  mapping is looked up; if it exists the request succeeded, otherwise the
  Firebase account is released as below and the client gets 503 (safe to
  retry).
- **Retry and reconciliation.** Every step is safe to repeat. A periodic job
  lists disabled, tagged, unmapped Firebase accounts older than a grace period
  (deletes them) and `pending` profiles older than N days or whose Firebase
  account is gone (reports them; nothing in the database is deleted
  automatically).
- **Never delete the wrong account.** Compensation and reconciliation delete a
  Firebase account only if all hold: this flow created it (tag, or the UID
  `createUser` just returned), it is still disabled, and — re-checked in the
  database immediately before — no mapping exists. Never by email lookup alone,
  never an enabled or mapped account, never a database row.
- **Admin rights changing mid-request.** Authorization is re-derived from the
  database at every privileged step, never carried over from step 1: the
  provisioning function share-locks the caller's profile, so a concurrent
  demotion either commits first (the request is refused) or waits for the
  request to finish. Verified with two sessions in both orders.

## Two things that will bite

**Never connect the app as a superuser.** That last row is not hypothetical — it
is the measured result. Postgres skips RLS entirely for superusers and for any
role with `BYPASSRLS`, so an app connecting as Cloud SQL's built-in `postgres`
user loses client PII masking, the billing-owner guard, message visibility and
fulfillment scoping **all at once, silently** — no error, queries just start
returning everything. Connect as `$DB_USER`, created here without superuser.

**`auth.uid()` must return the portal's `profiles.id`, not the Firebase UID.**
Firebase issues 28-character strings; `profiles.id` is a `uuid` and every policy
and foreign key is built on it. `auth.users` maps one to the other. Injecting a
raw Firebase UID makes `auth.uid()` throw on the cast, and every policy with it.

## Communication: messages, activity and notifications

Section 11 keeps `support_messages` (order threads, the general support
conversation, internal notes) and its client and admin-reply policies — only
Admin answers a client — and narrows the staff ones: Admin reads every
conversation and may add internal notes, a production user only on the
conversations of their own work (`order_is_my_work()`: their desk or their
stage plan), never a general support conversation; no client reads a note. A BEFORE INSERT trigger sets each
message's sender, author, author id, client code and time from the caller's
profile and the order; `authenticated` may insert only the columns a sender
chooses and may not update or delete a message. `order_events` is written
only by triggers on `orders` and `order_documents`, in the transaction of the
change, with a structured `kind`, an audience (`all` or `staff`) and the actor's
display name; application roles cannot write it or read the actor's id or
email, and the Supabase-era free-text inserts are not stored. `notifications`
holds in-app notifications, one per recipient (one per action: a message in
the same transaction as an order change does not notify its recipients again),
created by the same triggers and readable and markable only by their
recipient. There is no email here, so the Supabase-era email-outbox triggers
are not attached. `verify_bootstrap.sql` checks 30–33 and `test_security.sql`
C1–C6 cover it.

## Client payments: the client reports, the billing owner verifies

Section 12 keeps the portal's two-step check workflow and its
`workflow.payment` shape and statuses (`unpaid`, `marked` — shown "Marked
Paid", awaiting verification — `confirmed` — "Paid" — and `bounced`). Only two
SECURITY DEFINER functions write a payment: `payment_report()` (the client, its
own delivered invoice, ACH or Check; a Check only with the stored scan of a
check — document kind `check`, PDF or image, uploaded by the client to that
order — never an attachment, another order's file or an unfinished upload; an
identical retry is a no-op, a second report waits, a paid invoice is final) and
`payment_verify()` (an admin holding `can_confirm_payments`, on a report
awaiting verification, against the version of the order reviewed — a stale or
second decision is refused — and a confirmation only with its evidence still
on file; a bounce may carry a reason the client sees).
`orders_guard_payment_writes` refuses every other change to the payment while a
user is signed in (an owner-only, per-transaction marker admits the two
functions, as in section 4), after `guard_payment_confirmation`, which still
runs; `client_mark_payment()` is not callable here. A check scan is read only
by the order's client and the billing owner and, once a report names it, stays
on file. Each step is recorded as a `payment.*` event with the audience
`billing` (Admin and the order's client, never production) and notifies, in
the app only, the billing owner(s) of a report and the client's users of a
decision — without an amount or reference. Production users read orders without
`workflow.payment` (the API leaves it out; a save without it keeps it). Online
payment processing does not exist: the portal is a ledger. Payment terms and
statements, vendor payouts and subscriptions are not connected on this stack
yet. `verify_bootstrap.sql` checks 34–36 and `test_security.sql` L7 and Y1–Y3
cover it.

## Accounts: edit, deactivate, reactivate (section 13)

`profiles.updated_at` (kept by `profiles_touch`) is the version every change is
made against. Three SECURITY DEFINER entry points, executable by
`authenticated` only and deciding from the caller's own active profile:
`auth.update_app_user()` (name, role, client code, super admin,
`can_confirm_payments`, permissions), `auth.set_app_user_status()`
(`active ⇄ inactive`; never `pending`, which is activation's) and
`auth.admin_account_uids()` (the Firebase UID mapping, for active admins only,
so the API can report each account's sign-in state). The authority needed is
the higher of the account's stored and requested standing
(`auth.account_require()`): any admin for client and production accounts, a
super admin for an admin account or an elevated grant, the billing owner for a
billing account or the billing flag. Nobody changes their own role, client
code, access or permissions, nor their own status. A stale version is `40001`;
the change goes through the section 4 marker, so `profiles_guard_privilege_columns`
still refuses every other path. The UUID and the UID mapping never change and
nothing is deleted. Deactivation commits in the database before Firebase is
touched (the gate then refuses the account); reactivation verifies the Firebase
identity first and commits in the database last (`services/api/README.md`).
`verify_bootstrap.sql` check 37 and `test_security.sql` U1–U2 cover it.

## Company profile, contacts and the client directory (section 14)

`client_directory` now lists every company to Admin and only its own to a
client (production reads company codes from its orders, never a directory).
`client_contacts` gains `archived_at`: a contact is archived, never deleted,
and an archived contact cannot be changed. Both tables are readable and
writable only by Admin and the company's own client users (RLS, unchanged
policies), with column grants limited to what a person edits; the guards
(`client_contacts_guard`, `client_profiles_guard`) keep the company, author and
timestamps server-set and check names, emails, phone numbers, US state and ZIP
codes and http(s) links. Orders keep their own `intake.placedBy` snapshot, so
editing a contact rewrites no order. `verify_bootstrap.sql` check 38 and
`test_security.sql` K1 cover it.

## Money, attachments and email (section 15)

- **Payment terms** live on `clients.payment_terms` with a version
  (`terms_updated_at`); `client_terms` shows them to Admin (every company) and a
  client (its own). `billing_set_terms()` is the only writer: any active admin
  (as on Supabase), on the version read, recorded in `finance_events`. The
  client registry takes no direct write from a user session any more.
- **Statements**: `payment_report_statement()` lets a client on weekly / net
  terms report one ACH or check payment for every open invoice at once — the
  statement id must be the one the database computes now, a check needs its
  scan on an invoice of that statement, and each invoice becomes `marked`
  (never paid) through the same trigger trail as a single invoice.
  `payment_verify_statement()` lets the billing owner confirm or bounce the
  whole statement on the versions read (`payment_verify` per invoice).
- **Money out**: `vendors`, `vendor_payouts`, `subscriptions` and
  `finance_events` are readable only with `payouts.view` (super admins) and
  writable by no session; `payout_set()` (`payouts.manage`), `vendor_set_cycle()`
  (`payouts.manage`), `payout_mark_paid()` and `subscription_mark_paid()` (the
  billing owner only) are the writers, each versioned and recorded. The
  order's `workflow.abstractorFee` is a mirror the ledger writes
  (`guard_payout_writes()`): a session cannot change it, and a save that omits
  it keeps it. `holds_capability()` mirrors `packages/domain` permissions
  (role defaults, super-admin and billing-owner grants, per-user grants and
  revokes — the last one wins).
- **Message attachments**: `order_documents` gains kind `message` and
  `message_id`. The sender stores the file, then names it in
  `support_messages.attachment_document_id`; the guard accepts only the
  sender's own stored, unsent document of that order and writes the
  reference, an AFTER trigger links it once. The read policy shows a staged
  file to its uploader only and a sent one exactly to those who may read its
  message; staff no longer read every document of kinds `check` / `message`.
- **Preferences**: `notification_preferences` takes inserts of `(type_key,
  mode)` and updates of `mode` only; its guard fixes the person to
  `auth.uid()` and accepts only types that reach the caller's role.
- **Email**: `notifications_email` (in-app notifications that have an email
  type) and `order_events_email` (completed stages → the admins' digest) call
  `email_enqueue()`, which writes `notification_outbox` for active staff with
  an email address, by type role and preference, never a client, without
  client names or authors for non-admin recipients. The outbox has no grants
  at all; `claim_notifications` / `mark_notification_sent` /
  `mark_notification_failed` are executable by the app login alone (named by
  `resolute.app_user`, or the one login holding the identity resolver).

`verify_bootstrap.sql` checks 39–42 and `test_security.sql` V1–V7 cover it.

## Storage: documents are rows here, files in a private bucket

Three migration policies protect `storage.objects` on Supabase. Cloud Storage
does not consult Postgres, so `02_post_migrate.sql` removes them (with the
temporary stub they were applied to) rather than leave rules that read as
protection but enforce nothing. Section 10 replaces them: `public.order_documents`
records every document (order, kind, server-generated object name, validated
type, size, checksum, upload state), written only by SECURITY DEFINER
functions that authorize from the caller's profile and the order's stage, read
through RLS (staff: every stored document; a client: its own attachments and
its order's current title commitment). `guard_order_documents()` lets a
workflow refer only to a stored document of that order and stage and requires
the examiner's document and the Title Search Document before those stages can
complete. The API (`services/api/README.md`, "Documents") is the only reader
and writer of the bucket and mints no URLs. `test_security.sql` D1–D4 cover it.

## Connection pooling

The API must set the claims per transaction (`set_config(..., true)`, which is
transaction-local) and must not leak them between pooled checkouts. A pooled
connection that keeps the previous request's claims serves one user's rows to
the next.
