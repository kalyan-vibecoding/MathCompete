#!/usr/bin/env python3
"""MathCompete V1.6 backend tests (Phases 9-12 + regression)."""
import os, sys, json, time, base64, hmac, hashlib, uuid, random, traceback
from datetime import datetime
import jwt, requests
from pymongo import MongoClient
from dotenv import load_dotenv

load_dotenv('/app/.env')
DB = MongoClient(os.getenv('MONGO_URL'))[os.getenv('DB_NAME')]
SECRET = os.getenv('JWT_SECRET')
BASE = 'http://localhost:3000'
API = BASE + '/api'
ALLOWED = [e.split(':')[0].strip().lower() for e in os.getenv('ALLOWED_EMAILS').split(',')]

PASS, FAIL = [], []
def check(name, cond, extra=''):
    (PASS if cond else FAIL).append(name)
    print(('  PASS ' if cond else '  FAIL ') + name + (f'  [{extra}]' if (extra and not cond) else ''))
    return cond

def mint(uid, email, secret=SECRET, alg='HS256', exp=7 * 86400):
    return jwt.encode({'sub': uid, 'email': email, 'role': 'parent', 'iat': int(time.time()), 'exp': int(time.time()) + exp}, secret, algorithm=alg)

def call(method, path, tok=None, body=None, headers=None, raw=None):
    h = {}
    if tok: h['Cookie'] = 'mc_session=' + tok
    if headers: h.update(headers)
    kw = {}
    if raw is not None:
        kw['data'] = raw
    elif method in ('POST', 'PUT'):
        h['Content-Type'] = 'application/json'
        kw['data'] = json.dumps(body or {})
    return requests.request(method, API + path, headers=h, timeout=60, **kw)

created_kids = []
created_users = []

def ensure_user(email):
    u = DB.users.find_one({'email': email})
    if u: return u['id']
    uid = str(uuid.uuid4())
    DB.users.insert_one({'id': uid, 'googleId': 'g_' + uid, 'email': email, 'name': 'TEST_' + email.split('@')[0], 'createdAt': datetime.utcnow()})
    created_users.append(uid)
    return uid

UA = ensure_user(ALLOWED[0]); UB = ensure_user(ALLOWED[1])
TA = mint(UA, ALLOWED[0]); TB = mint(UB, ALLOWED[1])

def mkkid(name, grade, tok=None, step=0):
    r = call('POST', '/kids', tok or TA, {'firstName': 'TEST_' + name, 'grade': grade})
    assert r.status_code == 200, r.text
    kid = r.json()['kid']
    created_kids.append(kid['id'])
    if step: DB.kids.update_one({'id': kid['id']}, {'$set': {'difficultyStep': step}})
    return kid['id']

def stats(kid_id, date, tok=None):
    r = call('GET', f'/kids?date={date}', tok or TA)
    assert r.status_code == 200, r.text
    for k in r.json()['kids']:
        if k['id'] == kid_id: return k
    raise Exception('kid not in list')

FORBID = ['numericAnswer', 'answerIndex', 'answerNumerator', 'answerDenominator', 'correctAnswer']
def has_forbidden(obj):
    s = json.dumps(obj)
    return [k for k in FORBID if k in s]

# ---------- answer helpers ----------
def rt_right(item):
    t = item.get('answerType', 'integer')
    if t == 'choice': return {'answerIndex': item['answerIndex']}
    if t == 'fraction': return {'numerator': item['answerNumerator'], 'denominator': item['answerDenominator']}
    if t == 'decimal': return {'answer': str(item['numericAnswer'])}
    return {'answer': item['numericAnswer']}
def rt_wrong(item):
    t = item.get('answerType', 'integer')
    if t == 'choice': return {'answerIndex': (item['answerIndex'] + 1) % len(item['options'])}
    if t == 'fraction': return {'numerator': item['answerNumerator'] + 1, 'denominator': item['answerDenominator'] + 1}
    if t == 'decimal': return {'answer': str(round(item['numericAnswer'] + 0.37, 6))}
    return {'answer': item['numericAnswer'] + 1}

def start_rt(kid, date, tok=None):
    r = call('POST', f'/kids/{kid}/funmath', tok or TA, {'date': date})
    assert r.status_code == 200, r.text
    return r.json()

def play_rt(kid, date, wrong_first=False):
    d = start_rt(kid, date)
    run = d['run']; last = None
    for i, q in enumerate(run['questions']):
        item = DB.funMathBank.find_one({'id': q['id']})
        if wrong_first and i == 3:
            r = call('POST', f"/funmath/{run['id']}/answer", TA, {'questionId': q['id'], **rt_wrong(item)})
            assert r.status_code == 200 and r.json()['correct'] is False, r.text
        r = call('POST', f"/funmath/{run['id']}/answer", TA, {'questionId': q['id'], **rt_right(item)})
        assert r.status_code == 200, r.text
        last = r.json()
    return d, last

def start_os(kid, date, tok=None):
    r = call('POST', f'/kids/{kid}/ordershapes', tok or TA, {'date': date})
    assert r.status_code == 200, r.text
    return r.json()

def play_os(kid, date, wrong_first=False):
    d = start_os(kid, date)
    run = d['run']; last = None
    for i, q in enumerate(d['questions']):
        item = DB.orderShapesBank.find_one({'id': q['id']})
        if wrong_first and i == 2:
            r = call('POST', f"/ordershapes/{run['id']}/answer", TA, {'questionId': q['id'], 'answer': 'zz_wrong_answer'})
            assert r.status_code == 200 and r.json()['correct'] is False, r.text
        r = call('POST', f"/ordershapes/{run['id']}/answer", TA, {'questionId': q['id'], 'answer': str(item['correctAnswer'])})
        assert r.status_code == 200, r.text
        last = r.json()
    return d, last


