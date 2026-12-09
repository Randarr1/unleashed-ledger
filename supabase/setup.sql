-- =============================================================================
--  SHOW LEDGER — LIVE SYNC SETUP FOR SUPABASE
-- =============================================================================
--
--  WHAT THIS IS
--    This script turns an empty Supabase project into the shared "sync server"
--    for the Show Ledger app. Every phone sends its buys/sells here and picks up
--    everyone else's. You only run it once (running it again is harmless).
--
--  HOW TO RUN IT (about one minute)
--    1. Open https://supabase.com/dashboard and click your project.
--    2. In the left-hand menu click "SQL Editor".
--    3. Click "+ New query" (or the "+" tab) to get an empty editor.
--    4. Select ALL of this file's text, copy it, and paste it into the editor.
--    5. Click the green "Run" button (bottom right), or press Ctrl+Enter.
--    6. You should see "Success. No rows returned". That's it — you're done.
--       If Supabase asks "This query has destructive operations, run anyway?",
--       that warning is about the lines below that REMOVE public access to the
--       tables (the word "revoke"). Click "Run this query" — nothing is deleted.
--
--  WHAT IT CREATES
--    * 3 tables:  ledgers (your shop), events (every buy/sell/edit), images (photos).
--    * 7 functions whose names start with "sl_". The app talks ONLY to these.
--    * Locks: nobody can read or change the tables directly with the public
--      app key. Every function first checks your shop's secret JOIN CODE.
--      The server keeps only a scrambled fingerprint (SHA-256) of that code,
--      never the code itself — so the join code is effectively the password
--      to your shop's data. Keep it private.
--
--  SAFE TO RE-RUN
--    Everything below uses "if not exists" / "create or replace", so running it
--    again never deletes or duplicates your data. It just re-applies the setup.
--
--  NOTE ABOUT SUPABASE'S "SECURITY ADVISOR"
--    The Security Advisor may list these as warnings/info. They are expected:
--      - "RLS Enabled No Policy" on ledgers/events/images: on purpose. No policy
--        means the public key cannot touch the tables at all.
--      - "Public/anon can execute SECURITY DEFINER function" for the sl_ functions:
--        on purpose. These 7 functions are the app's only door, and each one
--        checks the join code before doing anything.
--
--  (For developers: the spec is the Show Ledger sync contract. All functions are
--   SECURITY DEFINER with search_path = '' and fully schema-qualified names.
--   Errors are raised with SQLSTATE P0001 and message exactly one of:
--   bad_code, ledger_exists, bad_input, too_large. A human-readable DETAIL is
--   attached to bad_input / too_large to help debugging; match on the message.)
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. TABLES
-- -----------------------------------------------------------------------------

-- Your shop. There is only ever one row (one shop per Supabase project).
create table if not exists public.ledgers (
  id          uuid        primary key default pg_catalog.gen_random_uuid(),
  secret_hash text        not null unique,   -- SHA-256 (hex) of the join code
  name        text        not null,
  created_at  timestamptz not null default pg_catalog.now()
);

-- Every change any phone made, in one strict order ("seq").
create table if not exists public.events (
  seq         bigint      generated always as identity primary key,
  ledger_id   uuid        not null references public.ledgers(id) on delete cascade,
  id          text        not null,           -- event id chosen by the phone
  type        text        not null,
  data        jsonb       not null,
  at          bigint      not null,           -- phone clock, ms since 1970
  device      text        not null,
  author      text,
  received_at timestamptz not null default pg_catalog.now(),
  unique (ledger_id, id)
);

create index if not exists events_ledger_seq_idx on public.events (ledger_id, seq);

-- Card photos (base64 text). Never changed once stored.
create table if not exists public.images (
  ledger_id   uuid        not null references public.ledgers(id) on delete cascade,
  id          text        not null,
  mime        text        not null,
  data        text        not null,           -- base64
  bytes       integer     not null,           -- decoded size
  created_at  timestamptz not null default pg_catalog.now(),
  primary key (ledger_id, id)
);

