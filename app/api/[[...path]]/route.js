// =============================================================================
// MathCompete API — single catch-all route for all backend endpoints.
//
// Environment variables read in this file (server-side only, never sent to browser):
//   MONGO_URL          - MongoDB connection string
//   DB_NAME            - MongoDB database name
//   GOOGLE_CLIENT_ID   - Google OAuth Web client ID (audience for ID-token verify)
//   ALLOWED_EMAILS     - allowlist "email:label:name" comma separated per parent
//   JWT_SECRET         - secret used to sign parent session cookies
// (NEXT_PUBLIC_GOOGLE_CLIENT_ID is used client-side only, in the browser.)
//
// Collections: users, kids, dailySets, reference (existing) + speedSessions, funMathBank, funMathRuns.
// All additions are backward compatible: new fields / new collections only.
// No stored star/dollar totals anywhere — everything is computed live.
//
// funMathBank is seeded (server-side only, via Node fs) from funmath_bank.json in the repo
// root exactly once, gated by the reference flag { key: 'funmathSeedVersion' } == 'bank-2500-v1'.
// The file is never read in a browser request path.
// =============================================================================

import { NextResponse } from 'next/server'
import { MongoClient } from 'mongodb'
import { OAuth2Client } from 'google-auth-library'
import { SignJWT, jwtVerify } from 'jose'
import { v4 as uuidv4 } from 'uuid'
import fs from 'fs'
import path from 'path'

// ----------------------------- constants -------------------------------------
const MAX_STEP = 4
const SET_SIZE = 50
const SPEED_SIZE = 15            // V1.5: 15 questions (was 10). Old 10-question sessions keep their original scoring.
const SPEED_SECONDS = 180        // 3 minutes
const SPEED_GRACE = 10           // network grace window
const MAX_SPEED_PER_DAY = 3
const COOKIE = 'mc_session'
const THEMES = ['animals', 'ocean', 'dinosaurs', 'space', 'forest']

// V1.2 — avatars & Fun Math (additive)
const AVATARS = ['bear', 'dog', 'dinosaur']
const FUN_COLORS = ['sunset', 'sky', 'grape', 'mint', 'bubblegum', 'gold'] // unlock order
const START_COLORS = ['sunset', 'sky'] // 2 unlocked at start, 4 earnable via Fun Math
const FUNRUN_SIZE = 20

// V1.4 — illustrated avatar gallery (additive). Legacy avatar/avatarColor/unlockedColors
// fields are KEPT in the schema, untouched, just unused by the new UI.
const AVATAR_IDS = ['astronaut_boy', 'astronaut_girl', 'golden_retriever', 'baby_dinosaur', 'airplane', 'unicorn', 'girl_pilot', 'boy_pilot',
  'superhero_boy', 'doctor_girl', 'doctor_boy', 'scientist_boy', 'scientist_girl',
  'fire_truck', 'submarine', 'race_car', 'robot', 'wizard',
  'mermaid', 'rocket', 'baby_dragon', 'koala', 'bunny',
  'kitten', 'lion_cub', 'tiger_cub', 'panda', 'fox'] // V1.5 additions appended (order = unlock order) // fixed unlock order
const START_AVATARS = ['astronaut_boy', 'astronaut_girl'] // 2 free at start; the other 26 earned via perfect Read & Think runs

function avatarDefaults(kid) {
  const unlockedColors = Array.isArray(kid.unlockedColors) && kid.unlockedColors.length ? kid.unlockedColors : [...START_COLORS]
  // New avatar system (additive). If unset, migrate from color progress:
  // grant as many avatars (in the fixed order) as the kid had unlocked colors — never fewer than the 2 starters.
  let unlockedAvatars = Array.isArray(kid.unlockedAvatars) && kid.unlockedAvatars.length
    ? kid.unlockedAvatars.filter((a) => AVATAR_IDS.includes(a))
    : null
  if (!unlockedAvatars || !unlockedAvatars.length) {
    const count = Math.min(Math.max(unlockedColors.length, START_AVATARS.length), AVATAR_IDS.length)
    unlockedAvatars = AVATAR_IDS.slice(0, count)
  }
  for (const s of START_AVATARS) if (!unlockedAvatars.includes(s)) unlockedAvatars.unshift(s)
  let avatarId = AVATAR_IDS.includes(kid.avatarId) ? kid.avatarId : null
  if (!avatarId || !unlockedAvatars.includes(avatarId)) avatarId = unlockedAvatars[0] || START_AVATARS[0]
  return {
    avatar: AVATARS.includes(kid.avatar) ? kid.avatar : 'bear',
    avatarColor: FUN_COLORS.includes(kid.avatarColor) ? kid.avatarColor : 'sunset',
    unlockedColors,
    avatarId,
    unlockedAvatars,
  }
}

const LEVEL_LABELS = ['Explorer', 'Adventurer', 'Champion', 'Master', 'Legend']
const ENCOURAGEMENTS = [
  'Amazing!', 'You rock!', 'Super brain!', 'Way to go!', 'Brilliant!',
  'Fantastic!', "You're a star!", 'Math wizard!', 'Awesome!', 'Genius!',
]

function levelLabel(step) {
  const i = Math.min(Math.max(step, 0), 4)
  return `${LEVEL_LABELS[i]} ${'\u2b50'.repeat(i + 1)}`
}
function round1(n) { return Math.round(n * 10) / 10 }
function clamp0(n) { return Math.max(0, n) }

// ----------------------------- mongo -----------------------------------------
let cached = global._mc_mongo
if (!cached) cached = global._mc_mongo = { client: null, promise: null, seeded: false }

async function getDb() {
  if (!cached.client) {
    if (!cached.promise) cached.promise = MongoClient.connect(process.env.MONGO_URL)
    cached.client = await cached.promise
  }
  const db = cached.client.db(process.env.DB_NAME)
  if (!cached.seeded) {
    const ref = db.collection('reference')
    const count = await ref.countDocuments()
    if (count === 0) {
      await ref.insertMany([
        { id: uuidv4(), key: 'encouragements', values: ENCOURAGEMENTS },
        { id: uuidv4(), key: 'levelLabels', values: LEVEL_LABELS },
      ])
    }
    cached.seeded = true
  }
  // Seed funMathBank from funmath_bank.json (repo root) exactly once, version-gated.
  // Server-side only (Node fs); never runs in a browser request path.
  if (!cached.fmSeeded) {
    const ref = db.collection('reference')
    const flag = await ref.findOne({ key: 'funmathSeedVersion' })
    if (!flag || flag.value !== 'bank-2500-v1') {
      const raw = fs.readFileSync(path.join(process.cwd(), 'funmath_bank.json'), 'utf8')
      const bank = JSON.parse(raw)
      const items = bank.map((x) => ({
        id: uuidv4(),
        grade: x.grade,
        questionText: x.questionText,
        numericAnswer: x.numericAnswer,
        operationTag: x.operationTag,
        difficultyTier: x.difficultyTier,
        createdAt: new Date(),
      }))
      const fm = db.collection('funMathBank')
      await fm.deleteMany({})
      if (items.length) await fm.insertMany(items)
      await ref.updateOne(
        { key: 'funmathSeedVersion' },
        { $set: { key: 'funmathSeedVersion', value: 'bank-2500-v1', updatedAt: new Date() } },
        { upsert: true },
      )
    }
    cached.fmSeeded = true
  }
  // Seed orderShapesBank from order_shapes_bank.json (repo root) once, version-gated. Server-side only.
  if (!cached.osSeeded) {
    const ref = db.collection('reference')
    const flag = await ref.findOne({ key: 'orderShapesSeedVersion' })
    if (!flag || flag.value !== 'bank-1000-v2') {
      const raw = fs.readFileSync(path.join(process.cwd(), 'order_shapes_bank.json'), 'utf8')
      const bank = JSON.parse(raw)
      const items = bank.map((x) => ({
        id: x.id || uuidv4(), grade: x.grade, strand: x.strand, questionType: x.questionType,
        prompt: x.prompt, displayData: x.displayData, options: x.options,
        correctAnswer: x.correctAnswer, difficultyTier: x.difficultyTier,
        createdAt: x.createdAt ? new Date(x.createdAt) : new Date(),
      }))
      const os = db.collection('orderShapesBank')
      await os.deleteMany({})
      if (items.length) await os.insertMany(items)
      await ref.updateOne(
        { key: 'orderShapesSeedVersion' },
        { $set: { key: 'orderShapesSeedVersion', value: 'bank-1000-v2', updatedAt: new Date() } },
        { upsert: true },
      )
    }
    cached.osSeeded = true
  }
  // V1.6 Phase 12: ADD-ONLY bank upgrades. Never deleteMany: inserts only items whose id is not present,
  // so live runs (which look questions up by id) and old dashboard data stay intact.
  if (!cached.fm2Seeded) {
    const ref = db.collection('reference')
    const flag = await ref.findOne({ key: 'funmathSeedVersionV2' })
    if (!flag || flag.value !== 'bank-fm-v2') {
      const bank = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'funmath_bank_v2_additions.json'), 'utf8'))
      const fm = db.collection('funMathBank')
      const have = new Set((await fm.find({ id: { $in: bank.map((x) => x.id) } }, { projection: { id: 1 } }).toArray()).map((x) => x.id))
      const items = bank.filter((x) => x.id && !have.has(x.id)).map((x) => {
        const it = {
          id: x.id, grade: x.grade, questionText: x.questionText, operationTag: x.operationTag,
          difficultyTier: x.difficultyTier, answerType: x.answerType || 'integer', topicTag: x.topicTag || null, createdAt: new Date(),
        }
        for (const k of ['numericAnswer', 'decimalPlaces', 'options', 'answerIndex', 'answerNumerator', 'answerDenominator']) if (x[k] !== undefined) it[k] = x[k]
        return it
      })
      if (items.length) await fm.insertMany(items)
      await ref.updateOne({ key: 'funmathSeedVersionV2' }, { $set: { key: 'funmathSeedVersionV2', value: 'bank-fm-v2', inserted: items.length, updatedAt: new Date() } }, { upsert: true })
    }
    cached.fm2Seeded = true
  }
  if (!cached.os2Seeded) {
    const ref = db.collection('reference')
    const flag = await ref.findOne({ key: 'orderShapesSeedVersionV2' })
    if (!flag || flag.value !== 'bank-os-v2') {
      const bank = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'order_shapes_bank_v2.json'), 'utf8'))
      const os = db.collection('orderShapesBank')
      const have = new Set((await os.find({}, { projection: { id: 1 } }).toArray()).map((x) => x.id))
      const items = bank.filter((x) => x.id && !have.has(x.id)).map((x) => ({
        id: x.id, grade: x.grade, strand: x.strand, questionType: x.questionType, topicTag: x.topicTag || null,
        prompt: x.prompt, displayData: x.displayData || {}, options: x.options,
        correctAnswer: x.correctAnswer, difficultyTier: x.difficultyTier,
        createdAt: x.createdAt ? new Date(x.createdAt) : new Date(),
      }))
      if (items.length) await os.insertMany(items)
      await ref.updateOne({ key: 'orderShapesSeedVersionV2' }, { $set: { key: 'orderShapesSeedVersionV2', value: 'bank-os-v2', inserted: items.length, updatedAt: new Date() } }, { upsert: true })
    }
    cached.os2Seeded = true
  }
  return db
}

