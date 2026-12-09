"""A local imitation of a Supabase project's database, for tests and the mock.

* Starts a real PostgreSQL (the `pgserver` pip package bundles the binaries).
* Recreates the parts of Supabase that matter for supabase/setup.sql:
    - roles anon / authenticated / service_role (NOLOGIN) and authenticator (LOGIN),
    - a non-superuser owner role standing in for Supabase's "postgres" user
      (the SQL Editor user), here called sim_postgres,
    - USAGE on schema public for the API roles, and Supabase's default
      privileges: every new table / sequence / function that the owner creates
      in public is automatically granted to anon, authenticated, service_role.
      (So the REVOKEs in setup.sql are really exercised.)
    - anon's 3 s / authenticated's 8 s statement timeouts.
* Calls functions the way PostgREST does for `POST /rest/v1/rpc/<fn>`:
  connected as authenticator, one transaction per call, SET LOCAL ROLE anon,
  arguments converted from the JSON body with json_to_record(), read-only
  transaction for STABLE/IMMUTABLE functions, PostgREST's SQLSTATE -> HTTP map.

Needs: pip install pgserver "psycopg[binary]"   (Python 3.12, Windows/macOS/Linux)
"""
from __future__ import annotations

import json
import os
import queue
import tempfile
import threading
from pathlib import Path

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo

from sync_cases import RpcError  # stdlib-only module shared with the HTTP tests

ROOT = Path(__file__).resolve().parent.parent
SETUP_SQL = ROOT / 'supabase' / 'setup.sql'
OWNER_ROLE = 'sim_postgres'      # plays Supabase's "postgres" (SQL Editor) role
API_LOGIN_ROLE = 'authenticator'  # the role PostgREST logs in as
ROLE_TIMEOUTS = {'anon': '3s', 'authenticated': '8s'}


def default_pgdata() -> str:
    return os.environ.get('SL_PGDATA') or os.path.join(tempfile.gettempdir(), 'show-ledger-pgdata')


# --------------------------------------------------------------------------- #
# PostgREST's SQLSTATE -> HTTP status table (docs.postgrest.org, "Errors")
# --------------------------------------------------------------------------- #
def http_status_for(sqlstate: str | None, anonymous: bool = True) -> int:
    s = sqlstate or ''
    exact = {
        '23503': 409, '23505': 409, '25006': 405, '42883': 404, '42P01': 404,
        '42P17': 500, '53400': 500, 'P0001': 400,
    }
    if s in exact:
        return exact[s]
    if s == '42501':
        return 401 if anonymous else 403
    prefixes = [
        ('08', 503), ('09', 500), ('0L', 403), ('0P', 403), ('25', 500), ('28', 403),
        ('2D', 500), ('38', 500), ('39', 500), ('3B', 500), ('40', 500), ('53', 503),
        ('54', 500), ('55', 500), ('57', 500), ('58', 500), ('F0', 500), ('HV', 500),
        ('P0', 500), ('XX', 500),
    ]
    for p, status in prefixes:
        if s.startswith(p):
            return status
    return 400


