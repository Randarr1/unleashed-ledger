"""Behaviour tests for the Show Ledger sync functions, shared by
test_setup_sql.py (real Postgres, called as role anon) and test_mock.py (HTTP).

Standard library only. A "client" must provide:
    rpc(fn, **args)  -> parsed JSON result, or raise RpcError
    reset()          -> wipe all ledgers/events/images
    fork()           -> an independent client for use in another thread
    close()          -> release resources (may be a no-op)
"""
from __future__ import annotations

import base64
import os
import random
import re
import threading
import time
import traceback

CODE = 'SL-test-join-code-7f3a9c1e2b'          # 28 chars
OTHER_CODE = 'SL-test-join-code-other-000'     # valid length, never created
UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
EVENT_KEYS = {'seq', 'id', 'type', 'data', 'at', 'device', 'author'}
MAX_IMAGE = 1572864
BASE_AT = 1765300000000


class RpcError(Exception):
    """An error response: PostgREST JSON fields plus the HTTP status."""

    def __init__(self, code, message, details=None, hint=None, status=None):
        super().__init__(f'{status} {code} {message}' + (f' ({details})' if details else ''))
        self.code, self.message, self.details, self.hint, self.status = code, message, details, hint, status

    def body(self) -> dict:
        return {'code': self.code, 'details': self.details, 'hint': self.hint, 'message': self.message}


class Checker:
    def __init__(self, title: str):
        self.title = title
        self.passed = 0
        self.failures: list[str] = []
        self.section_name = ''
        self._lock = threading.Lock()

    def section(self, name: str) -> None:
        self.section_name = name
        print(f'\n== {name}', flush=True)

    def ok(self, name: str, cond, detail='') -> bool:
        with self._lock:
            if cond:
                self.passed += 1
            else:
                msg = f'[{self.section_name}] {name}' + (f' -- {detail}' if detail else '')
                self.failures.append(msg)
                print('  FAIL', msg, flush=True)
        return bool(cond)

    def eq(self, name: str, got, want) -> bool:
        return self.ok(name, got == want, f'got {short(got)!s}, want {short(want)!s}')

    def raises(self, name: str, fn, message: str, code: str = 'P0001', status: int | None = 400):
        """Expect fn() to fail with this PostgREST code/message (and HTTP status, if known)."""
        try:
            got = fn()
        except RpcError as e:
            good = e.code == code and e.message == message and (status is None or e.status in (None, status))
            return self.ok(name, good, f'got {e.status} {e.code} {e.message!r} (details: {e.details})')
        return self.ok(name, False, f'expected {code} {message}, got success: {short(got)}')

    def run(self, _name: str, _fn, *args, **kw):
        """Run a group of checks; an unexpected exception counts as one failure."""
        try:
            return _fn(*args, **kw)
        except Exception:
            self.ok(f'{_name} crashed', False, traceback.format_exc(limit=6))
            return None

    def summary(self) -> int:
        total = self.passed + len(self.failures)
        print(f'\n{self.title}: {self.passed} passed, {len(self.failures)} failed, {total} checks total')
        for f in self.failures:
            print('  -', f)
        return 0 if not self.failures else 1


def short(v, n=160):
    s = repr(v)
    return s if len(s) <= n else s[:n] + '...'


def ev(i, **over):
    e = {'id': f'ev-{i}', 'type': 'card.buy', 'data': {'n': i, 'name': f'Card {i}'},
         'at': BASE_AT + (i if isinstance(i, int) else 0), 'device': 'dev-A', 'author': 'Sam'}
    e.update(over)
    return e


def b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode('ascii')


def fresh_ledger(c, code=CODE, name='Unleashed Test Shop'):
    c.reset()
    return c.rpc('sl_create_ledger', p_code=code, p_name=name)


def pull_all(c, code=CODE, page=1000):
    out, cursor = [], 0
    while True:
        r = c.rpc('sl_pull_events', p_code=code, p_after=cursor, p_limit=page)
        if not r['events']:
            return out, r
        out.extend(r['events'])
        cursor = r['events'][-1]['seq']