-- -----------------------------------------------------------------------------
-- 2. LOCK THE TABLES
--    Row Level Security ON with NO policies = the public key can see nothing.
--    Then remove every table privilege Supabase hands out by default.
-- -----------------------------------------------------------------------------

alter table public.ledgers enable row level security;
alter table public.events  enable row level security;
alter table public.images  enable row level security;

revoke all on table public.ledgers, public.events, public.images
  from public, anon, authenticated;

-- The counter behind events.seq also gets default grants; remove them too.
do $$
begin
  execute pg_catalog.format(
    'revoke all on sequence %s from public, anon, authenticated',
    pg_catalog.pg_get_serial_sequence('public.events', 'seq'));
end
$$;

-- -----------------------------------------------------------------------------
-- 3. FUNCTIONS (the app's only way in)
--    Each one looks up the shop by the SHA-256 of the join code and raises
--    'bad_code' if it doesn't match.
-- -----------------------------------------------------------------------------

-- 3.1  sl_create_ledger(p_code, p_name)  ->  {"ledger_id": "...", "name": "..."}
--      Only works while there is NO shop yet, so strangers holding the public
--      key can't create one later.
create or replace function public.sl_create_ledger(p_code text, p_name text)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_name text := pg_catalog.btrim(p_name, E' \t\r\n');
  v_id   uuid;
begin
  if p_code is null or pg_catalog.char_length(p_code) not between 20 and 200 then
    raise exception 'bad_input' using errcode = 'P0001',
      detail = 'p_code must be 20..200 characters';
  end if;
  if v_name is null or pg_catalog.char_length(v_name) not between 1 and 80 then
    raise exception 'bad_input' using errcode = 'P0001',
      detail = 'p_name must be 1..80 characters after trimming';
  end if;

  -- Serialize concurrent creates so two can't both see an empty table.
  perform pg_catalog.pg_advisory_xact_lock(735019, 0);

  if exists (select 1 from public.ledgers) then
    raise exception 'ledger_exists' using errcode = 'P0001';
  end if;

  insert into public.ledgers (secret_hash, name)
  values (pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_code, 'UTF8')), 'hex'), v_name)
  returning id into v_id;

  return pg_catalog.json_build_object('ledger_id', v_id, 'name', v_name);
end
$$;

-- 3.2  sl_ledger_info(p_code)
--      -> {"ledger_id","name","event_count","max_seq","image_count"}
create or replace function public.sl_ledger_info(p_code text)
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_id     uuid;
  v_name   text;
  v_result json;
begin
  select l.id, l.name into v_id, v_name
    from public.ledgers l
   where l.secret_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_code, 'UTF8')), 'hex');
  if v_id is null then
    raise exception 'bad_code' using errcode = 'P0001';
  end if;

  select pg_catalog.json_build_object(
           'ledger_id',   v_id,
           'name',        v_name,
           'event_count', (select pg_catalog.count(*) from public.events e where e.ledger_id = v_id),
           'max_seq',     (select coalesce(pg_catalog.max(e.seq), 0) from public.events e where e.ledger_id = v_id),
           'image_count', (select pg_catalog.count(*) from public.images i where i.ledger_id = v_id))
    into v_result;
  return v_result;
end
$$;

-- 3.3  sl_push_events(p_code, p_events)  ->  [{"id": "...", "seq": 123}, ...]
--      p_events: JSON array of 1..500 objects with EXACTLY these keys:
--        id (text 1..100), type (text 1..40), data (object), at (integer ms),
--        device (text 1..100), author (text 0..100, null, or omitted).
--      Everything is validated before anything is written (all-or-nothing).
--      Pushes to one shop are serialized by an advisory lock taken before the
--      first insert, so seq order == commit order and a reader that asks for
--      "seq > cursor" can never skip a row. Rows are inserted in array order.
--      Re-sending an id that is already stored is a no-op that returns its
--      original seq (and does not burn a seq number).
create or replace function public.sl_push_events(p_code text, p_events jsonb)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_ledger uuid;
  v_n      integer;
  v_ev     jsonb;
  v_ord    bigint;
  v_at     numeric;
  v_key    text;
  v_seq    bigint;
  v_out    jsonb := '[]'::jsonb;