def section_A():
    print('\n=== A) PHASE 11 SECURITY ===')
    for path in ['/', '/api/kids']:
        r = requests.get(BASE + path, timeout=30)
        h = r.headers
        check(f'A hdr XFO DENY {path}', h.get('X-Frame-Options') == 'DENY')
        check(f'A hdr CSP frame-ancestors {path}', "frame-ancestors 'none'" in h.get('Content-Security-Policy', ''))
        check(f'A hdr HSTS {path}', 'max-age=31536000' in h.get('Strict-Transport-Security', ''))
        check(f'A hdr nosniff {path}', h.get('X-Content-Type-Options') == 'nosniff')
        check(f'A hdr referrer {path}', h.get('Referrer-Policy') == 'strict-origin-when-cross-origin')
        check(f'A no ACAO {path}', 'Access-Control-Allow-Origin' not in h)
    r = requests.get(API + '/kids', headers={'Origin': 'https://evil.example', 'Cookie': 'mc_session=' + TA}, timeout=30)
    check('A no ACAO with Origin header (authed)', 'Access-Control-Allow-Origin' not in r.headers and r.status_code == 200)
    # 415
    r = requests.post(API + '/kids', data={'firstName': 'TEST_form', 'grade': '2'}, timeout=30)
    check('A POST /kids form body no cookie -> 415', r.status_code == 415, r.status_code)
    r = requests.post(API + '/kids', data={'firstName': 'TEST_form', 'grade': '2'}, headers={'Cookie': 'mc_session=' + TA}, timeout=30)
    check('A POST /kids form body w/ cookie -> 415', r.status_code == 415, r.status_code)
    r = requests.post(API + '/kids', data='firstName=TEST_x&grade=2', headers={'Cookie': 'mc_session=' + TA, 'Content-Type': 'text/plain'}, timeout=30)
    check('A POST text/plain -> 415', r.status_code == 415, r.status_code)
    r = requests.put(API + '/kids/xyz', data={'grade': '2'}, headers={'Cookie': 'mc_session=' + TA}, timeout=30)
    check('A PUT form -> 415', r.status_code == 415, r.status_code)
    # no kid should have been created by those
    check('A no kid created by 415 requests', DB.kids.count_documents({'userId': UA, 'firstName': {'$in': ['TEST_form', 'TEST_x']}}) == 0)
    # JWT
    def b64(d): return base64.urlsafe_b64encode(json.dumps(d).encode()).rstrip(b'=').decode()
    pl = {'sub': UA, 'email': ALLOWED[0], 'role': 'parent', 'iat': int(time.time()), 'exp': int(time.time()) + 3600}
    none_tok = b64({'alg': 'none', 'typ': 'JWT'}) + '.' + b64(pl) + '.'
    check('A alg none -> 401', call('GET', '/kids', none_tok).status_code == 401)
    none_tok2 = b64({'alg': 'none', 'typ': 'JWT'}) + '.' + b64(pl) + '.abc'
    check('A alg none (fake sig) -> 401', call('GET', '/kids', none_tok2).status_code == 401)
    check('A wrong secret -> 401', call('GET', '/kids', mint(UA, ALLOWED[0], secret='wrong-secret-xxxxxxxxxxxxxxxxxxxxxxxx')).status_code == 401)
    check('A HS512 token (alg not pinned HS256) -> 401', call('GET', '/kids', jwt.encode(pl, SECRET, algorithm='HS512')).status_code == 401)
    check('A expired token -> 401', call('GET', '/kids', mint(UA, ALLOWED[0], exp=-100)).status_code == 401)
    check('A valid HS256 -> 200', call('GET', '/kids', TA).status_code == 200)
    check('A valid HS256 /me', call('GET', '/me', TA).json()['user']['email'].lower() == ALLOWED[0])
    # not allowlisted user
    nid = str(uuid.uuid4())
    DB.users.insert_one({'id': nid, 'googleId': 'g_' + nid, 'email': 'notallowed@example.com', 'name': 'TEST_notallowed', 'createdAt': datetime.utcnow()})
    try:
        r = call('GET', '/kids', mint(nid, 'notallowed@example.com'))
        check('A valid HS256 for non-allowlisted user -> 401', r.status_code == 401, r.status_code)
        r = call('GET', '/me', mint(nid, 'notallowed@example.com'))
        check('A non-allowlisted /me -> 401', r.status_code == 401)
    finally:
        DB.users.delete_one({'id': nid})
    # code inspection for cookie
    src = open('/app/app/api/[[...path]]/route.js').read()
    check('A code: login cookie sameSite lax, 7d maxAge', "sameSite: 'lax'" in src and 'maxAge: 60 * 60 * 24 * 7' in src)
    check("A code: session exp 7d + alg pinned", ".setExpirationTime('7d')" in src and "algorithms: ['HS256']" in src)
    check('A code: no sameSite none', "sameSite: 'none'" not in src.lower())