# --------------------------------------------------------------------------- #
def case_create(c, ck: Checker):
    ck.section('sl_create_ledger')
    c.reset()
    bad = [
        ('code null', None, 'Shop'),
        ('code 19 chars', 'x' * 19, 'Shop'),
        ('code 201 chars', 'x' * 201, 'Shop'),
        ('name null', CODE, None),
        ('name empty', CODE, ''),
        ('name only spaces', CODE, '   \t '),
        ('name 81 chars', CODE, 'n' * 81),
    ]
    for label, code, name in bad:
        ck.raises(f'create rejects {label} -> bad_input',
                  lambda: c.rpc('sl_create_ledger', p_code=code, p_name=name), 'bad_input')
    ck.raises('nothing was created by rejected calls', lambda: c.rpc('sl_ledger_info', p_code=CODE), 'bad_code')

    r = c.rpc('sl_create_ledger', p_code='c' * 20, p_name='n' * 80)
    ck.ok('code of exactly 20 chars + name of 80 chars accepted', UUID_RE.match(str(r.get('ledger_id', ''))), r)
    c.reset()
    r = c.rpc('sl_create_ledger', p_code='c' * 200, p_name='  Pokémon 🃏 Shop  ')
    ck.eq('code of exactly 200 chars accepted; name trimmed, unicode kept', r.get('name'), 'Pokémon 🃏 Shop')
    ck.eq('unicode name round-trips via sl_ledger_info',
          c.rpc('sl_ledger_info', p_code='c' * 200).get('name'), 'Pokémon 🃏 Shop')
    c.reset()

    r = c.rpc('sl_create_ledger', p_code=CODE, p_name='  Unleashed Test Shop  ')
    ck.eq('create returns exactly ledger_id + name', set(r), {'ledger_id', 'name'})
    ck.ok('ledger_id is a uuid', UUID_RE.match(str(r.get('ledger_id'))), r)
    ck.eq('name is trimmed', r.get('name'), 'Unleashed Test Shop')
    ck.raises('second create (other code) -> ledger_exists',
              lambda: c.rpc('sl_create_ledger', p_code=OTHER_CODE, p_name='Thief'), 'ledger_exists')
    ck.raises('second create (same code) -> ledger_exists',
              lambda: c.rpc('sl_create_ledger', p_code=CODE, p_name='Again'), 'ledger_exists')
    info = c.rpc('sl_ledger_info', p_code=CODE)
    ck.eq('ledger_info on fresh ledger',
          info, {'ledger_id': r['ledger_id'], 'name': 'Unleashed Test Shop',
                 'event_count': 0, 'max_seq': 0, 'image_count': 0})
    ck.raises('ledger_info with the OTHER code -> bad_code',
              lambda: c.rpc('sl_ledger_info', p_code=OTHER_CODE), 'bad_code')


def case_bad_code(c, ck: Checker):
    ck.section('bad_code for every function')
    fresh_ledger(c)
    c.rpc('sl_push_image', p_code=CODE, p_id='img-x', p_mime='image/png', p_data=b64(b'\x89PNG....'))
    wrong_codes = [('wrong code', 'SL-wrong-join-code-000000'), ('empty code', ''), ('null code', None),
                   ('code + trailing space', CODE + ' '), ('code upper-cased', CODE.upper()),
                   ('short code', 'abc')]
    calls = {
        'sl_ledger_info': {},
        'sl_push_events': {'p_events': [ev(1)]},
        'sl_pull_events': {'p_after': 0, 'p_limit': 10},
        'sl_push_image': {'p_id': 'img-1', 'p_mime': 'image/jpeg', 'p_data': b64(b'\xff\xd8\xff1234')},
        'sl_pull_image': {'p_id': 'img-x'},
        'sl_has_images': {'p_ids': ['img-x']},
    }
    for fn, args in calls.items():
        for label, code in wrong_codes:
            ck.raises(f'{fn} with {label} -> bad_code', lambda: c.rpc(fn, p_code=code, **args), 'bad_code')
    # bad_code wins over input validation (no probing without the code)
    ck.raises('push with wrong code AND bad input -> bad_code',
              lambda: c.rpc('sl_push_events', p_code=OTHER_CODE, p_events=[]), 'bad_code')
    ck.raises('pull with wrong code AND bad input -> bad_code',
              lambda: c.rpc('sl_pull_events', p_code=OTHER_CODE, p_after=None, p_limit=None), 'bad_code')
    info = c.rpc('sl_ledger_info', p_code=CODE)
    ck.eq('nothing written by bad_code calls (events)', info['event_count'], 0)
    ck.eq('nothing written by bad_code calls (images)', info['image_count'], 1)