# --------------------------------------------------------------------------- #
# Cluster + Supabase simulation
# --------------------------------------------------------------------------- #
class Cluster:
    """A running embedded PostgreSQL server."""

    def __init__(self, pgdata: str | None = None):
        import pgserver  # imported here so a missing package gives a clear error
        self.pgdata = pgdata or default_pgdata()
        os.makedirs(self.pgdata, exist_ok=True)
        self.server = pgserver.get_server(self.pgdata, cleanup_mode='stop')
        self.base_uri = self.server.get_uri()

    def dsn(self, dbname: str, user: str = 'postgres') -> str:
        return make_conninfo(self.base_uri, dbname=dbname, user=user)

    def admin(self, dbname: str) -> psycopg.Connection:
        """Superuser connection (autocommit) — for test setup and mock control only."""
        return psycopg.connect(self.dsn(dbname), autocommit=True)

    def ensure_database(self, dbname: str, fresh: bool = False) -> None:
        with self.admin('postgres') as c:
            exists = c.execute('select 1 from pg_database where datname = %s', (dbname,)).fetchone()
            if exists and fresh:
                c.execute(sql.SQL('drop database {} with (force)').format(sql.Identifier(dbname)))
                exists = None
            if not exists:
                c.execute(sql.SQL('create database {}').format(sql.Identifier(dbname)))

    def simulate_supabase(self, dbname: str) -> None:
        """Create Supabase's roles and public-schema grants/default privileges."""
        with self.admin(dbname) as c:
            for role, attrs in [
                ('anon', 'nologin noinherit'),
                ('authenticated', 'nologin noinherit'),
                ('service_role', 'nologin noinherit bypassrls'),
                (API_LOGIN_ROLE, 'login noinherit'),
                (OWNER_ROLE, 'login createrole createdb'),
            ]:
                if not c.execute('select 1 from pg_roles where rolname = %s', (role,)).fetchone():
                    try:
                        c.execute(sql.SQL('create role {} ' + attrs).format(sql.Identifier(role)))
                    except psycopg.errors.DuplicateObject:
                        pass  # created concurrently by another process
            c.execute('grant anon, authenticated, service_role to authenticator')
            c.execute(sql.SQL('grant anon, authenticated, service_role to {}').format(sql.Identifier(OWNER_ROLE)))
            for role, t in ROLE_TIMEOUTS.items():
                c.execute(sql.SQL('alter role {} set statement_timeout = {}').format(sql.Identifier(role), sql.Literal(t)))
            c.execute('grant usage on schema public to anon, authenticated, service_role')
            c.execute(sql.SQL('grant all on schema public to {}').format(sql.Identifier(OWNER_ROLE)))
            for kind in ('tables', 'sequences', 'functions'):
                c.execute(sql.SQL(
                    'alter default privileges for role {} in schema public grant all on ' + kind +
                    ' to anon, authenticated, service_role').format(sql.Identifier(OWNER_ROLE)))

    def apply_setup_sql(self, dbname: str, path: Path = SETUP_SQL) -> None:
        """Run setup.sql as the owner role, like pasting it into the SQL Editor."""
        text = Path(path).read_text(encoding='utf-8')
        with psycopg.connect(self.dsn(dbname, OWNER_ROLE), autocommit=True) as c:
            c.execute(text)  # no parameters -> simple query protocol, multi-statement OK

    def prepare(self, dbname: str, fresh: bool = False) -> None:
        self.ensure_database(dbname, fresh=fresh)
        self.simulate_supabase(dbname)
        self.apply_setup_sql(dbname)


# --------------------------------------------------------------------------- #
# PostgREST-style RPC caller
# --------------------------------------------------------------------------- #
class _Sig:
    def __init__(self, names, types, n_defaults, volatility):
        self.names = names
        self.types = types
        self.required = set(names[:len(names) - n_defaults])
        self.volatility = volatility