def section_B():
    print('\n=== B) PHASE 9 FUN MATH STARS ===')
    k = mkkid('FunStars', 3)
    D1, D2, D3 = '2031-03-01', '2031-03-02', '2031-03-03'
    s0 = stats(k, D1)
    check('B kid starts 0 stars', s0['totalStars'] == 0 and s0['funMathDays'] == 0 and s0['lastFunMathDay'] is None)
    check('B kidStats has funMathCompleted/readThinkStarsToday/orderShapesStarsToday', all(x in s0 for x in ['funMathCompleted', 'readThinkStarsToday', 'orderShapesStarsToday']))
    # start R&T
    d = start_rt(k, D1)
    qs = d['run']['questions']
    check('B R&T 20 questions', len(qs) == 20 and d['run']['total'] == 20)
    check('B R&T no answer fields leaked', not has_forbidden(d), has_forbidden(d))
    check('B R&T each q has id, questionText, answerType', all('id' in q and 'questionText' in q and q.get('answerType') in ('integer', 'decimal', 'fraction', 'choice') for q in qs))
    check('B R&T decimalPlaces for decimal / options for choice', all(('decimalPlaces' in q) == (q['answerType'] == 'decimal') and (('options' in q) == (q['answerType'] == 'choice')) for q in qs))
    DB.funMathRuns.update_one({'id': d['run']['id']}, {'$set': {'status': 'exited'}})
    ua0 = len(stats(k, D1)['unlockedAvatars'])
    # perfect run 1
    d, last = play_rt(k, D1)
    check('B perfect run 1 runComplete', last.get('runComplete') is True)
    check('B perfect run 1: perfect true, starsEarned 2', last.get('perfect') is True and last.get('starsEarned') == 2 and last.get('starsAlreadyEarnedToday') is False, last)
    check('B perfect run 1 totalStars 2 in response', last.get('totalStars') == 2 and last.get('starsToday') == 2, last)
    s1 = stats(k, D1)
    check('B GET kids totalStars 2, todayStars 2', s1['totalStars'] == 2 and s1['todayStars'] == 2 and s1['readThinkStarsToday'] is True and s1['orderShapesStarsToday'] is False, s1)
    check('B avatar unlock one per run', last.get('avatarUnlocked') is not None and len(s1['unlockedAvatars']) == ua0 + 1, (ua0, len(s1['unlockedAvatars'])))
    rdoc = DB.funMathRuns.find_one({'id': d['run']['id']})
    check('B run doc starsEligible true, firstTry true', rdoc.get('starsEligible') is True and rdoc.get('firstTry') is True)
    # second perfect same date
    d, last = play_rt(k, D1)
    check('B perfect run 2 same date: 0 stars, alreadyEarned', last.get('perfect') is True and last.get('starsEarned') == 0 and last.get('starsAlreadyEarnedToday') is True, last)
    s2 = stats(k, D1)
    check('B total unchanged after 2nd perfect same day', s2['totalStars'] == 2 and len(s2['unlockedAvatars']) == ua0 + 2, s2['totalStars'])
    # start response starsAlreadyEarnedToday
    d = start_rt(k, D1)
    check('B start run starsAlreadyEarnedToday true', d.get('starsAlreadyEarnedToday') is True)
    DB.funMathRuns.update_one({'id': d['run']['id']}, {'$set': {'status': 'exited'}})
    # wrong then corrected on D2
    d, last = play_rt(k, D2, wrong_first=True)
    check('B wrong-then-right completes, perfect false, 0 stars', last.get('runComplete') is True and last.get('perfect') is False and last.get('starsEarned') == 0, last)
    s3 = stats(k, D2)
    check('B wrong-then-right total unchanged', s3['totalStars'] == 2 and s3['todayStars'] == 0, s3['totalStars'])
    rdoc = DB.funMathRuns.find_one({'id': d['run']['id']})
    check('B run doc firstTry false', rdoc.get('firstTry') is False)
    ua_before = len(s3['unlockedAvatars'])
    # perfect after imperfect same day -> 2 stars
    d, last = play_rt(k, D2)
    check('B perfect after imperfect same day earns 2', last.get('starsEarned') == 2, last)
    # D1 legacy
    leg = {'id': str(uuid.uuid4()), 'kidId': k, 'date': D3, 'status': 'completed', 'firstTry': True,
           'questions': [{'id': 'x', 'answered': True, 'correct': True, 'attempts': 1, 'firstTryCorrect': True}], 'createdAt': datetime.utcnow()}
    DB.funMathRuns.insert_one(leg)
    s4 = stats(k, D3)
    check('B D1 legacy completed perfect run w/o starsEligible adds no stars', s4['totalStars'] == 4 and s4['todayStars'] == 0 and s4['readThinkStarsToday'] is False, (s4['totalStars'], s4['todayStars']))
    # ---- Order and Shapes
    d = start_os(k, D1)
    qs = d['questions']
    check('B O&S run total 10, 10 questions', d['run']['total'] == 10 and len(qs) == 10)
    check('B O&S no correctAnswer leaked', not has_forbidden(d), has_forbidden(d))
    check('B O&S orderShapesRuns doc created', DB.orderShapesRuns.count_documents({'id': d['run']['id'], 'status': 'in_progress'}) == 1)
    # test ordering mixed: exit this run
    r = call('POST', f"/ordershapes/{d['run']['id']}/exit", TA, {})
    check('B O&S exit ok + status exited', r.status_code == 200 and DB.orderShapesRuns.find_one({'id': d['run']['id']})['status'] == 'exited')
    r = call('POST', f"/ordershapes/{d['run']['id']}/answer", TA, {'questionId': qs[0]['id'], 'answer': 'x'})
    check('B O&S answer after exit -> 400', r.status_code == 400)
    # ownership
    d = start_os(k, D1)
    q0 = d['questions'][0]
    r = call('POST', f"/ordershapes/{d['run']['id']}/answer", TB, {'questionId': q0['id'], 'answer': 'x'})
    check('B Parent B cannot answer A O&S run (401)', r.status_code == 401, r.status_code)
    r = call('POST', f"/ordershapes/{d['run']['id']}/exit", TB, {})
    check('B Parent B cannot exit A O&S run (401)', r.status_code == 401, r.status_code)
    r = call('POST', f'/kids/{k}/ordershapes', TB, {'date': D1})
    check('B Parent B cannot start O&S for A kid (404)', r.status_code == 404, r.status_code)
    r = call('POST', f'/kids/{k}/funmath', TB, {'date': D1})
    check('B Parent B cannot start R&T for A kid (404)', r.status_code == 404, r.status_code)
    # wrong answer: string compare w/ trim + whitespace accepted
    item0 = DB.orderShapesBank.find_one({'id': q0['id']})
    r = call('POST', f"/ordershapes/{d['run']['id']}/answer", TA, {'questionId': q0['id'], 'answer': '  ' + str(item0['correctAnswer']) + '  '})
    check('B O&S trimmed correct answer accepted', r.status_code == 200 and r.json()['correct'] is True, r.text)
    r = call('POST', f"/ordershapes/{d['run']['id']}/answer", TA, {'questionId': q0['id'], 'answer': ''})
    check('B O&S empty answer -> 400', r.status_code == 400)
    # finish this run perfectly (q0 already done first-try)
    last = None
    for q in d['questions'][1:]:
        it = DB.orderShapesBank.find_one({'id': q['id']})
        last = call('POST', f"/ordershapes/{d['run']['id']}/answer", TA, {'questionId': q['id'], 'answer': str(it['correctAnswer'])}).json()
    check('B O&S perfect run -> starsEarned 2', last.get('runComplete') is True and last.get('perfect') is True and last.get('starsEarned') == 2 and last.get('starsAlreadyEarnedToday') is False, last)
    s5 = stats(k, D1)
    check('B R&T + O&S same day = 4 stars that day', s5['todayStars'] == 4 and s5['funStarsToday'] == 4 and s5['orderShapesStarsToday'] is True and s5['readThinkStarsToday'] is True, (s5['todayStars'], s5['funStarsToday']))
    check('B total = 2(D1 RT)+2(D1 OS)+2(D2 RT)=6', s5['totalStars'] == 6, s5['totalStars'])
    # second perfect same day
    d, last = play_os(k, D1)
    check('B O&S 2nd perfect same day -> 0 stars, alreadyEarned', last.get('perfect') is True and last.get('starsEarned') == 0 and last.get('starsAlreadyEarnedToday') is True, last)
    check('B total unchanged', stats(k, D1)['totalStars'] == 6)
    # wrong then right on D2
    d, last = play_os(k, D2, wrong_first=True)
    check('B O&S wrong-then-right completes with 0 stars', last.get('runComplete') is True and last.get('perfect') is False and last.get('starsEarned') == 0, last)
    check('B total unchanged after imperfect O&S', stats(k, D2)['totalStars'] == 6)
    # funMathDays: D1 (RT+OS) yes, D2 (RT + OS) yes, D3 only legacy RT no OS
    s6 = stats(k, D3)
    check('B funMathDays=2 lastFunMathDay=D2', s6['funMathDays'] == 2 and s6['lastFunMathDay'] == D2, (s6['funMathDays'], s6['lastFunMathDay']))
    check('B funMathCompleted counts completed RT runs (5)', s6['funMathCompleted'] == 5, s6['funMathCompleted'])
    # seed docs on other dates
    k2 = mkkid('FunDays', 2)
    def rt(date, status, ft=False, elig=False, att=1):
        DB.funMathRuns.insert_one({'id': str(uuid.uuid4()), 'kidId': k2, 'date': date, 'status': status, 'firstTry': ft, **({'starsEligible': True} if elig else {}),
            'questions': [{'id': 'q', 'answered': True, 'correct': True, 'attempts': att, 'firstTryCorrect': ft}], 'createdAt': datetime.utcnow()})
    def osr(date, status, ft=False):
        DB.orderShapesRuns.insert_one({'id': str(uuid.uuid4()), 'kidId': k2, 'date': date, 'status': status, 'firstTry': ft,
            'questions': [{'id': 'q', 'attempts': 1, 'firstTryCorrect': ft, 'correct': True}], 'createdAt': datetime.utcnow()})
    rt('2030-01-01', 'completed', False, True); osr('2030-01-01', 'completed', False)       # day (imperfect both)
    rt('2030-01-02', 'completed', False, True)                                              # RT only
    osr('2030-01-03', 'completed', True)                                                    # OS only (2 stars)
    rt('2030-01-04', 'completed', False, True); osr('2030-01-04', 'exited')                 # OS exited
    rt('2030-01-05', 'completed', True, False); osr('2030-01-05', 'completed', True)        # day: legacy RT 0 stars, OS 2
    rt('2030-01-06', 'in_progress'); osr('2030-01-06', 'completed', False)                  # RT in progress
    rt('2030-01-07', 'completed', True, True); osr('2030-01-07', 'completed', False)        # day: RT 2
    s = stats(k2, '2030-01-07')
    check('B seeded funMathDays=3 (01-01,01-05,01-07)', s['funMathDays'] == 3, s['funMathDays'])
    check('B seeded lastFunMathDay=2030-01-07', s['lastFunMathDay'] == '2030-01-07', s['lastFunMathDay'])
    check('B seeded totalStars = OS(01-03)2 + OS(01-05)2 + RT(01-07)2 = 6', s['totalStars'] == 6, s['totalStars'])
    check('B seeded readThinkStarsToday true / orderShapesStarsToday false on 01-07', s['readThinkStarsToday'] is True and s['orderShapesStarsToday'] is False)
    s = stats(k2, '2030-01-05')
    check('B seeded 01-05 readThink false (legacy), orderShapes true', s['readThinkStarsToday'] is False and s['orderShapesStarsToday'] is True and s['todayStars'] == 2, (s['readThinkStarsToday'], s['orderShapesStarsToday'], s['todayStars']))
    check('B seeded funMathCompleted=5', s['funMathCompleted'] == 5, s['funMathCompleted'])
    dash = call('GET', f'/kids/{k2}/dashboard?date=2030-01-07', TA).json()['dashboard']
    check('B dashboard.funStars matches', dash['funStars'] == {'total': 6, 'funMathDays': 3, 'lastFunMathDay': '2030-01-07'}, dash['funStars'])
    # kid with only normal sets/speed unchanged
    k3 = mkkid('OnlyNormal', 2)
    DB.dailySets.insert_one({'id': str(uuid.uuid4()), 'kidId': k3, 'date': '2030-02-01', 'status': 'completed', 'problems': [], 'createdAt': datetime.utcnow()})
    DB.speedSessions.insert_one({'id': str(uuid.uuid4()), 'kidId': k3, 'date': '2030-02-01', 'status': 'finished', 'startedAt': datetime.utcnow(),
        'problems': [{'id': str(i), 'operation': 'add', 'answered': True, 'correct': True} for i in range(15)], 'createdAt': datetime.utcnow()})
    s = stats(k3, '2030-02-01')
    check('B kid w/ normal+speed only: totalStars = 2+4 = 6, funMathDays 0', s['totalStars'] == 6 and s['funMathDays'] == 0 and s['lastFunMathDay'] is None, s['totalStars'])