def case_push_validation(c, ck: Checker):
    ck.section('sl_push_events input validation')
    fresh_ledger(c)
    good = ev(1)

    def without(key):
        e = dict(good)
        e.pop(key)
        return e

    cases = [
        ('p_events null', None),
        ('p_events is an object', {'id': 'x'}),
        ('p_events is a string', 'not an array'),
        ('p_events is a number', 5),
        ('empty array', []),
        ('501 items', [ev(i) for i in range(501)]),
        ('item is a number', [5]),
        ('item is a string', ['ev']),
        ('item is null', [None]),
        ('item is an array', [[good]]),
        ('missing id', [without('id')]),
        ('id empty', [ev(1, id='')]),
        ('id 101 chars', [ev(1, id='i' * 101)]),
        ('id is a number', [ev(1, id=123)]),
        ('id is null', [ev(1, id=None)]),
        ('missing type', [without('type')]),
        ('type empty', [ev(1, type='')]),
        ('type 41 chars', [ev(1, type='t' * 41)]),
        ('type is an object', [ev(1, type={'a': 1})]),
        ('missing data', [without('data')]),
        ('data is an array', [ev(1, data=[1, 2])]),
        ('data is a string', [ev(1, data='{"a":1}')]),
        ('data is null', [ev(1, data=None)]),
        ('data is a number', [ev(1, data=7)]),
        ('missing at', [without('at')]),
        ('at is a string', [ev(1, at='1765300000000')]),
        ('at is fractional', [ev(1, at=1765300000000.5)]),
        ('at is negative', [ev(1, at=-1)]),
        ('at beyond 2^53-1', [ev(1, at=9007199254740992)]),
        ('at is null', [ev(1, at=None)]),
        ('at is boolean', [ev(1, at=True)]),
        ('missing device', [without('device')]),
        ('device empty', [ev(1, device='')]),
        ('device 101 chars', [ev(1, device='d' * 101)]),
        ('author is a number', [ev(1, author=42)]),
        ('author 101 chars', [ev(1, author='a' * 101)]),
        ('author is an object', [ev(1, author={'n': 'Sam'})]),
        ('unknown key "seq"', [ev(1, seq=None)]),
        ('unknown key "local"', [ev(1, local=3)]),
        ('bad item last of 3 (whole call rejected)', [ev(1), ev(2), ev(3, type='')]),
    ]
    for label, payload in cases:
        ck.raises(f'{label} -> bad_input', lambda: c.rpc('sl_push_events', p_code=CODE, p_events=payload), 'bad_input')

    # data size: measured on Postgres' jsonb text: {"s": "<n chars>"} is n + 9 bytes
    ck.raises('data of 65537 bytes -> too_large',
              lambda: c.rpc('sl_push_events', p_code=CODE, p_events=[ev(1, data={'s': 'x' * 65528})]), 'too_large')
    ck.raises('data of 70 KB -> too_large',
              lambda: c.rpc('sl_push_events', p_code=CODE, p_events=[ev(1, data={'s': 'x' * 70000})]), 'too_large')
    ck.raises('too_large item after a good one -> nothing inserted',
              lambda: c.rpc('sl_push_events', p_code=CODE,
                            p_events=[ev(1), ev(2, data={'s': 'y' * 66000})]), 'too_large')
    ck.eq('no rows were written by any rejected push', c.rpc('sl_ledger_info', p_code=CODE)['event_count'], 0)

    r = c.rpc('sl_push_events', p_code=CODE, p_events=[ev('big', data={'s': 'x' * 65527})])
    ck.ok('data of exactly 65536 bytes accepted', isinstance(r, list) and len(r) == 1, r)

    edge = [ev('noauthor'), ev('nullauthor', author=None), ev('emptyauthor', author=''),
            ev('author100', author='a' * 100), ev('at0', at=0), ev('atmax', at=9007199254740991),
            ev('atfloat', at=1700000000000.0), ev('x', id='i' * 100, type='t' * 40, device='d' * 100)]
    del edge[0]['author']
    r = c.rpc('sl_push_events', p_code=CODE, p_events=edge)
    ck.eq('boundary-valid events accepted', [x['id'] for x in r], [e['id'] for e in edge])
    got = {e['id']: e for e in pull_all(c)[0]}
    ck.ok('omitted author is stored as null', got.get('ev-noauthor', {}).get('author', 'missing') is None, got.get('ev-noauthor'))
    ck.ok('null author stays null', got.get('ev-nullauthor', {}).get('author', 'missing') is None)
    ck.eq('empty author stays empty string', got.get('ev-emptyauthor', {}).get('author'), '')
    ck.eq('at = 0 round-trips', got.get('ev-at0', {}).get('at'), 0)
    ck.eq('at = 2^53-1 round-trips exactly', got.get('ev-atmax', {}).get('at'), 9007199254740991)
    ck.eq('at = 1700000000000.0 stored as integer', got.get('ev-atfloat', {}).get('at'), 1700000000000)

    many = [ev(f'bulk-{i}') for i in range(500)]
    r = c.rpc('sl_push_events', p_code=CODE, p_events=many)
    ck.eq('500 items accepted, one result per item in input order', [x['id'] for x in r], [e['id'] for e in many])
    seqs = [x['seq'] for x in r]
    ck.ok('500-item batch: seqs strictly increase in array order', all(a < b for a, b in zip(seqs, seqs[1:])))