begin
  select l.id into v_ledger
    from public.ledgers l
   where l.secret_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_code, 'UTF8')), 'hex');
  if v_ledger is null then
    raise exception 'bad_code' using errcode = 'P0001';
  end if;

  -- ---- validate the whole batch first -------------------------------------
  if p_events is null or pg_catalog.jsonb_typeof(p_events) <> 'array' then
    raise exception 'bad_input' using errcode = 'P0001', detail = 'p_events must be a JSON array';
  end if;
  v_n := pg_catalog.jsonb_array_length(p_events);
  if v_n < 1 or v_n > 500 then
    raise exception 'bad_input' using errcode = 'P0001',
      detail = pg_catalog.format('p_events must have 1..500 items (got %s)', v_n);
  end if;

  for v_ev, v_ord in
    select t.ev, t.ord from pg_catalog.jsonb_array_elements(p_events) with ordinality as t(ev, ord) order by t.ord
  loop
    if pg_catalog.jsonb_typeof(v_ev) <> 'object' then
      raise exception 'bad_input' using errcode = 'P0001',
        detail = pg_catalog.format('p_events[%s] must be an object', v_ord - 1);
    end if;

    select k into v_key
      from pg_catalog.jsonb_object_keys(v_ev) as k
     where k not in ('id', 'type', 'data', 'at', 'device', 'author')
     limit 1;
    if v_key is not null then
      raise exception 'bad_input' using errcode = 'P0001',
        detail = pg_catalog.format('p_events[%s]: unknown key "%s" (allowed: id, type, data, at, device, author)', v_ord - 1, v_key);
    end if;

    if pg_catalog.jsonb_typeof(v_ev -> 'id') is distinct from 'string'
       or pg_catalog.char_length(v_ev ->> 'id') not between 1 and 100 then
      raise exception 'bad_input' using errcode = 'P0001',
        detail = pg_catalog.format('p_events[%s].id must be a string of 1..100 characters', v_ord - 1);
    end if;

    if pg_catalog.jsonb_typeof(v_ev -> 'type') is distinct from 'string'
       or pg_catalog.char_length(v_ev ->> 'type') not between 1 and 40 then
      raise exception 'bad_input' using errcode = 'P0001',
        detail = pg_catalog.format('p_events[%s].type must be a string of 1..40 characters', v_ord - 1);
    end if;

    if pg_catalog.jsonb_typeof(v_ev -> 'data') is distinct from 'object' then
      raise exception 'bad_input' using errcode = 'P0001',
        detail = pg_catalog.format('p_events[%s].data must be a JSON object', v_ord - 1);
    end if;

    if pg_catalog.jsonb_typeof(v_ev -> 'at') is distinct from 'number' then
      raise exception 'bad_input' using errcode = 'P0001',
        detail = pg_catalog.format('p_events[%s].at must be an integer (ms since epoch)', v_ord - 1);
    end if;
    v_at := (v_ev ->> 'at')::numeric;
    if v_at <> pg_catalog.trunc(v_at) or v_at < 0 or v_at > 9007199254740991 then
      raise exception 'bad_input' using errcode = 'P0001',
        detail = pg_catalog.format('p_events[%s].at must be an integer 0..9007199254740991', v_ord - 1);
    end if;

    if pg_catalog.jsonb_typeof(v_ev -> 'device') is distinct from 'string'
       or pg_catalog.char_length(v_ev ->> 'device') not between 1 and 100 then
      raise exception 'bad_input' using errcode = 'P0001',
        detail = pg_catalog.format('p_events[%s].device must be a string of 1..100 characters', v_ord - 1);
    end if;

    if (v_ev -> 'author') is not null and pg_catalog.jsonb_typeof(v_ev -> 'author') <> 'null'
       and (pg_catalog.jsonb_typeof(v_ev -> 'author') <> 'string'
            or pg_catalog.char_length(v_ev ->> 'author') > 100) then
      raise exception 'bad_input' using errcode = 'P0001',
        detail = pg_catalog.format('p_events[%s].author must be null or a string of at most 100 characters', v_ord - 1);
    end if;

    -- Size is measured on Postgres' own JSON text of "data" (jsonb::text),
    -- which adds a space after each ':' and ','.
    if pg_catalog.octet_length((v_ev -> 'data')::text) > 65536 then
      raise exception 'too_large' using errcode = 'P0001',
        detail = pg_catalog.format('p_events[%s].data is %s bytes; max 65536', v_ord - 1,
                                   pg_catalog.octet_length((v_ev -> 'data')::text));
    end if;
  end loop;

  -- ---- one writer per shop at a time (taken BEFORE any insert) ------------
  perform pg_catalog.pg_advisory_xact_lock(735020, pg_catalog.hashtext(v_ledger::text));

  -- ---- insert in array order ----------------------------------------------
  for v_ev, v_ord in
    select t.ev, t.ord from pg_catalog.jsonb_array_elements(p_events) with ordinality as t(ev, ord) order by t.ord
  loop
    select e.seq into v_seq
      from public.events e
     where e.ledger_id = v_ledger and e.id = (v_ev ->> 'id');

    if v_seq is null then
      insert into public.events as e (ledger_id, id, type, data, at, device, author)
      values (v_ledger,
              v_ev ->> 'id',
              v_ev ->> 'type',
              v_ev -> 'data',
              ((v_ev ->> 'at')::numeric)::bigint,
              v_ev ->> 'device',
              v_ev ->> 'author')
      on conflict (ledger_id, id) do nothing
      returning e.seq into v_seq;

      if v_seq is null then  -- cannot happen under the lock; kept as a safety net
        select e.seq into v_seq
          from public.events e
         where e.ledger_id = v_ledger and e.id = (v_ev ->> 'id');
      end if;
    end if;

    v_out := v_out || pg_catalog.jsonb_build_array(
                        pg_catalog.jsonb_build_object('id', v_ev ->> 'id', 'seq', v_seq));
  end loop;

  return v_out::json;