def section_C():
    print('\n=== C) PHASE 12 BANKS + ANSWER TYPES ===')
    check('C funMathBank 10222', DB.funMathBank.count_documents({}) == 10222, DB.funMathBank.count_documents({}))
    check('C funMathBank fm2- ids 7722', DB.funMathBank.count_documents({'id': {'$regex': '^fm2-'}}) == 7722)
    check('C orderShapesBank 2311', DB.orderShapesBank.count_documents({}) == 2311, DB.orderShapesBank.count_documents({}))
    check('C orderShapesBank os2- text_choice 1311', DB.orderShapesBank.count_documents({'id': {'$regex': '^os2-'}, 'questionType': 'text_choice'}) == 1311, DB.orderShapesBank.count_documents({'id': {'$regex': '^os2-'}}))
    ref = {r['key']: r.get('value') for r in DB.reference.find({'key': {'$regex': 'Seed'}})}
    check('C reference flags v2', ref.get('funmathSeedVersionV2') == 'bank-fm-v2' and ref.get('orderShapesSeedVersionV2') == 'bank-os-v2', ref)
    check('C old flags unchanged', ref.get('funmathSeedVersion') == 'bank-2500-v1' and ref.get('orderShapesSeedVersion') == 'bank-1000-v2', ref)
    # checker
    k = mkkid('Checker', 4)
    D = '2031-04-01'
    fr = list(DB.funMathBank.find({'answerType': 'fraction', 'grade': 4}).limit(2))
    if len(fr) < 2: fr = list(DB.funMathBank.find({'answerType': 'fraction'}).limit(2))
    dec = list(DB.funMathBank.find({'answerType': 'decimal'}).limit(3))
    ch = list(DB.funMathBank.find({'answerType': 'choice'}).limit(3))
    it = list(DB.funMathBank.find({'answerType': 'integer'}).limit(1))
    items = fr[:1] + dec[:2] + ch[:2] + it  # fraction, decimal x2, choice x2, integer
    d = start_rt(k, D)
    rid = d['run']['id']
    DB.funMathRuns.update_one({'id': rid}, {'$set': {'questions': [{'id': x['id'], 'answered': False, 'correct': False, 'given': None} for x in items]}})
    def ans(item, body): return call('POST', f'/funmath/{rid}/answer', TA, {'questionId': item['id'], **body})
    f = items[0]; n, dn = f['answerNumerator'], f['answerDenominator']
    r = ans(f, {'numerator': n * 2, 'denominator': dn * 2})
    check('C fraction non-simplest rejected', r.status_code == 200 and r.json()['correct'] is False, r.text)
    r = ans(f, {'numerator': n + 1, 'denominator': dn})
    check('C fraction wrong rejected', r.status_code == 200 and r.json()['correct'] is False, r.text)
    r = ans(f, {'numerator': n, 'denominator': dn})
    check('C fraction simplest accepted', r.status_code == 200 and r.json()['correct'] is True and r.json()['runComplete'] is False, r.text)
    r = ans(f, {'numerator': 'abc', 'denominator': 2})
    check('C fraction invalid -> 400', r.status_code == 400, r.status_code)
    for x in items[1:3]:
        v = x['numericAnswer']; dp = x.get('decimalPlaces', 2)
        r = ans(x, {'answer': str(round(v + 0.01, 6))})
        check(f'C decimal different value rejected ({v})', r.status_code == 200 and r.json()['correct'] is False, r.text)
        r = ans(x, {'answer': f'{v:.{dp}f}'})
        padded_ok = r.status_code == 200 and r.json()['correct'] is True
        check(f'C decimal padded "{v:.{dp}f}" accepted', padded_ok, r.text)
        if not padded_ok:
            ans(x, {'answer': str(v)})
        else:
            # re-answer plain form to verify equality too (already correct, may flip) - use fresh sanity
            pass
    # plain form acceptance on a separate run
    d2 = start_rt(k, D); rid2 = d2['run']['id']
    DB.funMathRuns.update_one({'id': rid2}, {'$set': {'questions': [{'id': x['id'], 'answered': False, 'correct': False, 'given': None} for x in dec]}})
    for x in dec:
        r = call('POST', f'/funmath/{rid2}/answer', TA, {'questionId': x['id'], 'answer': str(x['numericAnswer'])})
        check(f'C decimal plain "{x["numericAnswer"]}" accepted', r.status_code == 200 and r.json()['correct'] is True, r.text)
    call('POST', f'/funmath/{rid2}/exit', TA, {})
    # numeric (non-string) decimal
    d3 = start_rt(k, D); rid3 = d3['run']['id']
    DB.funMathRuns.update_one({'id': rid3}, {'$set': {'questions': [{'id': dec[0]['id'], 'answered': False, 'correct': False, 'given': None}, {'id': it[0]['id'], 'answered': False, 'correct': False, 'given': None}]}})
    r = call('POST', f'/funmath/{rid3}/answer', TA, {'questionId': dec[0]['id'], 'answer': dec[0]['numericAnswer']})
    check('C decimal numeric JSON accepted', r.json().get('correct') is True, r.text)
    r = call('POST', f'/funmath/{rid3}/answer', TA, {'questionId': it[0]['id'], 'answer': it[0]['numericAnswer'] + 1})
    check('C integer wrong rejected', r.json().get('correct') is False, r.text)
    r = call('POST', f'/funmath/{rid3}/answer', TA, {'questionId': it[0]['id'], 'answer': 'abc'})
    check('C integer non-numeric -> 400', r.status_code == 400, r.status_code)
    call('POST', f'/funmath/{rid3}/exit', TA, {})
    # choice
    for x in items[3:5]:
        no = len(x['options'])
        r = ans(x, {'answerIndex': no})
        check('C choice out-of-range (len) -> 400', r.status_code == 400, r.status_code)
        r = ans(x, {'answerIndex': -1})
        check('C choice out-of-range (-1) -> 400', r.status_code == 400, r.status_code)
        r = ans(x, {})
        check('C choice missing index -> 400', r.status_code == 400, r.status_code)
        r = ans(x, {'answerIndex': (x['answerIndex'] + 1) % no})
        check('C choice wrong rejected', r.status_code == 200 and r.json()['correct'] is False, r.text)
        r = ans(x, {'answerIndex': x['answerIndex']})
        check('C choice correct accepted', r.status_code == 200 and r.json()['correct'] is True, r.text)
    # final integer completes the run
    r = ans(items[5], {'answer': items[5]['numericAnswer']})
    j = r.json()
    check('C integer correct completes the run', j.get('runComplete') is True, j)
    check('C run not perfect (had wrong attempts) -> 0 stars', j.get('perfect') is False and j.get('starsEarned') == 0, j)
    # grade filter
    k2 = mkkid('Grade2', 2)
    bad = 0; badgrade = 0
    for i in range(5):
        d = start_rt(k2, f'2031-05-{i + 1:02d}')
        for q in d['run']['questions']:
            if q['answerType'] == 'decimal': bad += 1
            b = DB.funMathBank.find_one({'id': q['id']})
            if b['grade'] != 2: badgrade += 1
    check('C grade 2 kid: no decimal answerType in 5 runs', bad == 0, bad)
    check('C grade 2 kid: all questions grade 2', badgrade == 0, badgrade)
    # which answer types appear for grade 4/5 (informational)
    # step selection
    kA = mkkid('Step0', 4, step=0); kB = mkkid('Step4', 4, step=4)
    def avg(kid):
        tiers = []
        for i in range(5):
            d = start_rt(kid, f'2031-06-{i + 1:02d}')
            for q in d['run']['questions']:
                tiers.append(DB.funMathBank.find_one({'id': q['id']}).get('difficultyTier', 3))
        return sum(tiers) / len(tiers)
    a0, a4 = avg(kA), avg(kB)
    print(f'  avg tier step0={a0:.2f} step4={a4:.2f}')
    check('C step 4 avg tier clearly higher than step 0 (diff >= 1.0)', a4 - a0 >= 1.0, (a0, a4))
    # sorted easy -> hard
    d = start_rt(kB, '2031-06-20')
    ts = [DB.funMathBank.find_one({'id': q['id']}).get('difficultyTier', 3) for q in d['run']['questions']]
    check('C run sorted by tier asc', ts == sorted(ts), ts)
    check('C run no duplicate question ids', len({q['id'] for q in d['run']['questions']}) == 20)
    # O&S new bank items appear for grade; text_choice question has options & server check
    osk = mkkid('OSBank', 3)
    seen_os2 = False
    for i in range(8):
        d = start_os(osk, '2031-07-01')
        for q in d['questions']:
            if q['id'].startswith('os2-'):
                seen_os2 = True
                check('C os2 question has options', isinstance(q.get('options'), list) and len(q['options']) >= 2)
                break
        if seen_os2: break
    check('C os2- items appear in O&S runs', seen_os2)


