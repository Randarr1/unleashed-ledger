"""HTTP tests for tools/mock_supabase.py (same behaviour suite as test_setup_sql.py).

    <venv>/python tools/test_mock.py                 # starts its own mock on port 8753 (fresh db), then stops it
    python tools/test_mock.py --url http://127.0.0.1:8743   # test an already-running mock (WIPES its data)

Standard library only when --url is used; spawning a mock needs the venv Python
(pgserver + psycopg) because the mock itself needs them.
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sync_cases as sc  # noqa: E402
from sync_cases import RpcError  # noqa: E402

MOCK = Path(__file__).resolve().parent / 'mock_supabase.py'
ORIGINS = ['http://localhost:8742', 'http://127.0.0.1:8742']
PUBLISHABLE = 'sb_publishable_mock_0123456789'
LEGACY_JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiJ9.c2lnbmF0dXJl'
NEEDED_HEADERS = ['apikey', 'authorization', 'content-type', 'x-client-info', 'prefer',
                  'accept-profile', 'content-profile']


class Http:
    def __init__(self, base: str, apikey: str = PUBLISHABLE, origin: str = ORIGINS[0], bearer: str | None = None):
        u = urlsplit(base)
        self.base, self.host, self.port = base, u.hostname, u.port or 80
        self.apikey, self.origin, self.bearer = apikey, origin, bearer

    def request(self, method, path, body=None, headers=None, timeout=60):
        conn = http.client.HTTPConnection(self.host, self.port, timeout=timeout)
        try:
            if isinstance(body, (dict, list)):
                body = json.dumps(body)
            if isinstance(body, str):
                body = body.encode('utf-8')
            conn.request(method, path, body=body, headers=headers or {})
            r = conn.getresponse()
            data = r.read()
            return r.status, {k.lower(): v for k, v in r.getheaders()}, data
        finally:
            conn.close()

    def headers(self, **extra):
        h = {'apikey': self.apikey, 'Content-Type': 'application/json', 'Origin': self.origin}
        if self.bearer:
            h['Authorization'] = 'Bearer ' + self.bearer
        h.update(extra)
        return {k: v for k, v in h.items() if v is not None}

    def post_rpc(self, fn, args, **extra_headers):
        return self.request('POST', f'/rest/v1/rpc/{fn}', args, self.headers(**extra_headers))

    # --- sync_cases client interface ---
    def rpc(self, fn, **args):
        status, _, data = self.post_rpc(fn, args)
        if status == 200:
            return json.loads(data)
        try:
            j = json.loads(data)
        except ValueError:
            j = {'message': data.decode('utf-8', 'replace')}
        raise RpcError(j.get('code'), j.get('message'), j.get('details'), j.get('hint'), status)

    def reset(self):
        status, _, data = self.request('POST', '/__mock/reset', b'{}')
        assert status == 200, data

    def fork(self):
        return Http(self.base, self.apikey, self.origin, self.bearer)

    def close(self):
        pass

    def control(self, path, body=None):
        method = 'GET' if body is None else 'POST'
        status, _, data = self.request(method, path, body)
        return status, json.loads(data) if data else None


def wait_ready(client: Http, proc, seconds=120):
    t0 = time.time()
    while time.time() - t0 < seconds:
        if proc is not None and proc.poll() is not None:
            return False
        try:
            if client.request('GET', '/__mock/state', timeout=3)[0] == 200:
                return True
        except OSError:
            pass
        time.sleep(0.3)
    return False


def http_checks(c: Http, ck: sc.Checker):
    ck.section('mock: control endpoints')
    st, state = c.control('/__mock/state')
    ck.eq('GET /__mock/state -> 200', st, 200)
    ck.eq('RPC calls run as role anon', state.get('rpc_role'), 'anon')
    ck.eq('backed by real Postgres + setup.sql', state.get('backend'), 'postgres+setup.sql')
    c.reset()
    st, state = c.control('/__mock/state')
    ck.eq('reset wipes everything', (state['ledgers'], state['events'], state['images']), (0, 0, 0))
    st, body = c.control('/__mock/fail', {'mode': 'bogus'})
    ck.eq('fail with an unknown mode -> 400', st, 400)

    ck.section('mock: CORS')
    for origin in ORIGINS:
        st, h, data = c.request('OPTIONS', '/rest/v1/rpc/sl_ledger_info', None, {
            'Origin': origin, 'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'apikey, authorization, content-type, x-client-info'})
        ck.ok(f'preflight from {origin} -> 2xx', 200 <= st < 300, st)
        ck.eq(f'preflight from {origin}: Allow-Origin echoes origin', h.get('access-control-allow-origin'), origin)
        methods = [m.strip() for m in h.get('access-control-allow-methods', '').split(',')]
        ck.ok(f'preflight from {origin}: allows POST and OPTIONS', 'POST' in methods and 'OPTIONS' in methods, methods)
        allowed = [x.strip().lower() for x in h.get('access-control-allow-headers', '').split(',')]
        ck.eq(f'preflight from {origin}: allows all Supabase client headers',
              [x for x in NEEDED_HEADERS if x not in allowed], [])
        ck.ok(f'preflight from {origin}: Max-Age set', int(h.get('access-control-max-age', '0')) > 0)
        ck.eq(f'preflight from {origin}: empty body', data, b'')
    st, h, _ = c.request('OPTIONS', '/rest/v1/rpc/sl_ledger_info', None, {
        'Origin': ORIGINS[0], 'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'apikey, x-supabase-api-version'})
    ck.ok('preflight allows extra requested headers (Supabase allows any)',
          'x-supabase-api-version' in h.get('access-control-allow-headers', '').lower())
    st, h, _ = c.request('OPTIONS', '/rest/v1/rpc/sl_ledger_info', None, {'Access-Control-Request-Method': 'POST'})
    ck.eq('preflight without Origin -> Allow-Origin *', h.get('access-control-allow-origin'), '*')

    ck.section('mock: apikey / Authorization')
    st, h, data = c.post_rpc('sl_ledger_info', {'p_code': sc.CODE}, apikey=None)
    ck.eq('no apikey -> 401', st, 401)
    ck.eq('no apikey -> Supabase gateway message', json.loads(data).get('message'), 'No API key found in request')
    ck.eq('401 still carries CORS header (browser can read it)', h.get('access-control-allow-origin'), ORIGINS[0])
    st, h, data = c.post_rpc('sl_create_ledger', {'p_code': sc.CODE, 'p_name': 'Mock Shop'})
    ck.eq('publishable key in apikey only -> 200', st, 200)
    ck.eq('success is JSON', h.get('content-type', '').split(';')[0], 'application/json')
    ck.eq('success carries Allow-Origin', h.get('access-control-allow-origin'), ORIGINS[0])
    st, _, _ = c.post_rpc('sl_ledger_info', {'p_code': sc.CODE}, Authorization='Bearer ' + PUBLISHABLE)
    ck.eq('Bearer <same publishable key> tolerated (Supabase back-compat rule)', st, 200)
    st, _, data = c.post_rpc('sl_ledger_info', {'p_code': sc.CODE}, Authorization='Bearer sb_publishable_other')
    ck.eq('Bearer <different non-JWT key> -> 401', st, 401)
    st, _, _ = c.post_rpc('sl_ledger_info', {'p_code': sc.CODE}, apikey=LEGACY_JWT,
                          Authorization='Bearer ' + LEGACY_JWT)
    ck.eq('legacy eyJ... key in apikey + Bearer -> 200', st, 200)
    st, _, _ = c.post_rpc('sl_ledger_info', {'p_code': sc.CODE}, apikey=LEGACY_JWT)
    ck.eq('legacy eyJ... key in apikey only -> 200', st, 200)

    ck.section('mock: PostgREST-shaped responses')
    st, h, data = c.post_rpc('sl_ledger_info', {'p_code': 'wrong-code-wrong-code-00'})
    ck.eq('P0001 -> HTTP 400', st, 400)
    ck.eq('P0001 body', json.loads(data), {'code': 'P0001', 'details': None, 'hint': None, 'message': 'bad_code'})
    ck.eq('P0001 body bytes are compact like PostgREST', data,
          b'{"code":"P0001","details":null,"hint":null,"message":"bad_code"}')
    ck.eq('error carries Allow-Origin', h.get('access-control-allow-origin'), ORIGINS[0])
    st, _, data = c.post_rpc('sl_push_events', {'p_code': sc.CODE, 'p_events': [dict(sc.ev(1), local=1)]})
    j = json.loads(data)
    ck.ok('bad_input carries a human-readable details string', st == 400 and j['message'] == 'bad_input'
          and 'unknown key "local"' in (j.get('details') or ''), j)
    st, _, data = c.post_rpc('sl_does_not_exist', {'p_code': sc.CODE})
    ck.eq('unknown function -> 404', st, 404)
    ck.eq('unknown function -> PGRST202', json.loads(data).get('code'), 'PGRST202')
    st, _, data = c.post_rpc('sl_ledger_info', {'p_code': sc.CODE, 'p_extra': 1})
    ck.eq('unexpected argument name -> 404 PGRST202', (st, json.loads(data).get('code')), (404, 'PGRST202'))
    st, _, data = c.post_rpc('sl_pull_events', {'p_code': sc.CODE, 'p_after': 0})
    ck.eq('missing argument -> 404 PGRST202', (st, json.loads(data).get('code')), (404, 'PGRST202'))
    st, _, data = c.post_rpc('sl_pull_events', {'p_code': sc.CODE, 'p_after': 0, 'p_limit': 'abc'})
    ck.eq('wrong argument type -> 400 22P02', (st, json.loads(data).get('code')), (400, '22P02'))
    st, _, data = c.request('POST', '/rest/v1/rpc/sl_ledger_info', b'{not json', c.headers())
    ck.eq('invalid JSON -> 400 PGRST102', (st, json.loads(data).get('code')), (400, 'PGRST102'))
    st, _, data = c.request('POST', '/rest/v1/rpc/sl_ledger_info', json.dumps({'p_code': sc.CODE}),
                            c.headers(**{'Content-Type': 'text/plain;charset=UTF-8'}))
    ck.eq('fetch without Content-Type (text/plain) -> rejected', st, 415)
    st, _, data = c.post_rpc('sl_pull_image', {'p_code': sc.CODE, 'p_id': 'missing'})
    ck.eq('missing image -> 200 with body null', (st, data), (200, b'null'))
    st, _, _ = c.request('GET', '/rest/v1/rpc/sl_ledger_info', None, c.headers())
    ck.eq('GET on an RPC -> 405', st, 405)
    st, _, _ = c.request('POST', '/rest/v1/ledgers', b'{}', c.headers())
    ck.eq('table endpoint is not available -> 404', st, 404)

    conn = http.client.HTTPConnection(c.host, c.port, timeout=30)
    try:
        statuses = []
        for _ in range(3):
            conn.request('POST', '/rest/v1/rpc/sl_ledger_info', json.dumps({'p_code': sc.CODE}), c.headers())
            r = conn.getresponse()
            r.read()
            statuses.append(r.status)
        ck.eq('keep-alive: 3 requests on one connection', statuses, [200, 200, 200])
    finally:
        conn.close()

    ck.section('mock: simulated outages')
    try:
        ck.eq('fail mode network accepted', c.control('/__mock/fail', {'mode': 'network'})[0], 200)
        try:
            c.rpc('sl_ledger_info', p_code=sc.CODE)
            ck.ok('network mode: request fails with no HTTP response', False, 'got a response')
        except (http.client.RemoteDisconnected, ConnectionError, http.client.BadStatusLine) as e:
            ck.ok('network mode: request fails with no HTTP response', True, e)
        try:
            c.request('OPTIONS', '/rest/v1/rpc/sl_ledger_info', None,
                      {'Origin': ORIGINS[0], 'Access-Control-Request-Method': 'POST'})
            ck.ok('network mode: preflight also dropped', False, 'got a response')
        except (http.client.RemoteDisconnected, ConnectionError, http.client.BadStatusLine):
            ck.ok('network mode: preflight also dropped', True)
        ck.eq('network mode: control endpoints still work', c.control('/__mock/state')[0], 200)

        c.control('/__mock/fail', {'mode': '500'})
        st, h, data = c.post_rpc('sl_ledger_info', {'p_code': sc.CODE})
        ck.eq('500 mode -> HTTP 500', st, 500)
        ck.ok('500 mode -> JSON error with CORS header',
              json.loads(data).get('code') and h.get('access-control-allow-origin') == ORIGINS[0], (data, h))
        st, _, _ = c.request('OPTIONS', '/rest/v1/rpc/sl_ledger_info', None,
                             {'Origin': ORIGINS[0], 'Access-Control-Request-Method': 'POST'})
        ck.ok('500 mode -> preflight still OK (so fetch sees the 500)', 200 <= st < 300, st)

        c.control('/__mock/fail', {'mode': 'off', 'delay_ms': 400})
        t0 = time.time()
        st, _, _ = c.post_rpc('sl_ledger_info', {'p_code': sc.CODE})
        ck.ok('delay_ms adds latency', st == 200 and time.time() - t0 >= 0.39, time.time() - t0)
    finally:
        c.control('/__mock/fail', {'mode': 'off', 'delay_ms': 0})
    st, _, _ = c.post_rpc('sl_ledger_info', {'p_code': sc.CODE})
    ck.eq('fail mode off -> back to normal', st, 200)
    st, state = c.control('/__mock/state')
    ck.eq('state reports fail mode off', state.get('fail_mode'), 'off')


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--url', help='test an already-running mock at this URL (its data will be wiped)')
    ap.add_argument('--port', type=int, default=8753, help='port for the mock this script starts (default 8753)')
    ap.add_argument('--pgdata', help='passed to the mock it starts')
    a = ap.parse_args()

    proc, log_path = None, None
    base = a.url or f'http://127.0.0.1:{a.port}'
    client = Http(base)
    if not a.url:
        log_fd, log_path = tempfile.mkstemp(prefix='show-ledger-mock-', suffix='.log')
        cmd = [sys.executable, str(MOCK), '--port', str(a.port), '--db', 'showledger_mocktest', '--fresh', '--quiet']
        if a.pgdata:
            cmd += ['--pgdata', a.pgdata]
        print('Starting mock:', ' '.join(cmd), flush=True)
        proc = subprocess.Popen(cmd, stdout=log_fd, stderr=subprocess.STDOUT)
        os.close(log_fd)
    if not wait_ready(client, proc):
        print(f'Mock did not come up at {base}.' + (f' Log: {log_path}' if log_path else ''))
        if log_path:
            print(Path(log_path).read_text(errors='replace')[-3000:])
        if proc:
            proc.kill()
        return 2
    print(f'Mock is up at {base}', flush=True)

    ck = sc.Checker('test_mock')
    try:
        ck.run('http_checks', http_checks, client, ck)
        for case in [sc.case_create, sc.case_bad_code, sc.case_push_validation, sc.case_push_semantics,
                     sc.case_pull, sc.case_images]:
            ck.run(case.__name__, case, client, ck)
        ck.run('concurrency', sc.concurrency_run, client, ck, 'over HTTP (6 writers, reader limit 7)')
        ck.run('concurrency', sc.concurrency_run, client, ck, 'over HTTP (10 writers, 1-event batches)',
               writers=10, batches=20, max_batch=1, reader_limit=3, seed=3)
        ck.section('mock: state after the run')
        st, state = client.control('/__mock/state')
        ck.ok('state counts reflect the last run', st == 200 and state['ledgers'] == 1 and state['events'] == 200, state)
    finally:
        if proc:
            try:
                client.request('POST', '/__mock/shutdown', b'{}', timeout=10)
                proc.wait(timeout=30)
            except Exception:  # noqa: BLE001
                proc.kill()
            print(f'Mock stopped (exit code {proc.returncode}).')
    result = ck.summary()
    if log_path:
        if result == 0:
            os.remove(log_path)
        else:
            print(f'Mock log: {log_path}')
    return result


if __name__ == '__main__':
    sys.exit(main())
