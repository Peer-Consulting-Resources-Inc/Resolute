-- =====================================================================
-- Read-only check for 20261222000000_document_types_and_sizes
-- =====================================================================
-- Run it before and after the migration (and after a rollback) and compare:
--   psql -X -v phase=before -f <this file>
--   psql -X -v phase=after -v before='<fingerprint printed by the first run>' -f <this file>
-- phase=before expects the original limits, phase=after the new ones,
-- phase=rolledback the original ones, NOT VALID allowed on the checks. With
-- `before` it also proves nothing else in schemas public and auth changed.
-- One READ ONLY transaction, rolled back. It reads the catalog and two counts,
-- never a row. Every line is OK, INFO or FAIL; any FAIL exits non-zero.
-- =====================================================================
\set ON_ERROR_STOP on
\set QUIET on
\pset format unaligned
\pset tuples_only on
\pset fieldsep '  '
\if :{?phase}
\else
  \set phase after
\endif
\if :{?before}
\else
  \set before ''
\endif

begin transaction isolation level repeatable read, read only;
set local lock_timeout = '2s';
set local statement_timeout = '30s';
-- As an ordinary session, so pg_get_functiondef() prints what an export prints.
set local search_path = pg_catalog, public, pg_temp;
select '-- 20261222000000_document_types_and_sizes: phase=' || :'phase' || ', database ' || current_database() || ', user ' || current_user;

select coalesce((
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
), '') as fingerprint \gset

-- Temporary results live in psql variables only: the transaction cannot write.
with expected(kind, name, before, after) as (values
  ('function', 'public.document_type_allowed(text,text)', '82bd4311ba108e28e26cff3359aaa420', '204fb014703f00c540ff52b91b53a21b'),
  ('function', 'public.document_finish_upload(uuid,bigint,text,text)', 'd6f6d7f0ee34a390e8b4507ba5172308', '96cb6a613619f3b065a00a074e6b85cc'),
  ('check', 'order_documents_content_type_check',
   'CHECK ((content_type = ANY (ARRAY[''application/pdf''::text, ''application/msword''::text, ''application/vnd.openxmlformats-officedocument.wordprocessingml.document''::text, ''image/jpeg''::text, ''image/png''::text, ''image/tiff''::text])))',
   'CHECK ((content_type = ANY (ARRAY[''application/pdf''::text, ''application/msword''::text, ''application/vnd.openxmlformats-officedocument.wordprocessingml.document''::text, ''image/jpeg''::text, ''image/png''::text, ''image/tiff''::text, ''text/plain''::text])))'),
  ('check', 'order_documents_size_bytes_check',
   'CHECK (((size_bytes >= 1) AND (size_bytes <= 26214400)))',
   'CHECK (((size_bytes >= 1) AND (size_bytes <= 104857600)))')
), found as (
  select e.*, case when :'phase' = 'after' then e.after else e.before end as want,
         case when e.kind = 'function' then md5(pg_get_functiondef(to_regprocedure(e.name)))
              else (select case when :'phase' = 'rolledback' then regexp_replace(pg_get_constraintdef(c.oid), ' NOT VALID$', '')
                                else pg_get_constraintdef(c.oid) end from pg_constraint c
                     where c.conrelid = to_regclass('public.order_documents') and c.conname = e.name) end as def
    from expected e
), results as (
  select 1 as ord, case when def is not distinct from want then 'OK  ' else 'FAIL' end as r,
         kind || ' ' || name || ': ' || coalesce(def, 'missing')
         || case when def is distinct from want then E'\n        expected ' || want else '' end as line
    from found
  union all
  select 2, case when count(*) = 2 then 'OK  ' else 'FAIL' end,
         'both functions keep their owner-only and signed-in-only access'
    from (select 1 from pg_proc p where p.oid = to_regprocedure('public.document_finish_upload(uuid,bigint,text,text)') and p.prosecdef
             and has_function_privilege('authenticated', p.oid, 'EXECUTE') and not has_function_privilege('anon', p.oid, 'EXECUTE')
          union all
          select 1 from pg_proc p where p.oid = to_regprocedure('public.document_type_allowed(text,text)') and not p.prosecdef
             and not has_function_privilege('authenticated', p.oid, 'EXECUTE') and not has_function_privilege('anon', p.oid, 'EXECUTE')) a
  union all
  select 3, case when :'before' = '' then 'INFO' when :'before' = :'fingerprint' then 'OK  ' else 'FAIL' end,
         case when :'before' = '' then 'everything else in public and auth (pass this as -v before= on the next run)'
              when :'before' = :'fingerprint' then 'nothing else in public and auth changed'
              else 'something else changed; before: ' || :'before' end
  union all
  select 4, case when :'phase' in ('before', 'after', 'rolledback') then 'OK  ' else 'FAIL' end, 'phase is before, after or rolledback'
)
select string_agg(r || ' ' || line, E'\n' order by ord, line) as report,
       count(*) filter (where r = 'FAIL') = 0 as passed
  from results \gset
\echo :report
\echo 'FINGERPRINT=':fingerprint

-- What the rule answers, kind by kind (needs the owner's EXECUTE; skipped otherwise).
select has_function_privilege(current_user, 'public.document_type_allowed(text,text)', 'EXECUTE') as can_ask \gset
\if :can_ask
select 'INFO text/plain accepted for: ' || coalesce(string_agg(k, ', ' order by k) filter (where public.document_type_allowed(k, 'text/plain')), 'no kind')
       || '; refused for: ' || coalesce(string_agg(k, ', ' order by k) filter (where not public.document_type_allowed(k, 'text/plain')), 'no kind')
  from unnest(array['client', 'screener', 'examiner', 'title_search', 'supplementary', 'message', 'check', 'commitment']) k;
\endif
select has_table_privilege(current_user, 'public.order_documents', 'SELECT') as can_count \gset
\if :can_count
select 'INFO documents: ' || count(*) || ' in all, ' || count(*) filter (where content_type = 'text/plain') || ' plain text, '
       || count(*) filter (where size_bytes > 26214400) || ' over 25 MB (rows this role may see)' from public.order_documents;
\endif
rollback;
\if :passed
  \echo 'CHECK_RESULT=PASS'
\else
  \echo 'CHECK_RESULT=FAIL'
  do $fail$ begin raise exception 'check failed'; end $fail$;
\endif