def section_D():
    print('\n=== D) PHASE 10 DASHBOARD ===')
    k = mkkid('Dash', 3)
    D = '2030-06-30'
    now = datetime.utcnow()
    def P(op, attempts, ft, **kw): return {'id': str(uuid.uuid4()), 'operation': op, 'display': f'{op}{uuid.uuid4().hex[:6]}', 'correctAnswer': 1, 'attempts': attempts, 'firstTryCorrect': ft, 'solved': attempts > 0, **kw}
    def S(date, status, probs): DB.dailySets.insert_one({'id': str(uuid.uuid4()), 'kidId': k, 'date': date, 'status': status, 'problems': probs, 'createdAt': now})
    S('2030-06-30', 'completed', [P('add', 1, True), P('add', 2, False), P('mul', 1, True), P('mul', 0, False)])  # a3 c2
    S('2030-06-24', 'exited', [P('sub', 1, True), P('sub', 3, False)])      # a2 c1 (edge of d7)
    S('2030-06-23', 'reset', [P('div', 1, True)])                            # d30 only
    S('2030-05-31', 'completed', [P('add', 2, False), P('add', 2, False)])  # all only
    S('2030-07-01', 'completed', [P('add', 1, True)])                        # future, excluded
    def SP(date, status, ans):
        probs = [{'id': str(i), 'operation': 'add' if i < 2 else 'mul', 'display': f's{i}', 'correctAnswer': 1, 'answered': a is not None, 'correct': bool(a)} for i, a in enumerate(ans)]
        DB.speedSessions.insert_one({'id': str(uuid.uuid4()), 'kidId': k, 'date': date, 'status': status, 'startedAt': now, 'problems': probs, 'createdAt': now})
    SP('2030-06-30', 'finished', [True, True, True, False])      # a4 c3 ; add 2/2, mul 1/2
    SP('2030-06-26', 'exited', [True, False, None, None])         # a2 c1
    SP('2030-06-10', 'expired', [None, None, None, None])         # d30 start, a0
    def R(date, status, qs, **kw): DB.funMathRuns.insert_one({'id': str(uuid.uuid4()), 'kidId': k, 'date': date, 'status': status, 'firstTry': False, 'questions': qs, 'createdAt': now, **kw})
    def Q(att, ft, ans=True): return {'id': 'q' + uuid.uuid4().hex[:4], 'answered': ans, 'correct': ans, 'attempts': att, 'firstTryCorrect': ft}
    R('2030-06-29', 'completed', [Q(1, True), Q(2, False), Q(1, True)])           # a3 c2
    R('2030-06-28', 'exited', [Q(1, True), Q(0, False, False), Q(0, False, False)])  # a1 c1
    R('2030-06-05', 'completed', [{'id': 'l1', 'answered': True, 'correct': True}, {'id': 'l2', 'answered': True, 'correct': True}])  # legacy untracked
    def O(date, status, qs, ft=False): DB.orderShapesRuns.insert_one({'id': str(uuid.uuid4()), 'kidId': k, 'date': date, 'status': status, 'firstTry': ft, 'questions': qs, 'createdAt': now})
    def OQ(att, ft): return {'id': 'o' + uuid.uuid4().hex[:4], 'attempts': att, 'firstTryCorrect': ft, 'correct': att > 0}
    O('2030-06-30', 'completed', [OQ(1, True), OQ(2, False), OQ(1, True), OQ(1, True)])  # a4 c3
    O('2030-06-29', 'exited', [OQ(1, True), OQ(0, False)])                                # a1 c1
    O('2030-06-05', 'completed', [OQ(1, True)], ft=True)                                  # a1 c1 (d30)
    O('2030-04-01', 'expired', [OQ(1, False)])                                            # a1 c0 (all)
    r = call('GET', f'/kids/{k}/dashboard?date={D}', TA)
    check('D dashboard 200', r.status_code == 200, r.text[:200])
    db = r.json()['dashboard']
    g = db['graded']
    check('D graded has d7,d30,all', all(w in g for w in ['d7', 'd30', 'all']))
    for w in ['d7', 'd30', 'all']:
        check(f'D {w} has 4 blocks w/ fields', all(b in g[w] and all(f in g[w][b] for f in ['started', 'completed', 'completionRate', 'attempted', 'accuracy']) for b in ['allrounder', 'speed', 'readThink', 'orderShapes']))
        check(f'D {w} byOperation in allrounder & speed', isinstance(g[w]['allrounder'].get('byOperation'), list) and isinstance(g[w]['speed'].get('byOperation'), list))
    def blk(w, b): x = g[w][b]; return (x['started'], x['completed'], x['completionRate'], x['attempted'], x['accuracy'])
    # allrounder
    check('D d7 allrounder (2,1,50,5,60)', blk('d7', 'allrounder') == (2, 1, 50, 5, 60), blk('d7', 'allrounder'))
    check('D d30 allrounder (3,1,33,6,67)', blk('d30', 'allrounder') == (3, 1, 33, 6, 67), blk('d30', 'allrounder'))
    check('D all allrounder (4,2,50,8,50)', blk('all', 'allrounder') == (4, 2, 50, 8, 50), blk('all', 'allrounder'))
    ops7 = {o['operation']: (o['attempted'], o['accuracy']) for o in g['d7']['allrounder']['byOperation']}
    check('D d7 allrounder byOperation add(2,50) mul(1,100) sub(2,50)', ops7 == {'add': (2, 50), 'mul': (1, 100), 'sub': (2, 50)}, ops7)
    # speed
    check('D d7 speed (2,1,50,6,67)', blk('d7', 'speed') == (2, 1, 50, 6, 67), blk('d7', 'speed'))
    check('D d30 speed (3,1,33,6,67)', blk('d30', 'speed') == (3, 1, 33, 6, 67), blk('d30', 'speed'))
    check('D all speed (3,1,33,6,67)', blk('all', 'speed') == (3, 1, 33, 6, 67), blk('all', 'speed'))
    sops = {o['operation']: (o['attempted'], o['accuracy']) for o in g['d7']['speed']['byOperation']}
    check('D d7 speed byOperation add (3 attempted: s1 2/2 + s2 1/2 => 3/4=75) mul (1,0)', sops.get('add') == (4, 75) and sops.get('mul') == (2, 50), sops)
    # readThink
    check('D d7 readThink (2,1,50,4,75)', blk('d7', 'readThink') == (2, 1, 50, 4, 75), blk('d7', 'readThink'))
    check('D d30 readThink (3,2,67,4,75)', blk('d30', 'readThink') == (3, 2, 67, 4, 75), blk('d30', 'readThink'))
    check('D all readThink (3,2,67,4,75)', blk('all', 'readThink') == (3, 2, 67, 4, 75), blk('all', 'readThink'))
    # orderShapes
    check('D d7 orderShapes (2,1,50,5,80)', blk('d7', 'orderShapes') == (2, 1, 50, 5, 80), blk('d7', 'orderShapes'))
    check('D d30 orderShapes (3,2,67,6,83)', blk('d30', 'orderShapes') == (3, 2, 67, 6, 83), blk('d30', 'orderShapes'))
    check('D all orderShapes (4,2,50,7,71)', blk('all', 'orderShapes') == (4, 2, 50, 7, 71), blk('all', 'orderShapes'))
    check('D funStars {total 2 (OS 06-05 perfect), funMathDays 1, last 2030-06-05}', db['funStars'] == {'total': 2, 'funMathDays': 1, 'lastFunMathDay': '2030-06-05'}, db['funStars'])
    # legacy-only RT window -> notTracked
    k_leg = mkkid('DashLegacy', 3)
    DB.funMathRuns.insert_one({'id': str(uuid.uuid4()), 'kidId': k_leg, 'date': '2030-06-29', 'status': 'completed', 'questions': [{'id': 'a', 'answered': True, 'correct': True}], 'createdAt': now})
    dl = call('GET', f'/kids/{k_leg}/dashboard?date={D}', TA).json()['dashboard']['graded']['d7']['readThink']
    check('D legacy-only RT: attempted 0, accuracy null, notTracked true', dl['attempted'] == 0 and dl['accuracy'] is None and dl.get('notTracked') is True and dl['completed'] == 1, dl)
    # old fields
    check('D old fields present (kid, activity, practice, speed, funMath)', all(x in db for x in ['kid', 'activity', 'practice', 'speed', 'funMath']) and 'last14' in db['activity'] and len(db['activity']['last14']) == 14)
    # empty kid
    k_e = mkkid('DashEmpty', 2)
    r = call('GET', f'/kids/{k_e}/dashboard?date={D}', TA)
    check('D empty kid 200', r.status_code == 200, r.text[:200])
    ge = r.json()['dashboard']['graded']
    ok = True
    for w in ['d7', 'd30', 'all']:
        for b in ['allrounder', 'speed', 'readThink', 'orderShapes']:
            x = ge[w][b]
            ok &= x['started'] == 0 and x['completed'] == 0 and x['completionRate'] is None and x['attempted'] == 0 and x['accuracy'] is None
    check('D empty kid zeros/nulls', ok, ge['d7'])
    fs = r.json()['dashboard']['funStars']
    check('D empty kid funStars zero', fs == {'total': 0, 'funMathDays': 0, 'lastFunMathDay': None}, fs)
    # also no date param
    r = call('GET', f'/kids/{k_e}/dashboard', TA)
    check('D dashboard without date works', r.status_code == 200)
    # security
    check('D Parent B -> 404', call('GET', f'/kids/{k}/dashboard?date={D}', TB).status_code == 404)
    check('D no cookie -> 401', call('GET', f'/kids/{k}/dashboard?date={D}').status_code == 401)
    check('D /api/activity -> 404 (authed)', call('GET', '/activity', TA).status_code == 404)
    check('D /api/kids/:id/activity -> 404', call('GET', f'/kids/{k}/activity', TA).status_code == 404)
    # read-only
    before = DB.dailySets.count_documents({'kidId': k})
    call('GET', f'/kids/{k}/dashboard?date={D}', TA)
    check('D dashboard read-only', DB.dailySets.count_documents({'kidId': k}) == before)