// ----------------------------- auth helpers ----------------------------------
function secret() { return new TextEncoder().encode(process.env.JWT_SECRET) }

async function makeSession(userId, email) {
  return await new SignJWT({ email, role: 'parent' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime('7d') // V1.6: 7-day sessions
    .sign(secret())
}

async function getParent(req) {
  const token = req.cookies.get(COOKIE)?.value
  if (!token) return null
  try {
    const { payload } = await jwtVerify(token, secret(), { algorithms: ['HS256'] }) // V1.6: pinned alg
    if (payload.role !== 'parent' || !payload.sub) return null
    const db = await getDb()
    const user = await db.collection('users').findOne({ id: payload.sub })
    if (!user) return null
    // V1.6: re-check the allowlist on every request, so removing an email cuts access immediately
    if (!parseAllowlist()[String(user.email || '').toLowerCase()]) return null
    return user
  } catch (e) {
    return null
  }
}

function parseAllowlist() {
  const raw = process.env.ALLOWED_EMAILS || ''
  const map = {}
  raw.split(',').forEach((entry) => {
    const parts = entry.split(':').map((s) => s.trim())
    const email = (parts[0] || '').toLowerCase()
    if (!email) return
    map[email] = { label: parts[1] || '', name: parts[2] || '' }
  })
  return map
}

function rateOk(ip) {
  const store = global._mc_rl || (global._mc_rl = {})
  const now = Date.now()
  const win = 5 * 60 * 1000
  const max = 15
  const e = store[ip] || { count: 0, start: now }
  if (now - e.start > win) { e.count = 0; e.start = now }
  e.count++
  store[ip] = e
  return e.count <= max
}

// ----------------------------- problem generation ----------------------------
function randInt(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min }
function pick(arr) { return arr[randInt(0, arr.length - 1)] }
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

function opsFor(grade, step) {
  if (grade === 1) return step >= 2 ? ['add', 'sub', 'mul'] : ['add', 'sub']
  if (grade === 2 || grade === 3) return ['add', 'sub', 'mul', 'div']
  return ['add', 'sub', 'mul', 'div', 'fraction'] // grades 4 & 5
}

function addSubMax(grade, step) {
  if (grade === 1) return step === 0 ? 9 : Math.min(9 + step * 10, 60)
  if (grade === 2) return Math.min(90 + step * 30, 999)
  if (grade === 3) return Math.min(300 + step * 100, 999)
  return Math.min(600 + step * 400, 5000) // grades 4-5
}

function makeAdd(grade, step) {
  const max = addSubMax(grade, step)
  const lo = grade === 1 ? 1 : (grade >= 4 ? 100 : 10)
  const a = randInt(lo, max), b = randInt(lo, max)
  return { operation: 'add', operands: [a, b], display: `${a} + ${b}`, correctAnswer: a + b }
}
function makeSub(grade, step) {
  const max = addSubMax(grade, step)
  const lo = grade === 1 ? 1 : (grade >= 4 ? 100 : 10)
  const a = randInt(lo, max)
  const b = randInt(grade === 1 ? 0 : 1, a)
  return { operation: 'sub', operands: [a, b], display: `${a} - ${b}`, correctAnswer: a - b }
}
// `widen` (0 = normal) only ever grows number ranges; at widen 0 every range is exactly the original one.
function makeMul(grade, step, widen = 0) {
  let t, o
  if (grade === 1) { const m = 5 + widen; t = randInt(1, m); o = randInt(1, m) }
  else if (grade === 2) { const m = 10 + widen; t = randInt(2, m); o = randInt(2, m) }
  else if (grade === 3) { t = randInt(2, Math.min(10 + step, 12) + widen); o = randInt(2, 10 + widen) }
  else { const m = Math.min(12 + step * 2, 20) + widen; t = randInt(2, m); o = randInt(2, m) }
  return { operation: 'mul', operands: [t, o], display: `${t} \u00d7 ${o}`, correctAnswer: t * o }
}
function makeDiv(grade, step, widen = 0) {
  let divisorMax, dividendMax
  if (grade === 2) { divisorMax = 10; dividendMax = 100 }
  else if (grade === 3) { divisorMax = Math.min(10 + step, 12); dividendMax = Math.min(100 + step * 20, 144) }
  else { divisorMax = Math.min(12 + step * 2, 20); dividendMax = Math.min(200 + step * 50, 500) }
  divisorMax += widen; dividendMax += widen * 20
  const divisor = randInt(2, divisorMax)
  const qMax = Math.max(2, Math.floor(dividendMax / divisor))
  const quotient = randInt(2, qMax)
  const dividend = divisor * quotient
  return { operation: 'div', operands: [dividend, divisor], display: `${dividend} \u00f7 ${divisor}`, correctAnswer: quotient }
}
function makeFraction(grade, step, widen = 0) {
  const denom = randInt(2, 5 + widen)
  const num = randInt(1, denom - 1)
  const k = randInt(2, 10 + widen * 2)
  const whole = denom * k
  return { operation: 'fraction', operands: [num, denom, whole], display: `${num}/${denom} of ${whole}`, correctAnswer: num * k }
}
// add/sub ranges grow with step, so widening nudges their step; mul/div/fraction get explicit wider caps.
function makeProblem(op, grade, step, widen = 0) {
  if (op === 'add') return makeAdd(grade, step + widen)
  if (op === 'sub') return makeSub(grade, step + widen)
  if (op === 'mul') return makeMul(grade, step + widen, widen)
  if (op === 'div') return makeDiv(grade, step + widen, widen)
  return makeFraction(grade, step, widen)
}

// Generate `count` unique problems, excluding any display strings in `exclude` (everything already
// used by this kid today). The operation mix always comes from the kid's real level (never changes
// mid-day). When an operation runs out of fresh problems at the current ranges (common in grade 1
// after several sets in one day), the number ranges widen step by step instead of stalling.
function generateProblems(grade, step, count, exclude) {
  const problems = []
  const seen = new Set(exclude || [])
  const ops = opsFor(grade, step)
  let widen = 0
  let misses = 0
  let guard = 0
  while (problems.length < count && guard < 60000) {
    guard++
    const op = ops[problems.length % ops.length]
    const p = makeProblem(op, grade, step, widen)
    if (seen.has(p.display)) {
      misses++
      if (misses >= 200) {
        misses = 0
        widen += 1
        console.warn(`[MathCompete] generation widening (grade=${grade}, baseStep=${step}, widen=${widen})`)
      }
      continue
    }
    misses = 0
    seen.add(p.display)
    problems.push({ id: uuidv4(), ...p, attempts: 0, firstTryCorrect: false, solved: false })
  }
  return shuffle(problems)
}

// client-safe view of a normal-set problem (NEVER includes correctAnswer)
function clientProblem(p) {
  return { id: p.id, operation: p.operation, display: p.display, solved: p.solved, attempts: p.attempts }
}
function clientSet(s) {
  return { id: s.id, date: s.date, status: s.status, problems: s.problems.map(clientProblem) }
}
// client-safe view of a speed session (NEVER includes correctAnswer)
function clientSpeed(s) {
  return {
    id: s.id, date: s.date, sessionNumber: s.sessionNumber, status: s.status,
    startedAt: new Date(s.startedAt).getTime(), timeLimit: SPEED_SECONDS,
    problems: s.problems.map((p) => ({ id: p.id, operation: p.operation, display: p.display, answered: !!p.answered, correct: !!p.correct })),
  }
}

// ----------------------------- shared helpers --------------------------------
function ymd(d) { return d.toISOString().slice(0, 10) }

// mark any in_progress set/session from a PAST day as expired (dead — no stars).
async function expireStale(db, kidId, today) {
  if (!today) return
  await db.collection('dailySets').updateMany(
    { kidId, status: 'in_progress', date: { $ne: today } }, { $set: { status: 'expired' } })
  await db.collection('speedSessions').updateMany(
    { kidId, status: 'in_progress', date: { $ne: today } }, { $set: { status: 'expired' } })
}

// every problem display already shown to this kid on this date (both modes).
async function usedDisplays(db, kidId, date) {
  const out = new Set()
  const sets = await db.collection('dailySets').find({ kidId, date }).toArray()
  for (const s of sets) for (const p of (s.problems || [])) out.add(p.display)
  const sess = await db.collection('speedSessions').find({ kidId, date }).toArray()
  for (const s of sess) for (const p of (s.problems || [])) out.add(p.display)
  return out
}

// live score of a speed session: max 4, minus (5 / total) per wrong/unanswered problem.
// 10-question sessions (legacy): -0.5 each (unchanged). 15-question sessions: -1/3 each (scaled).
// Range is identical for both: 4 (all right) down to -1 (all wrong).
function speedScore(session) {
  const probs = session.problems || []
  const total = probs.length || SPEED_SIZE
  const wrong = probs.filter((p) => !p.correct).length
  return 4 - (5 / total) * wrong
}

// ----------------------------- stats (all computed live) ---------------------
function computeStreak(dates) {
  if (!dates.length) return 0
  const set = new Set(dates)
  const sorted = [...dates].sort()
  let d = new Date(sorted[sorted.length - 1] + 'T00:00:00Z')
  let streak = 0
  while (set.has(ymd(d))) { streak++; d.setUTCDate(d.getUTCDate() - 1) }
  return streak
}

// V1.6 Phase 9: Fun Math stars, computed live (no stored counter).
// 2 stars per sub-section (Read and Think, Order and Shapes) per date that has at least one PERFECT
// (every question right on the first try) completed run. Read and Think counts only runs finished
// after V1.6 shipped (starsEligible) so no existing total jumps (decision D1 = no).
const FUN_STARS = 2
async function funStarInfo(db, kidId) {
  const rt = await db.collection('funMathRuns').find({ kidId, status: 'completed' }, { projection: { date: 1, firstTry: 1, starsEligible: 1 } }).toArray()
  const os = await db.collection('orderShapesRuns').find({ kidId, status: 'completed' }, { projection: { date: 1, firstTry: 1 } }).toArray()
  const rtStarDates = new Set(rt.filter((r) => r.starsEligible === true && r.firstTry === true).map((r) => r.date))
  const osStarDates = new Set(os.filter((r) => r.firstTry === true).map((r) => r.date))
  const byDate = {}
  for (const d of rtStarDates) byDate[d] = (byDate[d] || 0) + FUN_STARS
  for (const d of osStarDates) byDate[d] = (byDate[d] || 0) + FUN_STARS
  const total = Object.values(byDate).reduce((a, b) => a + b, 0)
  // A Fun Math day = both sub-sections completed (all answered correctly, perfect or not) on that date
  const rtDone = new Set(rt.map((r) => r.date))
  const both = [...new Set(os.map((r) => r.date))].filter((d) => rtDone.has(d)).sort()
  return { byDate, total, rtStarDates, osStarDates, funMathDays: both.length, lastFunMathDay: both[both.length - 1] || null, rtCompleted: rt.length, osCompleted: os.length }
}

async function kidStats(db, kid, today) {
  // One-time additive migration to the illustrated avatar system (legacy fields untouched).
  if (!AVATAR_IDS.includes(kid.avatarId) || !Array.isArray(kid.unlockedAvatars) || !kid.unlockedAvatars.length) {
    const d = avatarDefaults(kid)
    await db.collection('kids').updateOne({ id: kid.id }, { $set: { avatarId: d.avatarId, unlockedAvatars: d.unlockedAvatars } })
    kid.avatarId = d.avatarId
    kid.unlockedAvatars = d.unlockedAvatars
  }
  const completed = await db.collection('dailySets').find({ kidId: kid.id, status: 'completed' }).toArray()
  // Only FINISHED speed sessions contribute stars. 'exited' = no change, 'expired' = dead (no stars).
  const finishedSpeed = await db.collection('speedSessions').find({ kidId: kid.id, status: 'finished' }).toArray()

  const normalStars = completed.length * 2
  const speedStars = finishedSpeed.reduce((s, x) => s + speedScore(x), 0)
  const fun = await funStarInfo(db, kid.id)
  const totalStars = round1(clamp0(normalStars + speedStars + fun.total))

  const byDate = {}
  for (const s of completed) byDate[s.date] = (byDate[s.date] || 0) + 2
  for (const x of finishedSpeed) byDate[x.date] = (byDate[x.date] || 0) + speedScore(x)
  for (const [d, v] of Object.entries(fun.byDate)) byDate[d] = (byDate[d] || 0) + v
  const dates = Object.keys(byDate).sort()
  const history = dates.map((d) => ({ date: d, stars: round1(clamp0(byDate[d])) }))

  const normalDates = [...new Set(completed.map((s) => s.date))].sort()
  const todayCompleted = today ? completed.filter((s) => s.date === today).length : 0

  let speedUsedToday = 0
  let speedEver = false
  if (today) {
    speedUsedToday = await db.collection('speedSessions')
      .countDocuments({ kidId: kid.id, date: today, status: { $in: ['finished', 'exited', 'expired'] } })
  }
  speedEver = (await db.collection('speedSessions').countDocuments({ kidId: kid.id })) > 0
  // V1.5: Fun Math (Read & Think) completions — computed live, never stored
  const funMathCompleted = fun.rtCompleted
  return {
    id: kid.id,
    firstName: kid.firstName,
    grade: kid.grade,
    soundOn: kid.soundOn !== false,
    theme: THEMES.includes(kid.theme) ? kid.theme : 'animals',
    ...avatarDefaults(kid),
    difficultyStep: kid.difficultyStep || 0,
    levelLabel: levelLabel(kid.difficultyStep || 0),
    totalStars,
    todayStars: today ? round1(clamp0(byDate[today] || 0)) : 0,
    daysPlayed: dates.length,
    streak: computeStreak(normalDates),
    history,
    todayCompleted,
    locked: todayCompleted >= 2,
    speedUsedToday,
    speedRemaining: Math.max(0, MAX_SPEED_PER_DAY - speedUsedToday),
    speedLocked: speedUsedToday >= MAX_SPEED_PER_DAY,
    speedEver,
    funMathCompleted,
    // V1.6: days on which BOTH Read and Think and Order and Shapes were completed
    funMathDays: fun.funMathDays,
    lastFunMathDay: fun.lastFunMathDay,
    funStarsToday: today ? (fun.byDate[today] || 0) : 0,
    readThinkStarsToday: today ? fun.rtStarDates.has(today) : false,
    orderShapesStarsToday: today ? fun.osStarDates.has(today) : false,
  }
}

// ----------------------------- V1.5: parent dashboard (read-only, live) -------
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return ymd(d)
}
function pct(num, den) { return den > 0 ? Math.round((num / den) * 100) : null }
function bestStreakOf(dates) {
  const sorted = [...new Set(dates)].sort()
  let best = 0, cur = 0, prev = null
  for (const d of sorted) {
    cur = prev && addDays(prev, 1) === d ? cur + 1 : 1
    if (cur > best) best = cur
    prev = d
  }
  return best
}

// V1.6 Phase 10: per-exercise accuracy (first try correct / attempted), completion rate (completed / started;
// exited, expired and reset count as not completed) and accuracy by operation, for dates in (from, to].
// accuracy is null when nothing in the window was tracked (UI shows "not tracked yet" / "no activity").
function gradedWindow(sets, speeds, runs, osRuns, from, to) {
  const inW = (x) => x.date > from && x.date <= to
  const OPS = ['add', 'sub', 'mul', 'div', 'fraction']
  const opsOut = (m) => OPS.filter((k) => m[k]).map((k) => ({ operation: k, attempted: m[k].a, accuracy: pct(m[k].c, m[k].a) }))
  // Allrounder test (normal sets)
  const S = sets.filter(inW); let sa = 0, sc = 0; const sOps = {}
  for (const s of S) for (const p of (s.problems || [])) {
    if (!(p.attempts > 0)) continue
    sa++; if (p.firstTryCorrect) sc++
    const o = sOps[p.operation] || (sOps[p.operation] = { a: 0, c: 0 }); o.a++; if (p.firstTryCorrect) o.c++
  }
  // Speed Math (one try per problem)
  const P = speeds.filter(inW); let pa = 0, pc = 0; const pOps = {}
  for (const s of P) for (const p of (s.problems || [])) {
    if (!p.answered) continue
    pa++; if (p.correct) pc++
    const o = pOps[p.operation] || (pOps[p.operation] = { a: 0, c: 0 }); o.a++; if (p.correct) o.c++
  }
  // Read and Think (attempts tracked since V1.5)
  const R = runs.filter(inW); let ra = 0, rc = 0, rUntracked = 0
  for (const r of R) for (const q of (r.questions || [])) {
    if (q.attempts > 0) { ra++; if (q.firstTryCorrect) rc++ } else if (q.answered) rUntracked++
  }
  // Order and Shapes (server checked since V1.6)
  const O = osRuns.filter(inW); let oa = 0, oc = 0
  for (const r of O) for (const q of (r.questions || [])) { if (q.attempts > 0) { oa++; if (q.firstTryCorrect) oc++ } }
  const block = (list, doneStatus, a, c, extra = {}) => ({
    started: list.length, completed: list.filter((x) => x.status === doneStatus).length,
    completionRate: pct(list.filter((x) => x.status === doneStatus).length, list.length),
    attempted: a, accuracy: pct(c, a), ...extra,
  })
  return {
    allrounder: block(S, 'completed', sa, sc, { byOperation: opsOut(sOps) }),
    speed: block(P, 'finished', pa, pc, { byOperation: opsOut(pOps) }),
    readThink: block(R, 'completed', ra, rc, { notTracked: ra === 0 && rUntracked > 0 }),
    orderShapes: block(O, 'completed', oa, oc),
  }
}

async function kidDashboard(db, kid, today) {
  const base = await kidStats(db, kid, today)
  const ref = today || ymd(new Date())
  const sets = await db.collection('dailySets').find({ kidId: kid.id }).toArray()
  const speeds = await db.collection('speedSessions').find({ kidId: kid.id }).toArray()
  const runs = await db.collection('funMathRuns').find({ kidId: kid.id }).toArray()
  const osRuns = await db.collection('orderShapesRuns').find({ kidId: kid.id }).toArray()
  const fun = await funStarInfo(db, kid.id)

  const completedSets = sets.filter((s) => s.status === 'completed')
  const finishedSpeed = speeds.filter((s) => s.status === 'finished')
  const completedRuns = runs.filter((r) => r.status === 'completed')
  const touchedRuns = runs.filter((r) => (r.questions || []).some((q) => q.answered))

  // ---- active days: any finished practice set, finished speed session, or Fun Math run with an answer
  const activeSet = new Set([
    ...completedSets.map((s) => s.date),
    ...finishedSpeed.map((s) => s.date),
    ...touchedRuns.map((r) => r.date),
    ...osRuns.filter((r) => (r.questions || []).some((q) => q.attempts > 0)).map((r) => r.date),
  ].filter(Boolean))
  const activeDates = [...activeSet].sort()
  const inWindow = (n) => activeDates.filter((d) => d > addDays(ref, -n) && d <= ref).length
  const normalDates = [...new Set(completedSets.map((s) => s.date))]

  // ---- first-try accuracy (practice sets, every problem the kid attempted)
  const ops = {}
  let attempted = 0, firstTry = 0
  for (const s of sets) {
    for (const p of (s.problems || [])) {
      if (!(p.attempts > 0)) continue
      attempted++; if (p.firstTryCorrect) firstTry++
      const o = ops[p.operation] || (ops[p.operation] = { attempted: 0, firstTry: 0 })
      o.attempted++; if (p.firstTryCorrect) o.firstTry++
    }
  }
  const OP_ORDER = ['add', 'sub', 'mul', 'div', 'fraction']
  const byOperation = OP_ORDER.filter((k) => ops[k]).map((k) => ({ operation: k, attempted: ops[k].attempted, firstTryAccuracy: pct(ops[k].firstTry, ops[k].attempted) }))

  // ---- speed math
  let sCorrect = 0, sTotal = 0, bestStars = null, starSum = 0, perfect = 0
  for (const s of finishedSpeed) {
    const total = (s.problems || []).length
    const correct = (s.problems || []).filter((p) => p.correct).length
    const stars = speedScore(s)
    sCorrect += correct; sTotal += total; starSum += stars
    if (bestStars === null || stars > bestStars) bestStars = stars
    if (total > 0 && correct === total) perfect++
  }
  const recentSpeed = [...finishedSpeed]
    .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt)).slice(0, 8)
    .map((s) => ({
      date: s.date, correct: (s.problems || []).filter((p) => p.correct).length,
      total: (s.problems || []).length, stars: round1(speedScore(s)),
    }))

  // ---- fun math (Read & Think). First-try is only known for runs answered after V1.5 tracking.
  let fAttempted = 0, fFirst = 0
  for (const r of runs) for (const q of (r.questions || [])) {
    if (!(q.attempts > 0)) continue
    fAttempted++; if (q.firstTryCorrect) fFirst++
  }

  // ---- last 14 days (oldest -> newest)
  const last14 = []
  for (let i = 13; i >= 0; i--) {
    const d = addDays(ref, -i)
    const dayStars = completedSets.filter((s) => s.date === d).length * 2 + finishedSpeed.filter((s) => s.date === d).reduce((a, s) => a + speedScore(s), 0) + (fun.byDate[d] || 0)
    last14.push({
      date: d,
      active: activeSet.has(d),
      practiceSets: completedSets.filter((s) => s.date === d).length,
      speedSessions: finishedSpeed.filter((s) => s.date === d).length,
      funMathRuns: completedRuns.filter((r) => r.date === d).length,
      orderShapesRuns: osRuns.filter((r) => r.date === d && r.status === 'completed').length,
      stars: round1(clamp0(dayStars)),
    })
  }

  return {
    kid: {
      id: base.id, firstName: base.firstName, grade: base.grade, avatarId: base.avatarId,
      levelLabel: base.levelLabel, difficultyStep: base.difficultyStep, totalStars: base.totalStars,
    },
    activity: {
      activeDaysTotal: activeDates.length,
      activeDaysLast7: inWindow(7),
      activeDaysLast30: inWindow(30),
      lastActive: activeDates[activeDates.length - 1] || null,
      streak: base.streak,
      bestStreak: bestStreakOf(normalDates),
      last14,
    },
    practice: {
      setsCompleted: completedSets.length,
      problemsAttempted: attempted,
      firstTryAccuracy: pct(firstTry, attempted),
      byOperation,
    },
    speed: {
      sessionsFinished: finishedSpeed.length,
      sessionsLeftEarly: speeds.filter((s) => s.status === 'exited').length,
      accuracy: pct(sCorrect, sTotal),
      avgStars: finishedSpeed.length ? round1(starSum / finishedSpeed.length) : null,
      bestStars: bestStars === null ? null : round1(bestStars),
      perfectSessions: perfect,
      recent: recentSpeed,
    },
    // V1.6 Phase 10: graded activities only, with 7 / 30 day / all-time windows
    graded: {
      d7: gradedWindow(sets, speeds, runs, osRuns, addDays(ref, -7), ref),
      d30: gradedWindow(sets, speeds, runs, osRuns, addDays(ref, -30), ref),
      all: gradedWindow(sets, speeds, runs, osRuns, '0000-00-00', ref),
    },
    funStars: { total: fun.total, funMathDays: fun.funMathDays, lastFunMathDay: fun.lastFunMathDay },
    funMath: {
      completed: completedRuns.length,
      started: runs.length,
      completionRate: pct(completedRuns.length, runs.length),
      firstTryAccuracy: pct(fFirst, fAttempted),
      perfectFirstTryRuns: completedRuns.filter((r) => r.firstTry === true).length,
      avatarsUnlocked: (base.unlockedAvatars || []).length,
      avatarsTotal: AVATAR_IDS.length,
    },
  }
}