end
$$;

-- 3.4  sl_pull_events(p_code, p_after, p_limit)
--      -> {"events":[{"seq","id","type","data","at","device","author"}...],
--          "max_seq": n, "event_count": n}
--      Events with seq > p_after, oldest first, at most clamp(p_limit, 1, 1000).
--      max_seq / event_count describe the WHOLE shop ledger. seq numbers are
--      increasing but may have gaps, so compare counts with event_count, not max_seq.
create or replace function public.sl_pull_events(p_code text, p_after bigint, p_limit integer)
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ledger uuid;
  v_limit  integer;
  v_result json;
begin
  select l.id into v_ledger
    from public.ledgers l
   where l.secret_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_code, 'UTF8')), 'hex');
  if v_ledger is null then
    raise exception 'bad_code' using errcode = 'P0001';
  end if;

  if p_after is null or p_after < 0 then
    raise exception 'bad_input' using errcode = 'P0001', detail = 'p_after must be an integer >= 0';
  end if;
  if p_limit is null then
    raise exception 'bad_input' using errcode = 'P0001', detail = 'p_limit must be an integer';
  end if;
  v_limit := least(greatest(p_limit, 1), 1000);

  -- One statement = one consistent snapshot for events, max_seq and event_count.
  select pg_catalog.json_build_object(
           'events', coalesce(
              (select pg_catalog.json_agg(
                        pg_catalog.json_build_object(
                          'seq', p.seq, 'id', p.id, 'type', p.type, 'data', p.data,
                          'at', p.at, 'device', p.device, 'author', p.author)
                        order by p.seq)
                 from (select e.seq, e.id, e.type, e.data, e.at, e.device, e.author
                         from public.events e
                        where e.ledger_id = v_ledger and e.seq > p_after
                        order by e.seq
                        limit v_limit) p),
              '[]'::json),
           'max_seq',     (select coalesce(pg_catalog.max(e.seq), 0) from public.events e where e.ledger_id = v_ledger),
           'event_count', (select pg_catalog.count(*) from public.events e where e.ledger_id = v_ledger))
    into v_result;
  return v_result;
