-- =====================================================================
-- 20261222000000 -- order documents: plain text files, and up to 100 MB
-- =====================================================================
-- Corrections S1-S3. Four objects change and nothing else:
--   * check order_documents_content_type_check   also 'text/plain'
--   * check order_documents_size_bytes_check     up to 104857600 (was 26214400)
--   * document_type_allowed()                    text/plain for the kinds client,
--     screener, examiner, title_search and supplementary
--   * document_finish_upload()                   100 MB for those five kinds
-- Message attachments, check scans and the generated commitment keep their types
-- and 25 MB. No row, grant, owner, policy or trigger changes. The API and web
-- that run today keep working on it.
--
-- Fails closed: it runs only on the exact live definitions (md5 of
-- pg_get_functiondef for the functions, pg_get_constraintdef for the checks) and
-- changes nothing otherwise -- including when it has already been applied. Inside
-- the transaction it also compares the rest of the catalog before and after.
--
-- One transaction; dry run (full run, rolled back) unless
--   -v apply=true -v confirm_db=<db>      (gcp/migrate.sh passes both)
-- Run as the owner of public.order_documents. The checks take a brief ACCESS
-- EXCLUSIVE lock on that table (lock_timeout 5s: it gives up rather than queue).
-- Read-only check: gcp/checks/20261222000000_document_types_and_sizes.sql
-- Undo:            gcp/rollback/20261222000000_document_types_and_sizes.sql
-- =====================================================================
\set ON_ERROR_STOP on
\if :{?apply}
\else
  \set apply false
\endif
\if :{?confirm_db}
\else
  \set confirm_db ''
\endif

begin;
set local lock_timeout = '5s';
set local statement_timeout = '5min';
-- pg_get_functiondef() omits the schema of a type that is visible, so this must
-- match an ordinary session (public visible) for the md5s to match an export.
set local search_path = pg_catalog, public, pg_temp;
select set_config('resolute_mig.apply', :'apply', true),
       set_config('resolute_mig.confirm_db', :'confirm_db', true);