// ----------------------------- responses -------------------------------------
function json(data, status = 200) { return NextResponse.json(data, { status }) }
function unauthorized() { return json({ error: 'Not signed in' }, 401) }

async function finalizeSpeed(db, session, status) {
  await db.collection('speedSessions').updateOne(
    { id: session.id }, { $set: { status, problems: session.problems, finishedAt: new Date() } })
  session.status = status
}

async function speedResultPayload(db, kid, session, today) {
  const stats = await kidStats(db, kid, today)
  const wrong = session.problems.filter((p) => !p.correct).length
  return {
    sessionComplete: true,
    starsEarned: round1(speedScore(session)),
    wrong,
    total: session.problems.length,
    perfect: wrong === 0,
    totalStars: stats.totalStars,
    todayStars: stats.todayStars,
    speedUsedToday: stats.speedUsedToday,
    speedRemaining: stats.speedRemaining,
    speedLocked: stats.speedLocked,
  }
}

// ----------------------------- V1.6: Fun Math helpers --------------------------
const OS_RUN_SIZE = 10
// client-safe view of a Read and Think question: NEVER any answer field
function clientFunQuestion(q) {
  const t = q.answerType || 'integer'
  const out = { id: q.id, questionText: q.questionText, answerType: t }
  if (t === 'decimal') out.decimalPlaces = q.decimalPlaces || 2
  if (t === 'choice') out.options = q.options || []
  return out
}
// server-side answer check for every answer type
function checkFunAnswer(item, body) {
  const t = item.answerType || 'integer'
  if (t === 'choice') {
    const i = Number(body.answerIndex)
    if (!Number.isInteger(i) || i < 0 || i >= (item.options || []).length) return { error: 'Pick one of the options.' }
    return { correct: i === item.answerIndex, given: i }
  }
  if (t === 'fraction') {
    let n = body.numerator, d = body.denominator
    if ((n === undefined || d === undefined) && typeof body.answer === 'string' && body.answer.includes('/')) [n, d] = body.answer.split('/')
    n = Number(n); d = Number(d)
    if (!Number.isInteger(n) || !Number.isInteger(d) || d <= 0 || n < 0) return { error: 'Enter a top and bottom number.' }
    // simplest form required: 6/8 is wrong when 3/4 is asked
    return { correct: n === item.answerNumerator && d === item.answerDenominator, given: `${n}/${d}` }
  }
  const raw = typeof body.answer === 'string' ? body.answer.trim() : body.answer
  if (raw === '' || raw === null || raw === undefined) return { error: 'Answer must be a number.' }
  const x = Number(raw)
  if (!Number.isFinite(x)) return { error: 'Answer must be a number.' }
  if (t === 'decimal') return { correct: Math.abs(x - Number(item.numericAnswer)) < 1e-9, given: x } // 0.5 == 0.50, 0.55 rejected
  return { correct: x === item.numericAnswer, given: x }
}
// pick `count` bank ids for a kid's step: mostly from the step's tier, a few from one tier below,
// avoiding ids in `seen` (last 30 days) where the bank allows.
function pickByStep(bank, step, count, seen) {
  const tiers = [...new Set(bank.map((q) => q.difficultyTier || 3))].sort((a, b) => a - b)
  const ti = Math.round((Math.max(0, Math.min(MAX_STEP, step)) / MAX_STEP) * (tiers.length - 1))
  const byTier = (t) => shuffle(bank.filter((q) => (q.difficultyTier || 3) === t))
  const fresh = (arr) => [...arr.filter((q) => !seen.has(q.id)), ...arr.filter((q) => seen.has(q.id))]
  const out = []; const used = new Set()
  const take = (arr, n) => { for (const q of fresh(arr)) { if (out.length >= count || n <= 0) break; if (used.has(q.id)) continue; used.add(q.id); out.push(q.id); n-- } }
  const below = ti > 0 ? tiers[ti - 1] : null
  const nBelow = below === null ? 0 : Math.round(count * 0.2)
  take(byTier(tiers[ti]), count - nBelow)
  if (below !== null) take(byTier(below), nBelow)
  // fill any shortfall from the nearest tiers outward
  for (let k = 1; out.length < count && k < tiers.length; k++) {
    if (tiers[ti - k] !== undefined) take(byTier(tiers[ti - k]), count - out.length)
    if (tiers[ti + k] !== undefined) take(byTier(tiers[ti + k]), count - out.length)
  }
  return out
}

