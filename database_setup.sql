-- echoS: the shared place for your devices. Run this once in the SQL Editor of your Supabase project.
-- Running it again does no harm. Every person can only reach their own rows.

create table if not exists public.echos_docs (
  owner   uuid        not null default auth.uid() references auth.users on delete cascade,
  kind    text        not null check (length(kind) between 1 and 20),
  id      text        not null check (length(id) between 1 and 80),
  data    jsonb,      -- null means deleted. The row stays, so your other devices hear about it
  rev     bigint      not null,
  changed timestamptz not null default now(),
  primary key (owner, kind, id),
  constraint echos_docs_size check (data is null or octet_length(data::text) < 2000000)
);
create unique index if not exists echos_docs_rev on public.echos_docs (owner, rev);

alter table public.echos_docs enable row level security;
drop policy if exists "only your own" on public.echos_docs;
create policy "only your own" on public.echos_docs to authenticated
  using (owner = (select auth.uid())) with check (owner = (select auth.uid()));

revoke all on public.echos_docs from anon, authenticated;
grant select, insert, update, delete on public.echos_docs to authenticated;

-- Everything that changed after the change with number "since", oldest first.
create or replace function public.echos_pull(since bigint)
returns table (kind text, id text, data jsonb, rev bigint)
language sql stable security invoker set search_path = '' as $$
  select d.kind, d.id, d.data, d.rev from public.echos_docs d
  where d.owner = (select auth.uid()) and d.rev > since
  order by d.rev limit 20
$$;

-- Save one document. With "expected", it is only saved when nobody changed it since that number.
-- Gives the new number, or null when somebody was first.
create or replace function public.echos_put(doc_kind text, doc_id text, doc_data jsonb, expected bigint default null)
returns bigint
language plpgsql security invoker set search_path = '' as $$
declare
  me uuid := auth.uid();
  now_rev bigint;
  next_rev bigint;
begin
  if me is null then
    raise exception 'sign in first' using errcode = '42501';
  end if;
  -- One change at a time for each person, so no device can miss a number.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(me::text, 0));
  select d.rev into now_rev from public.echos_docs d where d.owner = me and d.kind = doc_kind and d.id = doc_id;
  if expected is not null and coalesce(now_rev, 0) <> expected then
    return null;
  end if;
  select coalesce(max(d.rev), 0) + 1 into next_rev from public.echos_docs d where d.owner = me;
  insert into public.echos_docs (owner, kind, id, data, rev) values (me, doc_kind, doc_id, doc_data, next_rev)
  on conflict on constraint echos_docs_pkey do update set data = excluded.data, rev = excluded.rev, changed = pg_catalog.now();
  return next_rev;
end
$$;

revoke all on function public.echos_pull(bigint), public.echos_put(text, text, jsonb, bigint) from public, anon;
grant execute on function public.echos_pull(bigint), public.echos_put(text, text, jsonb, bigint) to authenticated;