def case_push_semantics(c, ck: Checker):
    ck.section('sl_push_events semantics (idempotency, order)')
    fresh_ledger(c)
    e1, e2, e3 = ev(1), ev(2), ev(3)
    r1 = c.rpc('sl_push_events', p_code=CODE, p_events=[e1, e2, e3])
    ck.eq('result is [{id, seq}] per input', [sorted(x) for x in r1], [['id', 'seq']] * 3)
    ck.eq('ids in input order', [x['id'] for x in r1], ['ev-1', 'ev-2', 'ev-3'])
    s = [x['seq'] for x in r1]
    ck.ok('seqs are integers that increase in array order',
          all(isinstance(v, int) for v in s) and s[0] < s[1] < s[2], s)
    info = c.rpc('sl_ledger_info', p_code=CODE)
    ck.eq('event_count after first push', info['event_count'], 3)
    ck.eq('max_seq after first push', info['max_seq'], s[2])

    r2 = c.rpc('sl_push_events', p_code=CODE, p_events=[e1, e2, e3])
    ck.eq('re-push returns the same seqs', r2, r1)
    ck.eq('re-push adds no rows', c.rpc('sl_ledger_info', p_code=CODE)['event_count'], 3)

    changed = dict(e1, data={'n': 999, 'evil': True}, type='card.sell')
    r3 = c.rpc('sl_push_events', p_code=CODE, p_events=[changed])
    ck.eq('re-push of an id with different payload returns original seq', r3, [r1[0]])
    stored = {e['id']: e for e in pull_all(c)[0]}
    ck.eq('first write wins (payload unchanged)', (stored['ev-1']['type'], stored['ev-1']['data']),
          ('card.buy', e1['data']))

    r4 = c.rpc('sl_push_events', p_code=CODE, p_events=[e2, ev(4), e1, ev(5)])
    ck.eq('mixed batch: known ids keep their seqs', (r4[0]['seq'], r4[2]['seq']), (s[1], s[0]))
    ck.ok('mixed batch: new ids get new increasing seqs', s[2] < r4[1]['seq'] < r4[3]['seq'], r4)
    ck.eq('duplicates do not burn seq numbers (new seq == previous max + 1)', r4[1]['seq'], s[2] + 1)

    r5 = c.rpc('sl_push_events', p_code=CODE, p_events=[ev(6), ev(6, data={'dup': 1})])
    ck.ok('same id twice in one batch -> same seq for both', r5[0]['seq'] == r5[1]['seq'], r5)
    ck.eq('same id twice in one batch -> one row', c.rpc('sl_ledger_info', p_code=CODE)['event_count'], 6)

    order = [ev('zeta'), ev('alpha'), ev('mid'), ev('0first')]
    r6 = c.rpc('sl_push_events', p_code=CODE, p_events=order)
    ck.eq('results follow input order (not id order)', [x['id'] for x in r6], [e['id'] for e in order])
    s6 = [x['seq'] for x in r6]
    ck.ok('seqs increase in the client array order', all(a < b for a, b in zip(s6, s6[1:])), s6)

    nested = {'card': {'name': 'Charizard ex – 1st Ed. ★', 'grade': None, 'tags': ['psa', 10, True, 1.5]},
              'priceCents': 123456, 'emoji': '🃏', 'quote': 'he said "hi"\n', 'big': 9007199254740991}
    c.rpc('sl_push_events', p_code=CODE, p_events=[ev('rich', data=nested)])
    rich = {e['id']: e for e in pull_all(c)[0]}['ev-rich']
    ck.eq('data object round-trips exactly (unicode, nesting, numbers)', rich['data'], nested)
    ck.eq('pulled event has exactly the contract keys', set(rich), EVENT_KEYS)
    ck.eq('pulled event fields', (rich['type'], rich['at'], rich['device'], rich['author']),
          ('card.buy', BASE_AT, 'dev-A', 'Sam'))


