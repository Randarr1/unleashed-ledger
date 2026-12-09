"""Prove supabase/setup.sql against a REAL PostgreSQL that imitates Supabase.

    <venv>/python tools/test_setup_sql.py [--pgdata DIR] [--quick]

Needs: pip install pgserver "psycopg[binary]"
What it does:
  1. starts an embedded Postgres (pgserver), makes a fresh database, and creates
     Supabase's roles + default privileges (anon gets everything new by default),
  2. runs setup.sql TWICE (the second run with data already present),
  3. checks locks/grants/RLS, that anon/authenticated cannot touch the tables,
     and that temp tables can't hijack the functions (search_path = ''),
  4. runs the shared behaviour suite (sync_cases.py) calling the functions as
     role anon exactly like PostgREST does,
  5. runs a concurrency test (writers + a cursor-following reader), plus a
     control run of a lock-less copy to prove the test can detect skips.
Exit code 0 only if every check passed.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import psycopg  # noqa: E402
from psycopg import sql  # noqa: E402

import sync_cases as sc  # noqa: E402
from pg_sim import OWNER_ROLE, Cluster, Rpc, SETUP_SQL  # noqa: E402

DB = 'showledger_test'
TABLES = ['public.ledgers', 'public.events', 'public.images']
TABLE_PRIVS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
FUNCS = {
    'sl_create_ledger': 'text, text',
    'sl_ledger_info': 'text',
    'sl_push_events': 'text, jsonb',
    'sl_pull_events': 'text, bigint, integer',
    'sl_push_image': 'text, text, text, text',
    'sl_pull_image': 'text, text',
    'sl_has_images': 'text, text[]',
}
PROBE_ROLE = 'sl_nobody'  # has no grants at all: shows what PUBLIC can do


class SqlClient:
    """sync_cases client: calls the functions as anon through Rpc (PostgREST-style)."""

    def __init__(self, cluster: Cluster, role='anon'):
        self.cluster, self.role = cluster, role
        self.rpc_conn = Rpc(cluster.dsn(DB, 'authenticator'), role)

    def rpc(self, fn, **args):
        return self.rpc_conn.call(fn, **args)

    def reset(self):
        with self.cluster.admin(DB) as c:
            c.execute('truncate public.ledgers, public.events, public.images restart identity cascade')

    def fork(self):
        return SqlClient(self.cluster, self.role)

    def close(self):
        self.rpc_conn.close()


def expect_sqlstate(ck, name, conn, query, sqlstate, params=None):
    try:
        with conn.transaction():
            conn.execute(query, params)
    except psycopg.Error as e:
        return ck.ok(name, e.sqlstate == sqlstate, f'got {e.sqlstate} {e.diag.message_primary}')
    return ck.ok(name, False, 'expected an error, query succeeded')


def run_setup(ck, cluster, label):
    try:
        cluster.apply_setup_sql(DB)
        ck.ok(f'setup.sql {label} run completed without error', True)
        return True
    except psycopg.Error as e:
        ck.ok(f'setup.sql {label} run completed without error', False, f'{e.sqlstate} {e}')
        return False


def check_structure(ck, cluster, when):
    with cluster.admin(DB) as c:
        if not c.execute('select 1 from pg_roles where rolname = %s', (PROBE_ROLE,)).fetchone():
            c.execute(sql.SQL('create role {} nologin').format(sql.Identifier(PROBE_ROLE)))
        seq = c.execute("select pg_get_serial_sequence('public.events', 'seq')").fetchone()[0]
        for t in TABLES:
            rls, force = c.execute('select relrowsecurity, relforcerowsecurity from pg_class where oid = %s::regclass',
                                   (t,)).fetchone()
            ck.ok(f'{when}: RLS enabled on {t}', rls and not force)
            n = c.execute('select count(*) from pg_policies where schemaname = %s and tablename = %s',
                          tuple(t.split('.'))).fetchone()[0]
            ck.eq(f'{when}: no RLS policies on {t}', n, 0)
            for role in ['anon', 'authenticated', PROBE_ROLE]:
                held = [p for p in TABLE_PRIVS
                        if c.execute('select has_table_privilege(%s, %s, %s)', (role, t, p)).fetchone()[0]]
                ck.eq(f'{when}: {role} holds no privileges on {t}', held, [])
        for role in ['anon', 'authenticated', PROBE_ROLE]:
            held = [p for p in ['USAGE', 'SELECT', 'UPDATE']
                    if c.execute('select has_sequence_privilege(%s, %s, %s)', (role, seq, p)).fetchone()[0]]
            ck.eq(f'{when}: {role} holds no privileges on sequence {seq}', held, [])
        rows = c.execute("""select p.proname, p.prosecdef, p.proconfig, pg_get_function_identity_arguments(p.oid)
                              from pg_proc p where p.pronamespace = 'public'::regnamespace
                               and p.proname like 'sl\\_%%' order by 1""").fetchall()
        ck.eq(f'{when}: exactly the 7 sl_ functions exist (no duplicates/overloads)',
              sorted(r[0] for r in rows), sorted(FUNCS))
        for name, secdef, config, args in rows:
            if name not in FUNCS:
                continue
            ck.ok(f'{when}: {name} is SECURITY DEFINER', secdef)
            ck.eq(f'{when}: {name} has search_path = \'\'', config, ['search_path=""'])
            sig = f'public.{name}({FUNCS[name]})'
            for role, want in [('anon', True), ('authenticated', True), (PROBE_ROLE, False)]:
                got = c.execute('select has_function_privilege(%s, %s, %s)', (role, sig, 'EXECUTE')).fetchone()[0]
                ck.eq(f'{when}: {role} EXECUTE on {name} is {want}', got, want)
            owner = c.execute('select pg_get_userbyid(proowner) from pg_proc where oid = %s::regprocedure',
                              (sig,)).fetchone()[0]
            ck.eq(f'{when}: {name} owned by the SQL-editor role', owner, OWNER_ROLE)


def check_direct_access(ck, cluster):
    ck.section('anon / authenticated cannot touch tables directly')
    with psycopg.connect(cluster.dsn(DB, 'authenticator'), autocommit=True) as c:
        for role in ['anon', 'authenticated']:
            c.execute(sql.SQL('set role {}').format(sql.Identifier(role)))
            for t in TABLES:
                expect_sqlstate(ck, f'{role}: SELECT {t} -> permission denied', c, f'select * from {t}', '42501')
                expect_sqlstate(ck, f'{role}: DELETE {t} -> permission denied', c, f'delete from {t}', '42501')
                expect_sqlstate(ck, f'{role}: TRUNCATE {t} -> permission denied', c, f'truncate {t} cascade', '42501')
            expect_sqlstate(ck, f'{role}: INSERT ledgers -> permission denied', c,
                            "insert into public.ledgers (secret_hash, name) values ('x', 'y')", '42501')
            expect_sqlstate(ck, f'{role}: INSERT events -> permission denied', c,
                            "insert into public.events (ledger_id, id, type, data, at, device) "
                            "values (gen_random_uuid(), 'a', 'b', '{}', 1, 'd')", '42501')
            expect_sqlstate(ck, f'{role}: UPDATE events -> permission denied', c,
                            "update public.events set type = 'x'", '42501')
            expect_sqlstate(ck, f'{role}: nextval on the seq counter -> permission denied', c,
                            "select nextval(pg_get_serial_sequence('public.events', 'seq'))", '42501')
            expect_sqlstate(ck, f'{role}: COPY events -> permission denied', c,
                            'copy public.events to stdout', '42501')
            c.execute('reset role')
    with cluster.admin(DB) as c:
        c.execute(sql.SQL('set role {}').format(sql.Identifier(PROBE_ROLE)))
        expect_sqlstate(ck, 'PUBLIC (role with no grants) cannot execute sl_ledger_info', c,
                        'select public.sl_ledger_info(%s)', '42501', (sc.CODE,))
        c.execute('reset role')


def check_search_path_hardening(ck, cluster):
    ck.section("search_path = '' : temp tables cannot hijack the functions")
    fake_code = 'attacker-code-123456789'
    with psycopg.connect(cluster.dsn(DB, 'authenticator'), autocommit=True) as c:
        c.execute('set role anon')
        c.execute('create temp table ledgers (id uuid, secret_hash text, name text, created_at timestamptz)')
        c.execute('create temp table events (seq bigint, ledger_id uuid, id text, type text, data jsonb, at bigint,'
                  ' device text, author text, received_at timestamptz)')
        c.execute('create temp table images (ledger_id uuid, id text, mime text, data text, bytes int,'
                  ' created_at timestamptz)')
        c.execute("insert into pg_temp.ledgers values (gen_random_uuid(),"
                  " encode(sha256(convert_to(%s, 'UTF8')), 'hex'), 'Fake shop', now())", (fake_code,))
        expect_sqlstate(ck, 'fake ledger in a temp table is ignored (bad_code)', c,
                        'select public.sl_ledger_info(%s)', 'P0001', (fake_code,))
        info = c.execute('select public.sl_ledger_info(%s)::text', (sc.CODE,)).fetchone()[0]
        ck.ok('real ledger still answered with temp tables present', '"name"' in info and 'Fake' not in info, info)
        r = c.execute('select public.sl_push_events(%s, %s::jsonb)::text',
                      (sc.CODE, '[{"id":"tmp-1","type":"t","data":{},"at":1,"device":"d"}]')).fetchone()[0]
        n_temp = c.execute('select count(*) from pg_temp.events').fetchone()[0]
        ck.ok('push writes to public.events, not the temp table', '"seq"' in r and n_temp == 0, (r, n_temp))
        c.execute('drop table pg_temp.ledgers, pg_temp.events, pg_temp.images')


def check_readme_rotation(ck, cluster, client):
    """The join-code rotation line in README-sync-setup.md must work in the SQL Editor."""
    ck.section('README: join-code rotation snippet')
    readme = (SETUP_SQL.parent / 'README-sync-setup.md').read_text(encoding='utf-8')
    line = next((ln.strip() for ln in readme.splitlines() if ln.strip().startswith('update public.ledgers')), None)
    if not ck.ok('README contains the rotation snippet', line):
        return
    new_code = 'SL-rotated-join-code-0000001'
    sc.fresh_ledger(client)
    with psycopg.connect(cluster.dsn(DB, OWNER_ROLE), autocommit=True) as c:  # SQL Editor role
        c.execute(line.replace('PUT-THE-NEW-LONG-CODE-HERE', new_code))
    ck.ok('new code works after rotation', client.rpc('sl_ledger_info', p_code=new_code).get('name'))
    ck.raises('old code is rejected after rotation', lambda: client.rpc('sl_ledger_info', p_code=sc.CODE), 'bad_code')


def make_variant(cluster, src_fn, new_fn, keep_lock: bool, sleep_s: float):
    """Copy sl_push_events under another name, optionally without the advisory
    lock, with a sleep after each insert to widen race windows (control test)."""
    with cluster.admin(DB) as c:
        src = c.execute("select pg_get_functiondef('public.sl_push_events(text, jsonb)'::regprocedure)").fetchone()[0]
    body = src.replace(f'public.{src_fn}(', f'public.{new_fn}(', 1)
    lock_line = 'perform pg_catalog.pg_advisory_xact_lock(735020, pg_catalog.hashtext(v_ledger::text));'
    assert lock_line in body, 'lock statement not found in sl_push_events'
    if not keep_lock:
        body = body.replace(lock_line, 'null; -- lock removed for the control test')
    anchor = 'returning e.seq into v_seq;'
    assert anchor in body
    body = body.replace(anchor, anchor + f' perform pg_catalog.pg_sleep({sleep_s});')
    with psycopg.connect(cluster.dsn(DB, OWNER_ROLE), autocommit=True) as c:
        c.execute(body)
        c.execute(sql.SQL('revoke all on function public.{}(text, jsonb) from public').format(sql.Identifier(new_fn)))
        c.execute(sql.SQL('grant execute on function public.{}(text, jsonb) to anon').format(sql.Identifier(new_fn)))


def drop_variant(cluster, fn):
    with psycopg.connect(cluster.dsn(DB, OWNER_ROLE), autocommit=True) as c:
        c.execute(sql.SQL('drop function if exists public.{}(text, jsonb)').format(sql.Identifier(fn)))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--pgdata', help='where the embedded Postgres keeps its files (default: %%TEMP%%/show-ledger-pgdata)')
    ap.add_argument('--quick', action='store_true', help='skip the lock-less control run')
    a = ap.parse_args()

    ck = sc.Checker('test_setup_sql')
    print(f'Starting embedded PostgreSQL ...', flush=True)
    cluster = Cluster(a.pgdata)
    with cluster.admin('postgres') as c:
        print('  ', c.execute('select version()').fetchone()[0], flush=True)
    print(f'  setup.sql: {SETUP_SQL}')

    ck.section('Supabase simulation sanity (so the revokes are really exercised)')
    cluster.ensure_database(DB, fresh=True)
    cluster.simulate_supabase(DB)
    with psycopg.connect(cluster.dsn(DB, OWNER_ROLE), autocommit=True) as c:
        c.execute('create table public.sim_probe (x int)')
        c.execute('create function public.sim_probe_fn() returns int language sql as $$ select 1 $$')
        ck.ok('default privileges: a new table is granted to anon (like Supabase)',
              c.execute("select has_table_privilege('anon', 'public.sim_probe', 'SELECT')").fetchone()[0])
        ck.ok('default privileges: a new function is executable by anon (like Supabase)',
              c.execute("select has_function_privilege('anon', 'public.sim_probe_fn()', 'EXECUTE')").fetchone()[0])
        c.execute('drop table public.sim_probe')
        c.execute('drop function public.sim_probe_fn()')
        ck.ok('setup.sql runs as a NON-superuser (like the SQL Editor)',
              not c.execute('select rolsuper from pg_roles where rolname = current_user').fetchone()[0])

    ck.section('setup.sql first run')
    if not run_setup(ck, cluster, 'first'):
        return ck.summary()
    check_structure(ck, cluster, 'after run 1')

    client = SqlClient(cluster)
    ck.section('setup.sql second run (with data present)')
    sc.fresh_ledger(client)
    before_push = client.rpc('sl_push_events', p_code=sc.CODE, p_events=[sc.ev(1), sc.ev(2)])
    client.rpc('sl_push_image', p_code=sc.CODE, p_id='keep', p_mime='image/png', p_data=sc.b64(b'png-bytes'))
    before_info = client.rpc('sl_ledger_info', p_code=sc.CODE)
    run_setup(ck, cluster, 'second')
    client.close()
    client = SqlClient(cluster)  # fresh connection, like a new API request
    ck.eq('data survives a re-run (ledger_info identical)', client.rpc('sl_ledger_info', p_code=sc.CODE), before_info)
    ck.eq('events survive a re-run', [(e['id'], e['seq']) for e in sc.pull_all(client)[0]],
          [(x['id'], x['seq']) for x in before_push])
    ck.eq('re-push after re-run returns the same seqs',
          client.rpc('sl_push_events', p_code=sc.CODE, p_events=[sc.ev(1), sc.ev(2)]), before_push)
    check_structure(ck, cluster, 'after run 2')
    run_setup(ck, cluster, 'third')

    check_direct_access(ck, cluster)
    check_search_path_hardening(ck, cluster)

    for case in [sc.case_create, sc.case_bad_code, sc.case_push_validation, sc.case_push_semantics,
                 sc.case_pull, sc.case_images]:
        ck.run(case.__name__, case, client, ck)
    ck.run('readme rotation', check_readme_rotation, ck, cluster, client)

    ck.run('concurrency', sc.concurrency_run, client, ck, 'real sl_push_events (6 writers, reader limit 7)')
    ck.run('concurrency', sc.concurrency_run, client, ck, 'real sl_push_events (12 writers, 1-event batches)',
           writers=12, batches=30, max_batch=1, reader_limit=3, seed=2)

    if not a.quick:
        try:
            make_variant(cluster, 'sl_push_events', 'sl_test_push_slow_locked', keep_lock=True, sleep_s=0.003)
            make_variant(cluster, 'sl_push_events', 'sl_test_push_slow_nolock', keep_lock=False, sleep_s=0.003)
            ck.run('concurrency', sc.concurrency_run, client, ck,
                   'slowed copy WITH the advisory lock (must not skip)', fn='sl_test_push_slow_locked')
            skipped = ck.run('concurrency', sc.concurrency_run, client, ck,
                             'CONTROL: slowed copy WITHOUT the lock (should skip)',
                             fn='sl_test_push_slow_nolock', expect_no_skips=False)
            ck.ok('control: without the lock the reader DOES skip rows (proves the test can detect it)',
                  (skipped or 0) > 0, f'skipped={skipped}')
        finally:
            drop_variant(cluster, 'sl_test_push_slow_locked')
            drop_variant(cluster, 'sl_test_push_slow_nolock')

    client.close()
    return ck.summary()


if __name__ == '__main__':
    sys.exit(main())