def section_E():
    print('\n=== E) REGRESSION ===')
    k = mkkid('Regress', 3)
    D = '2031-09-01'
    r = call('POST', f'/kids/{k}/set', TA, {'date': D})
    s = r.json()['set']
    check('E normal set 50 problems, no correctAnswer', len(s['problems']) == 50 and 'correctAnswer' not in json.dumps(s))
    doc = DB.dailySets.find_one({'id': s['id']})
    ans = {p['id']: p['correctAnswer'] for p in doc['problems']}
    last = None
    for p in s['problems']:
        last = call('POST', f"/sets/{s['id']}/answer", TA, {'problemId': p['id'], 'answer': ans[p['id']]}).json()
    check('E normal set completes with 2 stars', last.get('setComplete') is True and last.get('starsEarned') == 2 and last.get('totalStars') == 2, last)
    r = call('POST', f'/kids/{k}/speed', TA, {'date': D})
    sp = r.json()
    check('E speed 15 problems, timeLimit 180', len(sp['session']['problems']) == 15 and sp['timeLimit'] == 180 and 'correctAnswer' not in json.dumps(sp))
    sdoc = DB.speedSessions.find_one({'id': sp['session']['id']})
    sa = {p['id']: p['correctAnswer'] for p in sdoc['problems']}
    for p in sp['session']['problems']:
        last = call('POST', f"/speed/{sp['session']['id']}/answer", TA, {'problemId': p['id'], 'answer': sa[p['id']]}).json()
    check('E speed perfect = 4 stars', last.get('sessionComplete') is True and last.get('starsEarned') == 4.0 and last.get('total') == 15, last)
    st = stats(k, D)
    check('E totalStars = 6', st['totalStars'] == 6, st['totalStars'])
    # avatar PUT
    r = call('PUT', f'/kids/{k}', TA, {'avatarId': 'astronaut_girl'})
    check('E avatar PUT owned ok', r.status_code == 200 and r.json()['kid']['avatarId'] == 'astronaut_girl')
    r = call('PUT', f'/kids/{k}', TA, {'avatarId': 'unicorn'})
    check('E avatar PUT locked -> 400', r.status_code == 400)
    r = call('PUT', f'/kids/{k}', TB, {'avatarId': 'astronaut_boy'})
    check('E Parent B PUT A kid -> 404', r.status_code == 404)
    r = call('GET', f'/kids/{k}/dashboard?date={D}', TA).json()['dashboard']
    check('E dashboard old fields', r['practice']['setsCompleted'] == 1 and r['speed']['sessionsFinished'] == 1 and r['practice']['problemsAttempted'] == 50 and r['practice']['firstTryAccuracy'] == 100 and r['speed']['accuracy'] == 100, (r['practice'], r['speed']))
    check('E public /api and /api/reference 200', requests.get(API, timeout=20).status_code == 200 and requests.get(API + '/reference', timeout=20).status_code == 200)
    check('E unauth /api/kids 401', requests.get(API + '/kids', timeout=20).status_code == 401)