def case_pull(c, ck: Checker):
    ck.section('sl_pull_events paging')
    fresh_ledger(c)
    pushed = []
    for b in range(5):
        r = c.rpc('sl_push_events', p_code=CODE, p_events=[ev(f'p{b}-{i}') for i in range(5)])
        pushed.extend(r)
    full = c.rpc('sl_pull_events', p_code=CODE, p_after=0, p_limit=1000)
    ck.eq('pull result keys', set(full), {'events', 'max_seq', 'event_count'})
    ck.eq('pull(0) returns every event in seq order', [(e['id'], e['seq']) for e in full['events']],
          [(x['id'], x['seq']) for x in pushed])
    ck.eq('event_count', full['event_count'], 25)
    ck.eq('max_seq', full['max_seq'], pushed[-1]['seq'])
    ck.ok('every event has exactly the contract keys', all(set(e) == EVENT_KEYS for e in full['events']))

    pages, cursor, page_ok = [], 0, True
    while True:
        r = c.rpc('sl_pull_events', p_code=CODE, p_after=cursor, p_limit=4)
        page_ok &= len(r['events']) <= 4 and r['event_count'] == 25 and r['max_seq'] == full['max_seq']
        page_ok &= all(e['seq'] > cursor for e in r['events'])
        if not r['events']:
            break
        pages.append(r['events'])
        cursor = r['events'][-1]['seq']
    ck.ok('paging with p_limit=4: pages <= 4, seq > cursor, whole-ledger totals on every page', page_ok)
    ck.eq('paging collects every event exactly once', [e['seq'] for p in pages for e in p],
          [e['seq'] for e in full['events']])
    ck.eq('page count', len(pages), 7)

    mid = full['events'][9]['seq']
    r = c.rpc('sl_pull_events', p_code=CODE, p_after=mid, p_limit=3)
    ck.eq('p_after in the middle', [e['seq'] for e in r['events']], [e['seq'] for e in full['events'][10:13]])
    ck.eq('p_limit 0 clamps to 1', len(c.rpc('sl_pull_events', p_code=CODE, p_after=0, p_limit=0)['events']), 1)
    ck.eq('p_limit -5 clamps to 1', len(c.rpc('sl_pull_events', p_code=CODE, p_after=0, p_limit=-5)['events']), 1)
    r = c.rpc('sl_pull_events', p_code=CODE, p_after=full['max_seq'], p_limit=10)
    ck.eq('p_after = max_seq -> no events, totals still whole ledger',
          (r['events'], r['max_seq'], r['event_count']), ([], full['max_seq'], 25))
    ck.eq('p_after beyond max_seq -> no events',
          c.rpc('sl_pull_events', p_code=CODE, p_after=10 ** 15, p_limit=10)['events'], [])
    ck.raises('p_after null -> bad_input', lambda: c.rpc('sl_pull_events', p_code=CODE, p_after=None, p_limit=10), 'bad_input')
    ck.raises('p_after -1 -> bad_input', lambda: c.rpc('sl_pull_events', p_code=CODE, p_after=-1, p_limit=10), 'bad_input')
    ck.raises('p_limit null -> bad_input', lambda: c.rpc('sl_pull_events', p_code=CODE, p_after=0, p_limit=None), 'bad_input')

    for b in range(3):
        c.rpc('sl_push_events', p_code=CODE, p_events=[ev(f'bulk{b}-{i}') for i in range(500)])
    r = c.rpc('sl_pull_events', p_code=CODE, p_after=0, p_limit=5000)
    ck.eq('p_limit 5000 clamps to 1000', len(r['events']), 1000)
    ck.eq('event_count with 1525 events', r['event_count'], 1525)
    rest = c.rpc('sl_pull_events', p_code=CODE, p_after=r['events'][-1]['seq'], p_limit=1000)
    ck.eq('second page has the remaining 525', len(rest['events']), 525)
    info = c.rpc('sl_ledger_info', p_code=CODE)
    ck.eq('ledger_info agrees with pull (event_count, max_seq)', (info['event_count'], info['max_seq']),
          (r['event_count'], r['max_seq']))