class Rpc:
    """One API connection. Not thread-safe: use one per thread (or a RpcPool)."""

    def __init__(self, dsn: str, role: str = 'anon'):
        self.dsn = dsn
        self.role = role
        self.conn: psycopg.Connection | None = None
        self._sigs: dict[str, list[_Sig]] = {}

    def _connection(self) -> psycopg.Connection:
        if self.conn is None or self.conn.closed or self.conn.broken:
            self.conn = psycopg.connect(self.dsn, autocommit=True)
        return self.conn

    def close(self) -> None:
        if self.conn is not None:
            self.conn.close()

    def _signatures(self, fn: str) -> list[_Sig]:
        if fn in self._sigs:
            return self._sigs[fn]
        rows = self._connection().execute(
            """select coalesce(p.proargnames, '{}'::text[]),
                      array(select pg_catalog.format_type(t, null)
                              from unnest(p.proargtypes::oid[]) with ordinality u(t, o) order by o),
                      p.pronargdefaults, p.provolatile
                 from pg_catalog.pg_proc p
                where p.pronamespace = 'public'::regnamespace and p.proname = %s and p.prokind = 'f'""",
            (fn,)).fetchall()
        sigs = [_Sig(list(r[0])[:len(r[1])], list(r[1]), r[2], r[3]) for r in rows]
        if sigs:
            self._sigs[fn] = sigs
        return sigs

    def _resolve(self, fn: str, keys: set[str]) -> _Sig:
        for s in self._signatures(fn):
            if s.required <= keys <= set(s.names):
                return s
        ks = sorted(keys)
        if ks:
            details = (f"Searched for the function public.{fn} with parameter{'s' if len(ks) > 1 else ''} "
                       f"{', '.join(ks)} or with a single unnamed json/jsonb parameter, "
                       f"but no matches were found in the schema cache.")
        else:
            details = (f"Searched for the function public.{fn} without parameters or with a single "
                       f"unnamed json/jsonb parameter, but no matches were found in the schema cache.")
        raise RpcError('PGRST202', f"Could not find the function public.{fn}({', '.join(ks)}) in the schema cache",
                       details, None, 404)

    def call_text(self, fn: str, args: dict | None = None, raw_body: str | None = None) -> str:
        """Run public.<fn> as PostgREST would; return the JSON response body text."""
        if raw_body is None:
            raw_body = json.dumps(args or {})
            keys = set((args or {}).keys())
        else:
            keys = set(json.loads(raw_body).keys())
        sig = self._resolve(fn, keys)
        used = [(n, t) for n, t in zip(sig.names, sig.types) if n in keys]
        call_args = sql.SQL(', ').join(
            sql.SQL('{} := _.{}').format(sql.Identifier(n), sql.Identifier(n)) for n, _ in used)
        if used:
            cols = sql.SQL(', ').join(sql.SQL('{} {}').format(sql.Identifier(n), sql.SQL(t)) for n, t in used)
            q = sql.SQL('select pg_catalog.to_json(public.{}({}))::text from json_to_record(%s::json) as _({})').format(
                sql.Identifier(fn), call_args, cols)
            params = (raw_body,)
        else:
            q = sql.SQL('select pg_catalog.to_json(public.{}())::text').format(sql.Identifier(fn))
            params = None
        try:
            conn = self._connection()
            with conn.transaction():
                if sig.volatility != 'v':
                    conn.execute('set transaction read only')
                conn.execute(sql.SQL('set local role {}').format(sql.Identifier(self.role)))
                conn.execute("select set_config('statement_timeout', %s, true), "
                             "set_config('request.jwt.claims', %s, true)",
                             (ROLE_TIMEOUTS.get(self.role, '8s'), json.dumps({'role': self.role})))
                row = conn.execute(q, params).fetchone()
            text = row[0] if row else None
            return 'null' if text is None else text
        except psycopg.Error as e:
            if e.sqlstate is None:  # connection-level failure
                raise RpcError('08006', str(e).strip() or 'connection failure', None, None, 503) from None
            d = e.diag
            raise RpcError(e.sqlstate, d.message_primary, d.message_detail, d.message_hint,
                           http_status_for(e.sqlstate, anonymous=(self.role == 'anon'))) from None

    def call(self, fn: str, **args):
        return json.loads(self.call_text(fn, args))


class RpcPool:
    """A small pool of Rpc connections for a threaded HTTP server."""

    def __init__(self, dsn: str, role: str = 'anon', size: int = 12):
        self.dsn, self.role = dsn, role
        self._q: queue.LifoQueue[Rpc] = queue.LifoQueue()
        self._made = 0
        self._size = size
        self._lock = threading.Lock()

    def acquire(self, timeout: float = 15.0) -> Rpc:
        try:
            return self._q.get_nowait()
        except queue.Empty:
            with self._lock:
                if self._made < self._size:
                    self._made += 1
                    return Rpc(self.dsn, self.role)
            return self._q.get(timeout=timeout)

    def release(self, rpc: Rpc) -> None:
        self._q.put(rpc)