def snapshot_zed():
    z = 'e393aa69-e3ec-4240-b97d-d5063479699c'
    out = {'kid': DB.kids.find_one({'id': z}, {'_id': 0})}
    for c in ['dailySets', 'speedSessions', 'funMathRuns', 'orderShapesRuns']:
        out[c] = sorted([json.dumps(d, default=str, sort_keys=True) for d in DB[c].find({'kidId': z}, {'_id': 0})])
    return json.dumps(out, default=str, sort_keys=True)

def cleanup():
    print('\n--- cleanup ---')
    for c in ['dailySets', 'speedSessions', 'funMathRuns', 'orderShapesRuns']:
        n = DB[c].delete_many({'kidId': {'$in': created_kids}}).deleted_count
        print(f'  {c}: removed {n}')
    print('  kids removed', DB.kids.delete_many({'id': {'$in': created_kids}}).deleted_count)
    if created_users:
        print('  users removed', DB.users.delete_many({'id': {'$in': created_users}}).deleted_count)

if __name__ == '__main__':
    zed_before = snapshot_zed()
    counts_before = (DB.funMathBank.count_documents({}), DB.orderShapesBank.count_documents({}))
    only = sys.argv[1:] or ['A', 'B', 'C', 'D', 'E']
    try:
        for name, fn in [('A', section_A), ('B', section_B), ('C', section_C), ('D', section_D), ('E', section_E)]:
            if name in only:
                try: fn()
                except Exception:
                    traceback.print_exc(); FAIL.append(f'SECTION {name} crashed')
    finally:
        cleanup()
    check('ZED unchanged (kid + runs)', snapshot_zed() == zed_before)
    check('banks counts unchanged', (DB.funMathBank.count_documents({}), DB.orderShapesBank.count_documents({})) == counts_before)
    print(f'\nPASSED {len(PASS)}  FAILED {len(FAIL)}')
    for f in FAIL: print('  FAILED:', f)
    sys.exit(1 if FAIL else 0)