end
$$;

-- 3.5  sl_push_image(p_code, p_id, p_mime, p_data)  ->  {"id": "...", "bytes": n}
--      p_mime: image/jpeg, image/png or image/webp. p_data: standard base64
--      (A-Z a-z 0-9 + /, '=' padding, no spaces/newlines, no "data:" prefix).
--      Decoded size max 1.5 MiB (1,572,864 bytes) else 'too_large'.
--      Images never change: re-sending an existing id stores nothing new and
--      returns the stored image's size.
create or replace function public.sl_push_image(p_code text, p_id text, p_mime text, p_data text)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_ledger uuid;
  v_len    integer;
  v_bytes  integer;
begin
  select l.id into v_ledger
    from public.ledgers l
   where l.secret_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_code, 'UTF8')), 'hex');
  if v_ledger is null then
    raise exception 'bad_code' using errcode = 'P0001';
  end if;

  if p_id is null or pg_catalog.char_length(p_id) not between 1 and 100 then
    raise exception 'bad_input' using errcode = 'P0001', detail = 'p_id must be 1..100 characters';
  end if;
  if p_mime is null or p_mime not in ('image/jpeg', 'image/png', 'image/webp') then
    raise exception 'bad_input' using errcode = 'P0001',
      detail = 'p_mime must be image/jpeg, image/png or image/webp';
  end if;
  if p_data is null then
    raise exception 'bad_input' using errcode = 'P0001', detail = 'p_data is required';
  end if;

  v_len := pg_catalog.octet_length(p_data);
  -- 2,097,152 base64 characters decode to exactly 1,572,864 bytes.
  if v_len > 2097152 then
    raise exception 'too_large' using errcode = 'P0001',
      detail = 'image is larger than 1572864 bytes';
  end if;
  if v_len = 0 or v_len % 4 <> 0 or p_data !~ '^[A-Za-z0-9+/]*={0,2}$' then
    raise exception 'bad_input' using errcode = 'P0001',
      detail = 'p_data must be standard base64 (A-Z a-z 0-9 + / with = padding, no whitespace)';
  end if;
  begin
    v_bytes := pg_catalog.octet_length(pg_catalog.decode(p_data, 'base64'));
  exception when others then
    raise exception 'bad_input' using errcode = 'P0001', detail = 'p_data is not valid base64';
  end;
  if v_bytes > 1572864 then
    raise exception 'too_large' using errcode = 'P0001',
      detail = pg_catalog.format('image is %s bytes; max 1572864', v_bytes);
  end if;

  insert into public.images (ledger_id, id, mime, data, bytes)
  values (v_ledger, p_id, p_mime, p_data, v_bytes)
  on conflict (ledger_id, id) do nothing;

  select i.bytes into v_bytes
    from public.images i
   where i.ledger_id = v_ledger and i.id = p_id;

  return pg_catalog.json_build_object('id', p_id, 'bytes', v_bytes);
end
$$;

-- 3.6  sl_pull_image(p_code, p_id)  ->  {"id","mime","data"}  or  null if missing
create or replace function public.sl_pull_image(p_code text, p_id text)
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ledger uuid;
  v_result json;