// ----------------------------- main router -----------------------------------
async function route(req, method) {
  const url = new URL(req.url)
  const parts = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean)
  // V1.6: every write must be JSON (blocks simple cross-site form posts)
  if (['POST', 'PUT'].includes(method) && !(req.headers.get('content-type') || '').toLowerCase().includes('application/json')) {
    return json({ error: 'Content-Type must be application/json' }, 415)
  }
  const body = ['POST', 'PUT'].includes(method) ? await req.json().catch(() => ({})) : {}

  // ---- health ----
  if (parts.length === 0) return json({ message: 'MathCompete API', ok: true })

  // ---- reference (public, no secrets) ----
  if (parts[0] === 'reference' && method === 'GET') {
    return json({ encouragements: ENCOURAGEMENTS, levelLabels: LEVEL_LABELS })
  }

  // ---- auth: google sign-in ----
  if (parts[0] === 'auth' && parts[1] === 'google' && method === 'POST') {
    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
    if (!rateOk(ip)) return json({ error: 'Too many attempts. Please wait a bit.' }, 429)
    const credential = body?.credential
    if (!credential) return json({ error: 'Missing credential' }, 400)
    let payload
    try {
      const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID)
      const ticket = await client.verifyIdToken({ idToken: credential, audience: process.env.GOOGLE_CLIENT_ID })
      payload = ticket.getPayload()
    } catch (e) {
      return json({ error: 'Could not verify Google sign-in.' }, 401)
    }
    if (!payload?.email || payload.email_verified === false) {
      return json({ error: 'Google account email not verified.' }, 401)
    }
    const email = payload.email.toLowerCase()
    const allow = parseAllowlist()
    if (!allow[email]) {
      return json({ error: 'This Google account is not on the family allowlist. Ask the parent admin to add you.' }, 403)
    }
    const db = await getDb()
    const users = db.collection('users')
    let user = await users.findOne({ $or: [{ googleId: payload.sub }, { email }] })
    if (!user) {
      user = {
        id: uuidv4(), googleId: payload.sub, email,
        name: allow[email].name || payload.name || email,
        label: allow[email].label || '', createdAt: new Date(),
      }
      await users.insertOne(user)
    }
    const token = await makeSession(user.id, user.email)
    const res = json({ user: { id: user.id, email: user.email, name: user.name } })
    res.cookies.set(COOKIE, token, { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 60 * 60 * 24 * 7 })
    return res
  }

  // ---- auth: logout ----
  if (parts[0] === 'auth' && parts[1] === 'logout' && method === 'POST') {
    const res = json({ ok: true })
    res.cookies.set(COOKIE, '', { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 0 })
    return res
  }

  // ======== everything below requires an authenticated parent ========
  const parent = await getParent(req)
  if (!parent) return unauthorized()

  if (parts[0] === 'me' && method === 'GET') {
    return json({ user: { id: parent.id, email: parent.email, name: parent.name } })
  }

  const db = await getDb()
  const kidsCol = db.collection('kids')
  const setsCol = db.collection('dailySets')
  const speedCol = db.collection('speedSessions')

  // ---- list kids ----
  if (parts[0] === 'kids' && parts.length === 1 && method === 'GET') {
    const today = url.searchParams.get('date') || null
    const kids = await kidsCol.find({ userId: parent.id }).sort({ createdAt: 1 }).toArray()
    if (today) await Promise.all(kids.map((k) => expireStale(db, k.id, today)))
    const stats = await Promise.all(kids.map((k) => kidStats(db, k, today)))
    return json({ kids: stats })
  }

  // ---- V1.5 parent dashboard (read-only) ----  GET /api/kids/:id/dashboard?date=YYYY-MM-DD
  // Server-side isolation: kid must belong to the signed-in parent (the client-side math gate is UX only).
  if (parts[0] === 'kids' && parts.length === 3 && parts[2] === 'dashboard' && method === 'GET') {
    const kid = await kidsCol.findOne({ id: parts[1], userId: parent.id })
    if (!kid) return json({ error: 'Kid not found' }, 404)
    const d = url.searchParams.get('date')
    const today = d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null
    return json({ dashboard: await kidDashboard(db, kid, today) })
  }

  // ---- create kid ----
  if (parts[0] === 'kids' && parts.length === 1 && method === 'POST') {
    const firstName = (body.firstName || '').toString().trim().slice(0, 40)
    const grade = parseInt(body.grade, 10)
    if (!firstName) return json({ error: 'Please enter a first name.' }, 400)
    if (!(grade >= 1 && grade <= 5)) return json({ error: 'Grade must be 1 to 5.' }, 400)
    const theme = THEMES.includes(body.theme) ? body.theme : 'animals'
    const avatar = AVATARS.includes(body.avatar) ? body.avatar : 'bear'
    const avatarColor = FUN_COLORS.includes(body.avatarColor) && START_COLORS.includes(body.avatarColor) ? body.avatarColor : 'sunset'
    const avatarId = AVATAR_IDS.includes(body.avatarId) && START_AVATARS.includes(body.avatarId) ? body.avatarId : START_AVATARS[0]
    const kid = {
      id: uuidv4(), userId: parent.id, firstName, grade,
      difficultyStep: 0, soundOn: true, theme,
      avatar, avatarColor, unlockedColors: [...START_COLORS],
      avatarId, unlockedAvatars: [...START_AVATARS], createdAt: new Date(),
    }
    await kidsCol.insertOne(kid)
    return json({ kid: await kidStats(db, kid, null) })
  }

  // ---- update kid (grade / soundOn / theme) ----
  if (parts[0] === 'kids' && parts.length === 2 && method === 'PUT') {
    const kid = await kidsCol.findOne({ id: parts[1], userId: parent.id })
    if (!kid) return json({ error: 'Kid not found' }, 404)
    const update = {}
    if (body.grade !== undefined) {
      const grade = parseInt(body.grade, 10)
      if (!(grade >= 1 && grade <= 5)) return json({ error: 'Grade must be 1 to 5.' }, 400)
      update.grade = grade
      update.difficultyStep = 0 // school-year promotion resets step; history kept
    }
    if (body.soundOn !== undefined) update.soundOn = !!body.soundOn
    if (body.theme !== undefined) {
      if (!THEMES.includes(body.theme)) return json({ error: 'Unknown theme.' }, 400)
      update.theme = body.theme
    }
    if (body.avatar !== undefined) {
      if (!AVATARS.includes(body.avatar)) return json({ error: 'Unknown avatar.' }, 400)
      update.avatar = body.avatar
    }
    if (body.avatarColor !== undefined) {
      const owned = avatarDefaults(kid).unlockedColors
      if (!owned.includes(body.avatarColor)) return json({ error: 'Color not unlocked.' }, 400)
      update.avatarColor = body.avatarColor
    }
    if (body.avatarId !== undefined) {
      const owned = avatarDefaults(kid).unlockedAvatars
      if (!AVATAR_IDS.includes(body.avatarId) || !owned.includes(body.avatarId)) return json({ error: 'Avatar not unlocked.' }, 400)
      update.avatarId = body.avatarId
    }
    if (Object.keys(update).length) await kidsCol.updateOne({ id: kid.id }, { $set: update })
    const fresh = await kidsCol.findOne({ id: kid.id })
    return json({ kid: await kidStats(db, fresh, url.searchParams.get('date') || null) })
  }

  // ---- start / resume a NORMAL set ----  POST /api/kids/:id/set { date }
  if (parts[0] === 'kids' && parts[2] === 'set' && method === 'POST') {
    const kid = await kidsCol.findOne({ id: parts[1], userId: parent.id })
    if (!kid) return json({ error: 'Kid not found' }, 404)
    const date = (body.date || ymd(new Date())).toString()
    await expireStale(db, kid.id, date)
    const completedToday = await setsCol.countDocuments({ kidId: kid.id, date, status: 'completed' })
    if (completedToday >= 2) return json({ locked: true })
    let set = await setsCol.findOne({ kidId: kid.id, date, status: 'in_progress' })
    if (!set) {
      const step = kid.difficultyStep || 0
      const exclude = await usedDisplays(db, kid.id, date)
      set = {
        id: uuidv4(), kidId: kid.id, date, status: 'in_progress',
        difficultyStep: step, problems: generateProblems(kid.grade, step, SET_SIZE, exclude), createdAt: new Date(),
      }
      await setsCol.insertOne(set)
    }
    return json({ set: clientSet(set), levelLabel: levelLabel(set.difficultyStep) })
  }

  // ---- reset a NORMAL set ----  POST /api/sets/:id/reset { date }
  if (parts[0] === 'sets' && parts[2] === 'reset' && method === 'POST') {
    const set = await setsCol.findOne({ id: parts[1] })
    if (!set) return json({ error: 'Set not found' }, 404)
    const kid = await kidsCol.findOne({ id: set.kidId, userId: parent.id })
    if (!kid) return unauthorized()
    if (set.status !== 'in_progress') return json({ error: 'Set already finished.' }, 400)
    await setsCol.updateOne({ id: set.id }, { $set: { status: 'reset' } })
    const step = kid.difficultyStep || 0
    const exclude = await usedDisplays(db, kid.id, set.date)
    const fresh = {
      id: uuidv4(), kidId: kid.id, date: set.date, status: 'in_progress',
      difficultyStep: step, problems: generateProblems(kid.grade, step, SET_SIZE, exclude), createdAt: new Date(),
    }
    await setsCol.insertOne(fresh)
    return json({ set: clientSet(fresh), levelLabel: levelLabel(step) })
  }

  // ---- exit a NORMAL set ----  POST /api/sets/:id/exit
  if (parts[0] === 'sets' && parts[2] === 'exit' && method === 'POST') {
    const set = await setsCol.findOne({ id: parts[1] })
    if (!set) return json({ error: 'Set not found' }, 404)
    const kid = await kidsCol.findOne({ id: set.kidId, userId: parent.id })
    if (!kid) return unauthorized()
    if (set.status === 'in_progress') await setsCol.updateOne({ id: set.id }, { $set: { status: 'exited' } })
    return json({ ok: true, kid: await kidStats(db, kid, set.date) })
  }

  // ---- answer a NORMAL problem ----  POST /api/sets/:id/answer { problemId, answer }
  if (parts[0] === 'sets' && parts[2] === 'answer' && method === 'POST') {
    const set = await setsCol.findOne({ id: parts[1] })
    if (!set) return json({ error: 'Set not found' }, 404)
    const kid = await kidsCol.findOne({ id: set.kidId, userId: parent.id })
    if (!kid) return unauthorized()
    if (set.status !== 'in_progress') return json({ error: 'Set already finished.' }, 400)

    const idx = set.problems.findIndex((p) => p.id === body.problemId)
    if (idx < 0) return json({ error: 'Problem not found' }, 400)
    const prob = set.problems[idx]
    const solvedCount = () => set.problems.filter((p) => p.solved).length

    if (prob.solved) return json({ correct: true, alreadySolved: true, solvedCount: solvedCount(), total: set.problems.length })

    const answer = Number(body.answer)
    if (!Number.isFinite(answer)) return json({ error: 'Answer must be a number.' }, 400)

    prob.attempts += 1
    const correct = answer === prob.correctAnswer
    if (correct) { prob.solved = true; if (prob.attempts === 1) prob.firstTryCorrect = true }

    const allSolved = set.problems.every((p) => p.solved)
    const result = {
      correct,
      encouragement: correct ? pick(ENCOURAGEMENTS) : null,
      message: correct ? null : 'Almost! Try again',
      solvedCount: solvedCount(), total: set.problems.length, setComplete: false,
    }

    if (allSolved) {
      await setsCol.updateOne({ id: set.id }, { $set: { problems: set.problems, status: 'completed', completedAt: new Date() } })
      // adaptive difficulty (NORMAL sets only — unchanged logic)
      const totalWrong = set.problems.reduce((s, p) => s + (p.attempts - 1), 0)
      const startStep = kid.difficultyStep || 0
      let newStep = startStep
      if (totalWrong >= 3 && startStep > 0) {
        newStep = startStep - 1
      } else {
        const completed = await setsCol.find({ kidId: kid.id, status: 'completed' }).sort({ completedAt: 1 }).toArray()
        let perfectStreak = 0
        for (let i = completed.length - 1; i >= 0; i--) {
          if (completed[i].problems.every((p) => p.firstTryCorrect)) perfectStreak++
          else break
        }
        if (perfectStreak > 0 && perfectStreak % 3 === 0) newStep = Math.min(startStep + 1, MAX_STEP)
      }
      if (newStep !== startStep) await kidsCol.updateOne({ id: kid.id }, { $set: { difficultyStep: newStep } })

      const stats = await kidStats(db, { ...kid, difficultyStep: newStep }, set.date)
      result.setComplete = true
      result.starsEarned = 2
      result.starsToday = stats.todayStars
      result.totalStars = stats.totalStars
      result.locked = stats.locked
      result.levelChanged = newStep !== startStep
      result.levelDirection = newStep > startStep ? 'up' : (newStep < startStep ? 'down' : 'same')
      result.levelLabel = levelLabel(newStep)
      result.streak = stats.streak
    } else {
      await setsCol.updateOne({ id: set.id }, { $set: { problems: set.problems } })
    }
    return json(result)
  }

  // ---- start / resume a SPEED session ----  POST /api/kids/:id/speed { date }
  if (parts[0] === 'kids' && parts[2] === 'speed' && method === 'POST') {
    const kid = await kidsCol.findOne({ id: parts[1], userId: parent.id })
    if (!kid) return json({ error: 'Kid not found' }, 404)
    const date = (body.date || ymd(new Date())).toString()
    await expireStale(db, kid.id, date)

    // resume a live in-progress session for today, or auto-finish one whose time is up
    let session = await speedCol.findOne({ kidId: kid.id, date, status: 'in_progress' })
    if (session) {
      const elapsed = (Date.now() - new Date(session.startedAt).getTime()) / 1000
      if (elapsed > SPEED_SECONDS + SPEED_GRACE) {
        await finalizeSpeed(db, session, 'finished')
        session = null
      } else {
        return json({ session: clientSpeed(session), serverNow: Date.now(), timeLimit: SPEED_SECONDS })
      }
    }

    const used = await speedCol.countDocuments({ kidId: kid.id, date, status: { $in: ['finished', 'exited', 'expired'] } })
    if (used >= MAX_SPEED_PER_DAY) return json({ locked: true })

    const everBefore = (await speedCol.countDocuments({ kidId: kid.id })) > 0
    const step = kid.difficultyStep || 0
    const exclude = await usedDisplays(db, kid.id, date)
    const gen = generateProblems(kid.grade, step, SPEED_SIZE, exclude)
    const problems = gen.map((p) => ({
      id: p.id, operation: p.operation, operands: p.operands, display: p.display,
      correctAnswer: p.correctAnswer, givenAnswer: null, correct: false, answered: false,
    }))
    session = {
      id: uuidv4(), kidId: kid.id, date, sessionNumber: used + 1, status: 'in_progress',
      startedAt: new Date(), problems, difficultyStep: step, createdAt: new Date(),
    }
    await speedCol.insertOne(session)
    return json({ session: clientSpeed(session), serverNow: Date.now(), timeLimit: SPEED_SECONDS, firstEver: !everBefore })
  }

  // ---- answer a SPEED problem ----  POST /api/speed/:id/answer { problemId, answer }
  if (parts[0] === 'speed' && parts[2] === 'answer' && method === 'POST') {
    const session = await speedCol.findOne({ id: parts[1] })
    if (!session) return json({ error: 'Session not found' }, 404)
    const kid = await kidsCol.findOne({ id: session.kidId, userId: parent.id })
    if (!kid) return unauthorized()
    if (session.status !== 'in_progress') return json({ error: 'Session already finished.' }, 400)

    const elapsed = (Date.now() - new Date(session.startedAt).getTime()) / 1000
    if (elapsed > SPEED_SECONDS + SPEED_GRACE) {
      // time's up — reject this answer and finalize the session
      await finalizeSpeed(db, session, 'finished')
      const payload = await speedResultPayload(db, kid, session, session.date)
      return json({ ...payload, timeUp: true })
    }

    const idx = session.problems.findIndex((p) => p.id === body.problemId)
    if (idx < 0) return json({ error: 'Problem not found' }, 400)
    const prob = session.problems[idx]
    if (prob.answered) {
      return json({ correct: prob.correct, alreadyAnswered: true, answeredCount: session.problems.filter((p) => p.answered).length, total: session.problems.length })
    }
    const answer = Number(body.answer)
    if (!Number.isFinite(answer)) return json({ error: 'Answer must be a number.' }, 400)

    prob.answered = true
    prob.givenAnswer = answer
    prob.correct = answer === prob.correctAnswer

    const allAnswered = session.problems.every((p) => p.answered)
    if (allAnswered) {
      await finalizeSpeed(db, session, 'finished')
      const payload = await speedResultPayload(db, kid, session, session.date)
      return json({ correct: prob.correct, ...payload })
    }
    await speedCol.updateOne({ id: session.id }, { $set: { problems: session.problems } })
    return json({
      correct: prob.correct, setComplete: false,
      answeredCount: session.problems.filter((p) => p.answered).length, total: session.problems.length,
    })
  }

  // ---- finish a SPEED session (timer ended, client-driven) ----  POST /api/speed/:id/finish
  if (parts[0] === 'speed' && parts[2] === 'finish' && method === 'POST') {
    const session = await speedCol.findOne({ id: parts[1] })
    if (!session) return json({ error: 'Session not found' }, 404)
    const kid = await kidsCol.findOne({ id: session.kidId, userId: parent.id })
    if (!kid) return unauthorized()
    if (session.status === 'in_progress') await finalizeSpeed(db, session, 'finished')
    const payload = await speedResultPayload(db, kid, session, session.date)
    return json(payload)
  }

  // ---- exit a SPEED session ----  POST /api/speed/:id/exit  (uses a daily slot, no star change)
  if (parts[0] === 'speed' && parts[2] === 'exit' && method === 'POST') {
    const session = await speedCol.findOne({ id: parts[1] })
    if (!session) return json({ error: 'Session not found' }, 404)
    const kid = await kidsCol.findOne({ id: session.kidId, userId: parent.id })
    if (!kid) return unauthorized()
    if (session.status === 'in_progress') await speedCol.updateOne({ id: session.id }, { $set: { status: 'exited' } })
    return json({ ok: true, kid: await kidStats(db, kid, session.date) })
  }

  // ---- start a FUN MATH (Read and Think) run ----  POST /api/kids/:id/funmath { date }
  // V1.6 Phase 12: questions follow the kid's grade AND difficultyStep (tier window + a few from one tier
  // below), sorted easy -> hard; avoids questions the kid saw in the last 30 days where the bank allows.
  if (parts[0] === 'kids' && parts[2] === 'funmath' && method === 'POST') {
    const kid = await kidsCol.findOne({ id: parts[1], userId: parent.id })
    if (!kid) return json({ error: 'Kid not found' }, 404)
    const date = (body.date || ymd(new Date())).toString()
    const bank = await db.collection('funMathBank').find({ grade: kid.grade }, { projection: { id: 1, difficultyTier: 1 } }).toArray()
    if (bank.length < FUNRUN_SIZE) return json({ error: 'Question bank not ready.' }, 503)
    const since = /^\d{4}-\d{2}-\d{2}$/.test(date) ? addDays(date, -30) : '0000-00-00'
    const recentRuns = await db.collection('funMathRuns').find({ kidId: kid.id, date: { $gt: since } }, { projection: { questions: 1 } }).toArray()
    const seen = new Set(recentRuns.flatMap((r) => (r.questions || []).map((q) => q.id)))
    const pickedIds = pickByStep(bank, kid.difficultyStep || 0, FUNRUN_SIZE, seen)
    const full = await db.collection('funMathBank').find({ id: { $in: pickedIds } }).toArray()
    const byId = Object.fromEntries(full.map((q) => [q.id, q]))
    const picked = pickedIds.map((id) => byId[id]).filter(Boolean)
      .sort((a, b) => (a.difficultyTier || 3) - (b.difficultyTier || 3)) // ramp easy -> hard
    const run = {
      id: uuidv4(), kidId: kid.id, date, status: 'in_progress',
      difficultyStep: kid.difficultyStep || 0,
      questions: picked.map((q) => ({ id: q.id, answered: false, correct: false, given: null })),
      colorUnlocked: null, createdAt: new Date(),
    }
    await db.collection('funMathRuns').insertOne(run)
    return json({
      run: { id: run.id, total: picked.length, questions: picked.map(clientFunQuestion) },
      starsAlreadyEarnedToday: !!(await funStarInfo(db, kid.id)).rtStarDates.has(date),
    })
  }

  // ---- answer a FUN MATH question ----  POST /api/funmath/:id/answer
  //      body: { questionId, answer } (integer/decimal) | { questionId, numerator, denominator } (fraction)
  //            | { questionId, answerIndex } (choice)
  if (parts[0] === 'funmath' && parts[2] === 'answer' && method === 'POST') {
    const run = await db.collection('funMathRuns').findOne({ id: parts[1] })
    if (!run) return json({ error: 'Run not found' }, 404)
    const kid = await kidsCol.findOne({ id: run.kidId, userId: parent.id })
    if (!kid) return unauthorized()
    if (run.status !== 'in_progress') return json({ error: 'Run already finished.' }, 400)

    const q = run.questions.find((x) => x.id === body.questionId)
    if (!q) return json({ error: 'Question not found' }, 400)
    if (q.correct) return json({ correct: true, alreadyAnswered: true, runComplete: false, correctCount: run.questions.filter((x) => x.correct).length, total: run.questions.length })
    const bankItem = await db.collection('funMathBank').findOne({ id: q.id })
    if (!bankItem) return json({ error: 'Question not found' }, 400)
    const checked = checkFunAnswer(bankItem, body)
    if (checked.error) return json({ error: checked.error }, 400)

    q.answered = true; q.given = checked.given
    q.correct = checked.correct
    q.attempts = (q.attempts || 0) + 1
    if (q.correct && q.attempts === 1) q.firstTryCorrect = true
    const correctCount = run.questions.filter((x) => x.correct).length
    const allCorrect = run.questions.every((x) => x.correct)

    if (allCorrect) {
      const firstTry = run.questions.every((x) => x.firstTryCorrect === true)
      const before = await funStarInfo(db, kid.id)
      const alreadyEarned = before.rtStarDates.has(run.date)
      // grant exactly one new avatar (server-side), in the fixed order, until the kid owns them all
      const owned = avatarDefaults(kid).unlockedAvatars
      const next = AVATAR_IDS.find((a) => !owned.includes(a))
      let unlockedAvatars = owned
      if (next) { unlockedAvatars = [...owned, next]; await kidsCol.updateOne({ id: kid.id }, { $set: { unlockedAvatars } }) }
      await db.collection('funMathRuns').updateOne({ id: run.id }, { $set: { questions: run.questions, status: 'completed', avatarUnlocked: next || null, firstTry, starsEligible: true, completedAt: new Date() } })
      const stats = await kidStats(db, kid, run.date)
      return json({
        correct: true, runComplete: true, avatarUnlocked: next || null, allOwned: !next, unlockedAvatars, correctCount,
        perfect: firstTry, starsEarned: firstTry && !alreadyEarned ? FUN_STARS : 0, starsAlreadyEarnedToday: alreadyEarned,
        totalStars: stats.totalStars, starsToday: stats.todayStars,
      })
    }
    await db.collection('funMathRuns').updateOne({ id: run.id }, { $set: { questions: run.questions } })
    return json({ correct: q.correct, message: q.correct ? null : 'Almost! Try again', correctCount, total: run.questions.length, runComplete: false })
  }

  // ---- exit a FUN MATH run ----  POST /api/funmath/:id/exit
  if (parts[0] === 'funmath' && parts[2] === 'exit' && method === 'POST') {
    const run = await db.collection('funMathRuns').findOne({ id: parts[1] })
    if (!run) return json({ error: 'Run not found' }, 404)
    const kid = await kidsCol.findOne({ id: run.kidId, userId: parent.id })
    if (!kid) return unauthorized()
    if (run.status === 'in_progress') await db.collection('funMathRuns').updateOne({ id: run.id }, { $set: { status: 'exited' } })
    return json({ ok: true })
  }

  // ---- V1.6 Phase 9: Order and Shapes is now SERVER CHECKED ----  POST /api/kids/:id/ordershapes { date }
  //      Creates an orderShapesRuns record; questions are returned WITHOUT correctAnswer.
  if (parts[0] === 'kids' && parts[2] === 'ordershapes' && method === 'POST') {
    const kid = await kidsCol.findOne({ id: parts[1], userId: parent.id })
    if (!kid) return json({ error: 'Kid not found' }, 404)
    const date = (body.date || ymd(new Date())).toString()
    const all = await db.collection('orderShapesBank').find({ grade: kid.grade }).toArray()
    if (all.length < OS_RUN_SIZE) return json({ error: 'Order and Shapes bank not ready.' }, 503)
    const picked = shuffle([...all]).slice(0, OS_RUN_SIZE).sort((a, b) => (a.difficultyTier || 3) - (b.difficultyTier || 3))
    const run = {
      id: uuidv4(), kidId: kid.id, date, status: 'in_progress',
      questions: picked.map((q) => ({ id: q.id, attempts: 0, firstTryCorrect: false, correct: false })),
      firstTry: false, createdAt: new Date(),
    }
    await db.collection('orderShapesRuns').insertOne(run)
    const questions = picked.map((q) => {
      // make sure the right answer is always one of the choices (defends against bank drift), then strip it
      let options = Array.isArray(q.options) && q.options.length ? [...q.options] : null
      if (options && !options.some((o) => String(o).trim() === String(q.correctAnswer).trim())) options[options.length - 1] = q.correctAnswer
      return { id: q.id, strand: q.strand, questionType: q.questionType, prompt: q.prompt, displayData: q.displayData || {}, options }
    })
    return json({
      run: { id: run.id, total: questions.length },
      questions,
      starsAlreadyEarnedToday: (await funStarInfo(db, kid.id)).osStarDates.has(date),
    })
  }

  // ---- answer an Order and Shapes question ----  POST /api/ordershapes/:id/answer { questionId, answer }
  if (parts[0] === 'ordershapes' && parts[2] === 'answer' && method === 'POST') {
    const osCol = db.collection('orderShapesRuns')
    const run = await osCol.findOne({ id: parts[1] })
    if (!run) return json({ error: 'Run not found' }, 404)
    const kid = await kidsCol.findOne({ id: run.kidId, userId: parent.id })
    if (!kid) return unauthorized()
    if (run.status !== 'in_progress') return json({ error: 'Run already finished.' }, 400)
    const q = run.questions.find((x) => x.id === body.questionId)
    if (!q) return json({ error: 'Question not found' }, 400)
    if (body.answer === undefined || body.answer === null || String(body.answer).trim() === '') return json({ error: 'Answer required.' }, 400)
    const item = await db.collection('orderShapesBank').findOne({ id: q.id })
    if (!item) return json({ error: 'Question not found' }, 400)
    if (q.correct) return json({ correct: true, alreadyAnswered: true, runComplete: false })
    const correct = String(body.answer).trim().slice(0, 100) === String(item.correctAnswer).trim()
    q.attempts = (q.attempts || 0) + 1
    if (correct) { q.correct = true; if (q.attempts === 1) q.firstTryCorrect = true }
    const allCorrect = run.questions.every((x) => x.correct)
    const correctCount = run.questions.filter((x) => x.correct).length
    if (allCorrect) {
      const firstTry = run.questions.every((x) => x.firstTryCorrect === true)
      const alreadyEarned = (await funStarInfo(db, kid.id)).osStarDates.has(run.date)
      await osCol.updateOne({ id: run.id }, { $set: { questions: run.questions, status: 'completed', firstTry, completedAt: new Date() } })
      const stats = await kidStats(db, kid, run.date)
      return json({
        correct: true, runComplete: true, correctCount, perfect: firstTry,
        starsEarned: firstTry && !alreadyEarned ? FUN_STARS : 0, starsAlreadyEarnedToday: alreadyEarned,
        totalStars: stats.totalStars, starsToday: stats.todayStars,
      })
    }
    await osCol.updateOne({ id: run.id }, { $set: { questions: run.questions } })
    return json({ correct, correctCount, total: run.questions.length, runComplete: false })
  }

  // ---- exit an Order and Shapes run ----  POST /api/ordershapes/:id/exit
  if (parts[0] === 'ordershapes' && parts[2] === 'exit' && method === 'POST') {
    const osCol = db.collection('orderShapesRuns')
    const run = await osCol.findOne({ id: parts[1] })
    if (!run) return json({ error: 'Run not found' }, 404)
    const kid = await kidsCol.findOne({ id: run.kidId, userId: parent.id })
    if (!kid) return unauthorized()
    if (run.status === 'in_progress') await osCol.updateOne({ id: run.id }, { $set: { status: 'exited' } })
    return json({ ok: true })
  }

  return json({ error: 'Not found' }, 404)
}

// ----------------------------- method exports --------------------------------
export async function GET(req) { try { return await route(req, 'GET') } catch (e) { console.error(e); return json({ error: 'Server error' }, 500) } }
export async function POST(req) { try { return await route(req, 'POST') } catch (e) { console.error(e); return json({ error: 'Server error' }, 500) } }
export async function PUT(req) { try { return await route(req, 'PUT') } catch (e) { console.error(e); return json({ error: 'Server error' }, 500) } }
export async function DELETE(req) { try { return await route(req, 'DELETE') } catch (e) { console.error(e); return json({ error: 'Server error' }, 500) } }
export async function OPTIONS() { return new NextResponse(null, { status: 204 }) }