def case_images(c, ck: Checker):
    ck.section('images: push / pull / has')
    fresh_ledger(c)
    rnd = random.Random(7)
    jpeg = b'\xff\xd8\xff\xe0' + bytes(rnd.getrandbits(8) for _ in range(1000))
    png = b'\x89PNG\r\n\x1a\n' + bytes(rnd.getrandbits(8) for _ in range(300))
    webp = b'RIFF\x00\x00\x00\x00WEBP' + b'\xfb\xff\xfe' * 50

    r = c.rpc('sl_push_image', p_code=CODE, p_id='img-1', p_mime='image/jpeg', p_data=b64(jpeg))
    ck.eq('push jpeg returns {id, bytes}', r, {'id': 'img-1', 'bytes': len(jpeg)})
    ck.eq('pull_image returns {id, mime, data}', c.rpc('sl_pull_image', p_code=CODE, p_id='img-1'),
          {'id': 'img-1', 'mime': 'image/jpeg', 'data': b64(jpeg)})
    ck.eq('pull_image of a missing id -> null', c.rpc('sl_pull_image', p_code=CODE, p_id='nope'), None)
    ck.eq('push png', c.rpc('sl_push_image', p_code=CODE, p_id='img-2', p_mime='image/png', p_data=b64(png)),
          {'id': 'img-2', 'bytes': len(png)})
    ck.eq('push webp', c.rpc('sl_push_image', p_code=CODE, p_id='img-3', p_mime='image/webp', p_data=b64(webp)),
          {'id': 'img-3', 'bytes': len(webp)})
    ck.eq('image_count', c.rpc('sl_ledger_info', p_code=CODE)['image_count'], 3)

    r = c.rpc('sl_push_image', p_code=CODE, p_id='img-1', p_mime='image/png', p_data=b64(png))
    ck.eq('re-push of an existing id returns the stored size', r, {'id': 'img-1', 'bytes': len(jpeg)})
    ck.eq('images are immutable (original kept)', c.rpc('sl_pull_image', p_code=CODE, p_id='img-1')['data'], b64(jpeg))

    for label, mime in [('image/gif', 'image/gif'), ('upper-case', 'IMAGE/JPEG'), ('empty', ''),
                        ('null', None), ('with params', 'image/jpeg; q=1')]:
        ck.raises(f'mime {label} -> bad_input',
                  lambda: c.rpc('sl_push_image', p_code=CODE, p_id='m', p_mime=mime, p_data=b64(jpeg)), 'bad_input')

    good = b64(webp)
    assert '+' in good or '/' in good
    for label, data in [
        ('garbage', 'not base64!!'), ('length not multiple of 4', 'abc'),
        ('data: URL prefix', 'data:image/jpeg;base64,' + b64(jpeg)),
        ('url-safe alphabet', good.replace('+', '-').replace('/', '_')),
        ('empty string', ''), ('null', None), ('embedded newline', good[:8] + '\n' + good[8:]),
        ('leading space', ' ' + good[1:]), ('too much padding', 'A==='), ('padding in the middle', 'AA==AAAA'),
    ]:
        ck.raises(f'base64 {label} -> bad_input',
                  lambda: c.rpc('sl_push_image', p_code=CODE, p_id='b', p_mime='image/jpeg', p_data=data), 'bad_input')

    for label, pid in [('empty', ''), ('101 chars', 'i' * 101), ('null', None)]:
        ck.raises(f'push_image id {label} -> bad_input',
                  lambda: c.rpc('sl_push_image', p_code=CODE, p_id=pid, p_mime='image/jpeg', p_data=b64(jpeg)), 'bad_input')
        ck.raises(f'pull_image id {label} -> bad_input',
                  lambda: c.rpc('sl_pull_image', p_code=CODE, p_id=pid), 'bad_input')

    exact = b'\xff\xd8\xff' + os.urandom(MAX_IMAGE - 3)
    r = c.rpc('sl_push_image', p_code=CODE, p_id='img-max', p_mime='image/jpeg', p_data=b64(exact))
    ck.eq('image of exactly 1,572,864 bytes accepted', r, {'id': 'img-max', 'bytes': MAX_IMAGE})
    ck.eq('max-size image round-trips', c.rpc('sl_pull_image', p_code=CODE, p_id='img-max')['data'], b64(exact))
    ck.raises('image of 1,572,865 bytes -> too_large',
              lambda: c.rpc('sl_push_image', p_code=CODE, p_id='img-big', p_mime='image/jpeg',
                            p_data=b64(exact + b'\x00')), 'too_large')
    ck.raises('image of 3 MB -> too_large',
              lambda: c.rpc('sl_push_image', p_code=CODE, p_id='img-big', p_mime='image/jpeg',
                            p_data=b64(exact * 2)), 'too_large')

    ck.eq('has_images: [] -> []', c.rpc('sl_has_images', p_code=CODE, p_ids=[]), [])
    ck.eq('has_images: keeps input order, drops missing and duplicates',
          c.rpc('sl_has_images', p_code=CODE, p_ids=['img-3', 'nope', 'img-1', 'img-3', 'img-2']),
          ['img-3', 'img-1', 'img-2'])
    ids500 = [f'x{i}' for i in range(499)] + ['img-2']
    ck.eq('has_images: 500 ids accepted', c.rpc('sl_has_images', p_code=CODE, p_ids=ids500), ['img-2'])
    for label, ids in [('null', None), ('501 ids', [f'x{i}' for i in range(501)]), ('a null id', ['img-1', None]),
                       ('an empty id', ['']), ('a 101-char id', ['i' * 101]), ('nested arrays', [['img-1']])]:
        ck.raises(f'has_images {label} -> bad_input',
                  lambda: c.rpc('sl_has_images', p_code=CODE, p_ids=ids), 'bad_input')
    ck.eq('image_count after all', c.rpc('sl_ledger_info', p_code=CODE)['image_count'], 4)