begin
  select l.id into v_ledger
    from public.ledgers l
   where l.secret_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_code, 'UTF8')), 'hex');
  if v_ledger is null then
    raise exception 'bad_code' using errcode = 'P0001';
  end if;

  if p_id is null or pg_catalog.char_length(p_id) not between 1 and 100 then
    raise exception 'bad_input' using errcode = 'P0001', detail = 'p_id must be 1..100 characters';
  end if;

  select pg_catalog.json_build_object('id', i.id, 'mime', i.mime, 'data', i.data)
    into v_result
    from public.images i
   where i.ledger_id = v_ledger and i.id = p_id;
  return v_result;  -- SQL NULL -> JSON null over the API
end
$$;

-- 3.7  sl_has_images(p_code, p_ids)  ->  ["id", ...]
--      Which of up to 500 ids are already stored (input order, no duplicates).
create or replace function public.sl_has_images(p_code text, p_ids text[])
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ledger uuid;
begin
  select l.id into v_ledger
    from public.ledgers l
   where l.secret_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_code, 'UTF8')), 'hex');
  if v_ledger is null then
    raise exception 'bad_code' using errcode = 'P0001';
  end if;

  if p_ids is null or coalesce(pg_catalog.array_ndims(p_ids), 1) <> 1 then
    raise exception 'bad_input' using errcode = 'P0001', detail = 'p_ids must be a JSON array of strings';
  end if;
  if pg_catalog.cardinality(p_ids) > 500 then
    raise exception 'bad_input' using errcode = 'P0001',
      detail = pg_catalog.format('p_ids may hold at most 500 ids (got %s)', pg_catalog.cardinality(p_ids));
  end if;
  if exists (select 1 from pg_catalog.unnest(p_ids) as u(x)
              where u.x is null or pg_catalog.char_length(u.x) not between 1 and 100) then
    raise exception 'bad_input' using errcode = 'P0001', detail = 'each id must be a string of 1..100 characters';
  end if;

  return coalesce(
    (select pg_catalog.json_agg(f.x order by f.o)
       from (select u.x, pg_catalog.min(u.o) as o
               from pg_catalog.unnest(p_ids) with ordinality as u(x, o)
              group by u.x) f
      where exists (select 1 from public.images i
                     where i.ledger_id = v_ledger and i.id = f.x)),
    '[]'::json);
end
$$;

-- -----------------------------------------------------------------------------
-- 4. WHO MAY CALL THE FUNCTIONS
--    Postgres lets everyone ("public") run new functions by default. Take that
--    away, then allow only the app's two API roles.
-- -----------------------------------------------------------------------------

revoke all on function public.sl_create_ledger(text, text)               from public, anon, authenticated;
revoke all on function public.sl_ledger_info(text)                       from public, anon, authenticated;
revoke all on function public.sl_push_events(text, jsonb)                from public, anon, authenticated;
revoke all on function public.sl_pull_events(text, bigint, integer)      from public, anon, authenticated;
revoke all on function public.sl_push_image(text, text, text, text)      from public, anon, authenticated;
revoke all on function public.sl_pull_image(text, text)                  from public, anon, authenticated;
revoke all on function public.sl_has_images(text, text[])                from public, anon, authenticated;

grant execute on function public.sl_create_ledger(text, text)            to anon, authenticated;
grant execute on function public.sl_ledger_info(text)                    to anon, authenticated;
grant execute on function public.sl_push_events(text, jsonb)             to anon, authenticated;
grant execute on function public.sl_pull_events(text, bigint, integer)   to anon, authenticated;
grant execute on function public.sl_push_image(text, text, text, text)   to anon, authenticated;
grant execute on function public.sl_pull_image(text, text)               to anon, authenticated;
grant execute on function public.sl_has_images(text, text[])             to anon, authenticated;

-- Tell Supabase's API layer to pick up the new functions right away.
notify pgrst, 'reload schema';

commit;

-- Done. You should see "Success. No rows returned".
