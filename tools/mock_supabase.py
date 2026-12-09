"""Local stand-in for a Supabase project's REST RPC endpoint (no account needed).

    <venv>/python tools/mock_supabase.py [--port 8743] [--host 127.0.0.1]
                                         [--pgdata DIR] [--db NAME] [--fresh] [--key KEY]

In the app's sync settings use:
    Project URL : http://127.0.0.1:8743      (or http://localhost:8743)
    API key     : anything, e.g. sb_publishable_mock   (unless --key is given)

It runs the REAL supabase/setup.sql in an embedded PostgreSQL (pgserver) that
imitates Supabase's roles and default grants, and calls the functions as role
`anon` the way PostgREST does, so responses, error JSON and HTTP statuses match:
    200 + JSON result                      success (a missing image is the body `null`)
    400 {"code":"P0001","details":null,"hint":null,"message":"bad_code"}   raised errors
    400 {"code":"22P02",...}               wrong argument type (e.g. p_limit "abc")
    404 {"code":"PGRST202",...}            unknown function / wrong argument names
    401 {"message":"No API key found in request",...}   missing apikey header
setup.sql is re-applied at every start (it is safe to re-run); data persists
between restarts unless --fresh is given.

Test-only control endpoints (no apikey needed):
    POST /__mock/reset                     wipe all ledgers, events and images
    POST /__mock/fail  {"mode": "off"|"network"|"500", "delay_ms": 0}
         network = close the connection without any response (fetch rejects)
         500     = HTTP 500 JSON error for every /rest/v1 call (preflight still OK)
         delay_ms = optional added latency for /rest/v1 calls
    GET  /__mock/state                     counts + current fail mode
    POST /__mock/shutdown                  stop the server cleanly (used by tests)

Needs: pip install pgserver "psycopg[binary]"
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))

try:
    from pg_sim import Cluster, RpcPool, default_pgdata  # noqa: E402
    from sync_cases import RpcError  # noqa: E402
except ModuleNotFoundError as e:  # pragma: no cover
    sys.exit(f'{e}. Run this with the Python that has: pip install pgserver "psycopg[binary]"')

ALLOW_HEADERS = ['apikey', 'authorization', 'content-type', 'x-client-info', 'prefer',
                 'accept-profile', 'content-profile']
RPC_PATH = re.compile(r'^/rest/v1/rpc/([A-Za-z_][A-Za-z0-9_]*)/?$')
MAX_BODY = 50 * 1024 * 1024


class MockState:
    def __init__(self):
        self.lock = threading.Lock()
        self.fail_mode = 'off'
        self.delay_ms = 0
        self.requests = 0
        self.rpc_calls = 0
        self.started = time.time()


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'ShowLedgerSupabaseMock/1.0'
    # set on the class by main()
    state: MockState
    pool: RpcPool
    cluster: Cluster
    dbname: str
    required_key: str | None = None
    verbose = True

    # ------------------------------------------------------------------ utils
    def log_message(self, fmt, *args):  # quiet default logging; we log in _send
        pass

    def _cors(self, preflight=False, path=''):
        origin = self.headers.get('Origin')
        self.send_header('Access-Control-Allow-Origin', origin or '*')
        if origin:
            self.send_header('Vary', 'Origin')
        if preflight:
            methods = 'GET, POST, OPTIONS' if path.startswith('/__mock') else 'POST, OPTIONS'
            self.send_header('Access-Control-Allow-Methods', methods)
            asked = [h.strip().lower() for h in (self.headers.get('Access-Control-Request-Headers') or '').split(',')
                     if h.strip()]
            allow = ALLOW_HEADERS + [h for h in asked if h not in ALLOW_HEADERS]  # Supabase allows any header
            self.send_header('Access-Control-Allow-Headers', ', '.join(allow))
            self.send_header('Access-Control-Max-Age', '3600')

    def _send(self, status, body: bytes | str | dict | None, preflight=False, extra=None):
        if isinstance(body, dict):
            body = json.dumps(body, separators=(',', ':'), ensure_ascii=False)  # compact, like PostgREST
        if isinstance(body, str):
            body = body.encode('utf-8')
        body = body or b''
        self.send_response(status)
        self._cors(preflight, urlsplit(self.path).path)
        if body:
            self.send_header('Content-Type', 'application/json; charset=utf-8')
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)
        if self.verbose:
            ms = (time.perf_counter() - self._t0) * 1000
            print(f'{self.command} {self.path} -> {status} ({ms:.0f} ms)', flush=True)

    def _err(self, status, code, message, details=None, hint=None):
        self._send(status, {'code': code, 'details': details, 'hint': hint, 'message': message})

    def _read_body(self) -> bytes | None:
        if (self.headers.get('Transfer-Encoding') or '').lower() == 'chunked':
            chunks = []
            while True:
                size = int(self.rfile.readline().strip() or b'0', 16)
                if size == 0:
                    self.rfile.readline()
                    break
                chunks.append(self.rfile.read(size))
                self.rfile.readline()
            return b''.join(chunks)
        n = int(self.headers.get('Content-Length') or 0)
        if n > MAX_BODY:
            return None
        return self.rfile.read(n) if n else b''

    def _drop_connection(self):
        """Simulate a network failure: no status line, just a closed socket."""
        self.close_connection = True
        if self.verbose:
            print(f'{self.command} {self.path} -> (connection dropped: fail mode "network")', flush=True)

    def _rest_failure(self) -> bool:
        """Apply fail mode / latency to /rest/v1 requests. True if handled."""
        with self.state.lock:
            mode, delay = self.state.fail_mode, self.state.delay_ms
        if delay:
            time.sleep(delay / 1000)
        if mode == 'network':
            self._drop_connection()
            return True
        if mode == '500' and self.command != 'OPTIONS':
            self._err(500, 'XX000', 'mock: simulated server error (fail mode "500")')
            return True
        return False

    # ------------------------------------------------------------------ verbs
    def handle_one_request(self):
        self._t0 = time.perf_counter()
        super().handle_one_request()

    def do_OPTIONS(self):
        with self.state.lock:
            self.state.requests += 1
        path = urlsplit(self.path).path
        if path.startswith('/rest/') and self._rest_failure():
            return
        self._send(200, None, preflight=True)

    def do_GET(self):
        with self.state.lock:
            self.state.requests += 1
        path = urlsplit(self.path).path
        if path == '/__mock/state':
            return self._send(200, self._state())
        if path == '/':
            return self._send(200, {'mock': 'Show Ledger Supabase stand-in',
                                    'rpc': 'POST /rest/v1/rpc/<function>',
                                    'control': ['POST /__mock/reset', 'POST /__mock/fail', 'GET /__mock/state']})
        if RPC_PATH.match(path):
            if self._rest_failure():
                return
            return self._err(405, 'PGRST101', 'Only POST is supported by this mock for RPC calls')
        self._err(404, 'PGRST125', 'Invalid path specified in request URL')

    def do_POST(self):
        with self.state.lock:
            self.state.requests += 1
        path = urlsplit(self.path).path
        body = self._read_body()
        if body is None:
            self.close_connection = True
            return self._send(413, {'message': 'Payload too large'})
        if path.startswith('/__mock/'):
            return self._control(path, body)
        m = RPC_PATH.match(path)
        if not m:
            if path.startswith('/rest/') and self._rest_failure():
                return
            return self._err(404, 'PGRST125', 'Invalid path specified in request URL')
        if self._rest_failure():
            return
        if not self._auth_ok():
            return
        ctype = (self.headers.get('Content-Type') or 'application/json').split(';')[0].strip().lower()
        if ctype != 'application/json':
            return self._err(415, 'PGRST107', f'None of these media types are available: {ctype}',
                             'Send the body with Content-Type: application/json')
        try:
            text = body.decode('utf-8') if body else '{}'
            args = json.loads(text)
        except (UnicodeDecodeError, json.JSONDecodeError):
            return self._err(400, 'PGRST102', 'Empty or invalid json')
        if not isinstance(args, dict):
            return self._err(400, 'PGRST102', 'Empty or invalid json',
                             'This mock only supports a JSON object of named arguments')
        with self.state.lock:
            self.state.rpc_calls += 1
        try:
            rpc = self.pool.acquire()
        except Exception:  # noqa: BLE001
            return self._err(503, 'PGRST000', 'mock: database connection pool exhausted')
        try:
            result = rpc.call_text(m.group(1), raw_body=text)
        except RpcError as e:
            return self._send(e.status or 400, e.body())
        finally:
            self.pool.release(rpc)
        self._send(200, result)

    def do_PUT(self):
        self._other()

    do_PATCH = do_DELETE = do_PUT

    def _other(self):
        self._read_body()
        self._err(405, 'PGRST101', f'Unsupported HTTP method: {self.command}')

    # ------------------------------------------------------------------ auth
    def _auth_ok(self) -> bool:
        key = self.headers.get('apikey') or (parse_qs(urlsplit(self.path).query).get('apikey') or [None])[0]
        if not key:
            self._send(401, {'message': 'No API key found in request',
                             'hint': 'No `apikey` request header or url param was found.'})
            return False
        if self.required_key and key != self.required_key:
            self._send(401, {'message': 'Invalid API key',
                             'hint': 'Double check your Supabase `anon` or `service_role` API key.'})
            return False
        auth = self.headers.get('Authorization')
        if auth is not None:
            if not auth.startswith('Bearer '):
                self._err(401, 'PGRST301', 'Authorization header must be "Bearer <token>"')
                return False
            token = auth[7:].strip()
            if token.startswith('eyJ'):
                pass  # a legacy anon JWT (or a user JWT); the mock does not verify signatures
            elif token == key:
                print('  note: Authorization: Bearer <same publishable key> sent. Supabase tolerates this only '
                      'for backward compatibility; the contract says send it only for legacy eyJ... keys.',
                      flush=True)
            else:
                self._err(401, 'PGRST301', 'Expected 3 parts in JWT; got 1',
                          'A non-JWT key in Authorization must equal the apikey header '
                          '(better: omit Authorization for sb_publishable_ keys)')
                return False
        return True

    # ------------------------------------------------------------------ control
    def _state(self) -> dict:
        with self.cluster.admin(self.dbname) as c:
            counts = c.execute('select (select count(*) from public.ledgers), (select count(*) from public.events),'
                               ' (select count(*) from public.images),'
                               ' (select coalesce(max(seq), 0) from public.events)').fetchone()
            role = None
            with c.transaction():
                c.execute('set local role anon')
                role = c.execute('select current_user').fetchone()[0]
        with self.state.lock:
            return {'ledgers': counts[0], 'events': counts[1], 'images': counts[2], 'max_seq': counts[3],
                    'fail_mode': self.state.fail_mode, 'delay_ms': self.state.delay_ms,
                    'requests': self.state.requests, 'rpc_calls': self.state.rpc_calls,
                    'rpc_role': role, 'backend': 'postgres+setup.sql', 'database': self.dbname,
                    'uptime_s': round(time.time() - self.state.started, 1)}

    def _control(self, path, body):
        if path == '/__mock/reset':
            with self.cluster.admin(self.dbname) as c:
                c.execute('truncate public.ledgers, public.events, public.images restart identity cascade')
            return self._send(200, {'ok': True, **self._state()})
        if path == '/__mock/fail':
            try:
                req = json.loads(body or b'{}')
                mode = req.get('mode', 'off')
                delay = int(req.get('delay_ms', 0))
                assert mode in ('off', 'network', '500') and 0 <= delay <= 60000
            except Exception:  # noqa: BLE001
                return self._send(400, {'error': 'body must be {"mode": "off"|"network"|"500", "delay_ms": 0..60000}'})
            with self.state.lock:
                self.state.fail_mode, self.state.delay_ms = mode, delay
            print(f'  fail mode -> {mode}, delay {delay} ms', flush=True)
            return self._send(200, {'ok': True, 'fail_mode': mode, 'delay_ms': delay})
        if path == '/__mock/shutdown':
            if self.client_address[0] not in ('127.0.0.1', '::1'):
                return self._send(403, {'error': 'local only'})
            self._send(200, {'ok': True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        self._send(404, {'error': 'unknown control endpoint'})


def main():
    ap = argparse.ArgumentParser(description='Show Ledger: local Supabase REST RPC stand-in')
    ap.add_argument('--port', type=int, default=8743)
    ap.add_argument('--host', default='127.0.0.1', help='use 0.0.0.0 to reach it from a phone on the LAN')
    ap.add_argument('--pgdata', default=None, help=f'embedded Postgres data dir (default {default_pgdata()})')
    ap.add_argument('--db', default='showledger_mock', help='database name inside the embedded Postgres')
    ap.add_argument('--fresh', action='store_true', help='start from an empty database')
    ap.add_argument('--key', default=None, help='require exactly this apikey (default: any non-empty key)')
    ap.add_argument('--quiet', action='store_true', help='do not log each request')
    a = ap.parse_args()

    print('Starting embedded PostgreSQL and applying supabase/setup.sql ...', flush=True)
    cluster = Cluster(a.pgdata)
    cluster.prepare(a.db, fresh=a.fresh)

    Handler.state = MockState()
    Handler.pool = RpcPool(cluster.dsn(a.db, 'authenticator'), 'anon', size=16)
    Handler.cluster = cluster
    Handler.dbname = a.db
    Handler.required_key = a.key
    Handler.verbose = not a.quiet

    httpd = ThreadingHTTPServer((a.host, a.port), Handler)
    httpd.daemon_threads = True
    shown = '127.0.0.1' if a.host in ('127.0.0.1', '0.0.0.0') else a.host
    print(f'Show Ledger Supabase mock running at http://{shown}:{a.port}  '
          f'(RPC: POST http://{shown}:{a.port}/rest/v1/rpc/<fn>; db "{a.db}")', flush=True)
    print(f'  apikey: {"must be " + repr(a.key) if a.key else "any non-empty value, e.g. sb_publishable_mock"}',
          flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        print('Mock stopped.', flush=True)


if __name__ == '__main__':
    main()