# --------------------------------------------------------------------------- #
def concurrency_run(c, ck: Checker, label: str, fn='sl_push_events', writers=6, batches=25,
                    max_batch=12, reader_limit=7, expect_no_skips=True, seed=1):
    """Several writers push to one ledger while a reader follows with a cursor.

    The reader must never skip a seq that later turns up below its cursor.
    Returns the number of skipped seqs."""
    ck.section(f'concurrency: {label}')
    fresh_ledger(c)
    done = threading.Event()
    errors: list[str] = []
    writer_results: list[list[dict]] = [[] for _ in range(writers)]
    expected_ids: set[str] = set()
    plans = []
    rnd = random.Random(seed)
    for w in range(writers):
        plan = []
        for b in range(batches):
            n = rnd.randint(1, max_batch)
            plan.append([ev(f'w{w}-b{b}-{i}', device=f'dev-{w}') for i in range(n)])
        plans.append(plan)
        for batch in plan:
            expected_ids.update(e['id'] for e in batch)

    def writer(w):
        cl = c.fork()
        try:
            prev = None
            for b, batch in enumerate(plans[w]):
                r = cl.rpc(fn, p_code=CODE, p_events=batch)
                if [x['id'] for x in r] != [e['id'] for e in batch]:
                    errors.append(f'writer {w} batch {b}: ids out of order')
                s = [x['seq'] for x in r]
                if not all(a < b2 for a, b2 in zip(s, s[1:])):
                    errors.append(f'writer {w} batch {b}: seqs not increasing {s}')
                writer_results[w].extend(r)
                if b % 5 == 4 and prev is not None:  # idempotent re-push under contention
                    again = cl.rpc(fn, p_code=CODE, p_events=prev[0])
                    if again != prev[1]:
                        errors.append(f'writer {w}: re-push returned different seqs')
                prev = (batch, r)
        except Exception as e:  # noqa: BLE001
            errors.append(f'writer {w}: {e!r}')
        finally:
            cl.close()

    seen: list[int] = []
    pulls = [0]

    def reader():
        cl = c.fork()
        cursor = 0
        try:
            while True:
                finished_before = done.is_set()
                r = cl.rpc('sl_pull_events', p_code=CODE, p_after=cursor, p_limit=reader_limit)
                pulls[0] += 1
                page = [e['seq'] for e in r['events']]
                if page and (page[0] <= cursor or any(a >= b for a, b in zip(page, page[1:]))):
                    errors.append(f'reader: page not strictly above cursor {cursor}: {page}')
                seen.extend(page)
                if page:
                    cursor = page[-1]
                elif finished_before:
                    break
        except Exception as e:  # noqa: BLE001
            errors.append(f'reader: {e!r}')
        finally:
            cl.close()

    t0 = time.time()
    rt = threading.Thread(target=reader)
    wts = [threading.Thread(target=writer, args=(w,)) for w in range(writers)]
    rt.start()
    for t in wts:
        t.start()
    for t in wts:
        t.join()
    done.set()
    rt.join(timeout=120)
    elapsed = time.time() - t0

    all_events, last = pull_all(c)
    all_seqs = [e['seq'] for e in all_events]
    skipped = sorted(set(all_seqs) - set(seen))
    print(f'  {writers} writers x {batches} batches, {len(expected_ids)} events, reader made {pulls[0]} pulls, '
          f'{elapsed:.1f}s; reader skipped {len(skipped)} seq(s)', flush=True)
    if expect_no_skips:
        ck.eq('no thread errors', errors, [])
        ck.eq('every event stored exactly once', sorted(e['id'] for e in all_events), sorted(expected_ids))
        ck.eq('event_count matches', last['event_count'], len(expected_ids))
        ck.ok('reader saw no duplicates', len(seen) == len(set(seen)))
        ck.eq('reader never skipped a seq (seq > cursor is safe under concurrency)', skipped, [])
        ck.eq('reader saw every event', sorted(seen), sorted(all_seqs))
        writer_seqs = sorted(x['seq'] for rs in writer_results for x in rs)
        ck.ok('every seq returned to a writer is in the ledger', set(writer_seqs) <= set(all_seqs))
    return len(skipped)