-- Everything in schemas public and auth EXCEPT the bodies of the two functions
-- and the two checks: definitions, owners, grants, columns, indexes, triggers,
-- policies. Taken before and after the change; a difference aborts it.
select set_config('resolute_mig.catalog_sql', $catalog$
select count(*) || ' objects ' || md5(string_agg(kind || '|' || name || '|' || def, E'\n' order by kind, name, def)) as fingerprint
from (
  select 'function' as kind, p.oid::regprocedure::text as name,
         case when p.oid = any (array[to_regprocedure('public.document_type_allowed(text,text)')::oid,
                                      to_regprocedure('public.document_finish_upload(uuid,bigint,text,text)')::oid])
              then '(body checked separately)' else md5(pg_get_functiondef(p.oid)) end
         || concat_ws(',', pg_get_userbyid(p.proowner), p.prosecdef, p.provolatile, p.proisstrict, p.proparallel, p.proconfig::text,
                      pg_get_function_result(p.oid), p.proacl::text) as def
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname in ('public', 'auth') and p.prokind in ('f', 'p')
  union all
  select 'constraint', c.conrelid::regclass::text || '.' || c.conname,
         case when c.conrelid = to_regclass('public.order_documents')
                and c.conname in ('order_documents_content_type_check', 'order_documents_size_bytes_check')
              then '(checked separately)' else pg_get_constraintdef(c.oid) || c.convalidated::text end
    from pg_constraint c join pg_namespace n on n.oid = c.connamespace
   where n.nspname in ('public', 'auth') and c.conrelid <> 0
  union all
  select 'relation', c.oid::regclass::text,
         concat_ws(',', c.relkind, pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity, c.relacl::text, c.reloptions::text,
                   case when c.relkind in ('v', 'm') then md5(pg_get_viewdef(c.oid)) end)
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname in ('public', 'auth') and c.relkind in ('r', 'p', 'v', 'm', 'S')
  union all
  select 'column', a.attrelid::regclass::text || '.' || a.attname,
         concat_ws(',', format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated, a.attacl::text,
                   (select pg_get_expr(d.adbin, d.adrelid) from pg_attrdef d where d.adrelid = a.attrelid and d.adnum = a.attnum))
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
   where n.nspname in ('public', 'auth') and c.relkind in ('r', 'p', 'v', 'm') and a.attnum > 0 and not a.attisdropped
  union all
  select 'index', i.indexrelid::regclass::text, pg_get_indexdef(i.indexrelid) || i.indisvalid::text
    from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
   where n.nspname in ('public', 'auth')
  union all
  select 'trigger', t.tgrelid::regclass::text || '.' || t.tgname, pg_get_triggerdef(t.oid) || t.tgenabled::text
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
   where n.nspname in ('public', 'auth') and not t.tgisinternal
  union all
  select 'policy', p.polrelid::regclass::text || '.' || p.polname,
         concat_ws(',', p.polcmd, p.polpermissive, (select string_agg(coalesce(r.rolname, 'public'), ' ' order by r.rolname) from unnest(p.polroles) o left join pg_roles r on r.oid = o),
                   pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
    from pg_policy p
  union all
  select 'enum', e.enumtypid::regtype::text, string_agg(e.enumlabel, ',' order by e.enumsortorder) from pg_enum e group by e.enumtypid
  union all
  select 'schema', n.nspname, concat_ws(',', pg_get_userbyid(n.nspowner), n.nspacl::text) from pg_namespace n where n.nspname in ('public', 'auth')
) x
$catalog$, true) is not null as catalog_query_ready;

-- ── 0. Prerequisites and drift ────────────────────────────────────────────
do $guard$
declare
  problems text[] := '{}';
  apply    boolean;
  v_owner  name;
  v_def    text;
  v_catalog text;
  r        record;
  v_already int := 0;
begin
  begin
    apply := current_setting('resolute_mig.apply')::boolean;
  exception when others then
    raise exception 'migration: -v apply must be true or false (got %)', current_setting('resolute_mig.apply');
  end;
  if apply and current_setting('resolute_mig.confirm_db') is distinct from current_database() then
    problems := problems || format('apply=true needs -v confirm_db=%s (got %L)', current_database(),
                                   current_setting('resolute_mig.confirm_db'));
  end if;
  if current_setting('server_version_num')::int < 150000 then
    problems := problems || format('PostgreSQL 15+ required (server is %s)', current_setting('server_version'));
  end if;
  if to_regclass('public.order_documents') is null then
    raise exception 'migration 20261222000000: table public.order_documents is missing';
  end if;
  select pg_get_userbyid(c.relowner) into v_owner from pg_class c where c.oid = 'public.order_documents'::regclass;
  if not pg_has_role(current_user, v_owner, 'MEMBER') then
    problems := problems || format('run as the owner of public.order_documents (%s); current_user %s is not a member', v_owner, current_user);
  end if;

  -- Drift. md5(pg_get_functiondef()) of the two functions, and the exact
  -- pg_get_constraintdef() of the two checks.
  for r in select * from (values
      ('public.document_type_allowed(text,text)', '82bd4311ba108e28e26cff3359aaa420', '204fb014703f00c540ff52b91b53a21b'),
      ('public.document_finish_upload(uuid,bigint,text,text)', 'd6f6d7f0ee34a390e8b4507ba5172308', '96cb6a613619f3b065a00a074e6b85cc')) v(sig, want, done) loop
    if to_regprocedure(r.sig) is null then
      problems := problems || format('missing function %s', r.sig);
      continue;
    end if;
    v_def := md5(pg_get_functiondef(to_regprocedure(r.sig)));
    if v_def = r.done then v_already := v_already + 1; end if;
    if v_def is distinct from r.want then
      problems := problems || format('%s is not the expected definition: md5(pg_get_functiondef) is %s, expected %s', r.sig, v_def, r.want);
    end if;
  end loop;
  for r in select * from (values
      ('order_documents_content_type_check',
       'CHECK ((content_type = ANY (ARRAY[''application/pdf''::text, ''application/msword''::text, ''application/vnd.openxmlformats-officedocument.wordprocessingml.document''::text, ''image/jpeg''::text, ''image/png''::text, ''image/tiff''::text])))',
       'CHECK ((content_type = ANY (ARRAY[''application/pdf''::text, ''application/msword''::text, ''application/vnd.openxmlformats-officedocument.wordprocessingml.document''::text, ''image/jpeg''::text, ''image/png''::text, ''image/tiff''::text, ''text/plain''::text])))'),
      ('order_documents_size_bytes_check',
       'CHECK (((size_bytes >= 1) AND (size_bytes <= 26214400)))',
       'CHECK (((size_bytes >= 1) AND (size_bytes <= 104857600)))')) v(con, want, done) loop
    select pg_get_constraintdef(c.oid) into v_def from pg_constraint c
     where c.conrelid = 'public.order_documents'::regclass and c.conname = r.con;
    if not found then
      problems := problems || format('missing check %s', r.con);
      continue;
    end if;
    if v_def = r.done then v_already := v_already + 1; end if;
    -- NOT VALID is how this migration's own rollback re-adds a check.
    if v_def is distinct from r.want and v_def is distinct from r.want || ' NOT VALID' then
      problems := problems || format('check %s is not the expected definition: %s', r.con, v_def);
    end if;
  end loop;

  if cardinality(problems) > 0 then
    raise exception 'migration 20261222000000: %; nothing was changed:%',
      case when v_already = 4 then 'already applied' else 'prerequisite(s) not met' end,
      E'\n  - ' || array_to_string(problems, E'\n  - ');
  end if;
  execute current_setting('resolute_mig.catalog_sql') into v_catalog;
  perform set_config('resolute_mig.catalog_before', v_catalog, true);
  raise notice 'prerequisites ok: the two functions and two checks are exactly as expected; everything else: %', v_catalog;
end
$guard$;

-- ── 1. The table's own limits ─────────────────────────────────────────────
alter table public.order_documents
  drop constraint order_documents_content_type_check,
  drop constraint order_documents_size_bytes_check,
  add constraint order_documents_content_type_check
    check (content_type in ('application/pdf', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'image/jpeg', 'image/png', 'image/tiff', 'text/plain')),
  add constraint order_documents_size_bytes_check check (size_bytes between 1 and 104857600);

-- ── 2. Which kinds accept plain text ──────────────────────────────────────
create or replace function public.document_type_allowed(p_kind text, p_content_type text)
returns boolean
language sql
immutable
set search_path = pg_catalog, pg_temp
as $fn$
  select coalesce(case
    when p_kind = 'commitment' then p_content_type = 'application/pdf'
    when p_kind = 'check' then p_content_type in ('application/pdf', 'image/jpeg', 'image/png', 'image/tiff')
    -- plain text: order documents only, never a message attachment, check scan or the commitment
    when p_content_type = 'text/plain' then p_kind in ('client', 'screener', 'examiner', 'title_search', 'supplementary')
    when p_kind in ('client', 'message') then p_content_type in ('application/pdf', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'image/jpeg', 'image/png', 'image/tiff')
    when p_kind in ('screener', 'examiner', 'title_search', 'supplementary') then p_content_type in ('application/pdf',
      'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    else false
  end, false)
$fn$;

-- ── 3. The size accepted for each kind ────────────────────────────────────
create or replace function public.document_finish_upload(p_id uuid, p_size bigint, p_sha256 text, p_content_type text)
returns setof public.order_documents
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $fn$
declare
  v_doc   public.order_documents;
  v_order public.orders;
begin
  if auth.uid() is null then
    raise exception 'documents: an authenticated user is required' using errcode = '42501';
  end if;
  select d.* into v_doc from public.order_documents d where d.id = p_id for update;
  if not found or v_doc.uploaded_by is distinct from auth.uid() then
    raise exception 'documents: upload not found' using errcode = 'P0002';
  end if;
  if v_doc.status <> 'uploading' then
    raise exception 'documents: this upload is no longer in progress' using errcode = '55000';
  end if;
  if p_content_type is distinct from v_doc.content_type then
    raise exception 'documents: the file type does not match the upload' using errcode = '22023';
  end if;
  -- order documents may be up to 100 MB; message attachments, check scans and the commitment 25 MB
  if p_size is null or p_size < 1
     or p_size > (case when v_doc.kind in ('client', 'screener', 'examiner', 'title_search', 'supplementary')
                       then 104857600 else 26214400 end)
     or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'documents: invalid size or checksum' using errcode = '22023';
  end if;
  -- Re-decide the authority at completion: the order may have moved on.
  select o.* into v_order from public.orders o where o.id = v_doc.order_id for update;
  if not found or public.document_write_allowed(v_order, v_doc.kind) is not true then
    raise exception 'documents: you may no longer add this document to this order' using errcode = '42501';
  end if;
  update public.order_documents
     set status = 'stored', size_bytes = p_size, sha256 = p_sha256, stored_at = now()
   where id = p_id
  returning * into v_doc;
  -- A client attachment is listed on the order at once (clients cannot write
  -- orders themselves); the reference is built from this row.
  if v_doc.kind = 'client' then
    update public.orders
       set workflow = jsonb_set(coalesce(workflow, '{}'::jsonb), '{clientDocs}',
             (case when jsonb_typeof(workflow -> 'clientDocs') = 'array' then workflow -> 'clientDocs' else '[]'::jsonb end)
             || jsonb_build_array(public.document_ref(v_doc)), true)
     where id = v_order.id;
  end if;
  return next v_doc;
end $fn$;

-- ── 4. Post-conditions ────────────────────────────────────────────────────
do $post$
declare
  problems text[] := '{}';
  v_after  text;
  v_def    text;
  r        record;
begin
  for r in select * from (values
      ('public.document_type_allowed(text,text)', '204fb014703f00c540ff52b91b53a21b'),
      ('public.document_finish_upload(uuid,bigint,text,text)', '96cb6a613619f3b065a00a074e6b85cc')) v(sig, want) loop
    v_def := md5(pg_get_functiondef(to_regprocedure(r.sig)));
    if v_def is distinct from r.want then
      problems := problems || format('%s: md5(pg_get_functiondef) is %s, expected %s', r.sig, v_def, r.want);
    end if;
  end loop;
  for r in select * from (values
      ('order_documents_content_type_check', 'CHECK ((content_type = ANY (ARRAY[''application/pdf''::text, ''application/msword''::text, ''application/vnd.openxmlformats-officedocument.wordprocessingml.document''::text, ''image/jpeg''::text, ''image/png''::text, ''image/tiff''::text, ''text/plain''::text])))'),
      ('order_documents_size_bytes_check', 'CHECK (((size_bytes >= 1) AND (size_bytes <= 104857600)))')) v(con, want) loop
    select pg_get_constraintdef(c.oid) into v_def from pg_constraint c
     where c.conrelid = 'public.order_documents'::regclass and c.conname = r.con;
    if v_def is distinct from r.want then
      problems := problems || format('check %s: %s', r.con, coalesce(v_def, 'missing'));
    end if;
  end loop;
  execute current_setting('resolute_mig.catalog_sql') into v_after;
  if v_after is distinct from current_setting('resolute_mig.catalog_before') then
    problems := problems || format('something else changed: %s before, %s after', current_setting('resolute_mig.catalog_before'), v_after);
  end if;
  if cardinality(problems) > 0 then
    raise exception 'migration 20261222000000: post-condition(s) failed:%', E'\n  - ' || array_to_string(problems, E'\n  - ');
  end if;
  raise notice 'post-conditions ok: two functions and two checks as reviewed; everything else unchanged (%)', v_after;
end
$post$;

\if :apply
commit;
\echo 'migration 20261222000000: APPLIED (committed)'
\else
rollback;
\echo 'migration 20261222000000: DRY RUN -- rolled back, nothing changed'
\endif
