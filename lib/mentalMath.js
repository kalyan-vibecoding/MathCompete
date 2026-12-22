// MathCompete V1.6 Phase 8: Mental math, BODMAS and Brain Puzzles generators.
// Client-side only, unscored, nothing stored. Pure functions (no React) so they can be
// stress-tested in Node. Every item: whole-number answer (or a single choice), no negative
// intermediate results, one unambiguous answer, never above the grade's cap.
//
// Difficulty = grade (content table) + difficultyStep 0..4 (how hard inside the grade).
//
// Item shape: { id, kind, prompt, answerType: 'number' | 'choice', answer, options?, visual? }
//   - 'number': answer is a non-negative integer, typed on the number pad
//   - 'choice': answer is the exact option string the kid must tap

const ri = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a
const pick = (arr) => arr[ri(0, arr.length - 1)]
const clampStep = (s) => Math.max(0, Math.min(4, Number(s) || 0))
const clampGrade = (g) => Math.max(1, Math.min(5, Number(g) || 1))
// grow a range from `base` (step 0) to `top` (step 4), about 25% of the gap per step
const grow = (base, top, step) => Math.round(base + (top - base) * (clampStep(step) / 4))
const uid = () => Math.random().toString(36).slice(2, 9)

// ---------------------------------------------------------------- caps (per grade)
// opMax: biggest +/- operand at step 0 -> step 4.  facMax: biggest × factor.  cap: biggest result
// or intermediate value allowed anywhere in the grade.
export const CAPS = {
  1: { opMin: 1, opBase: 5, opTop: 10, facBase: 0, facTop: 0, cap: 40 },
  2: { opMin: 1, opBase: 10, opTop: 40, facBase: 5, facTop: 10, cap: 100 },
  3: { opMin: 2, opBase: 12, opTop: 50, facBase: 6, facTop: 10, cap: 200 },
  4: { opMin: 2, opBase: 20, opTop: 100, facBase: 9, facTop: 12, cap: 1000 },
  5: { opMin: 2, opBase: 30, opTop: 200, facBase: 10, facTop: 15, cap: 5000 },
}

// ---------------------------------------------------------------- expression trees
const PREC = { '+': 1, '−': 1, '×': 2, '÷': 2 }
function evalNode(n) {
  if (n.leaf) return n.v
  const a = evalNode(n.l), b = evalNode(n.r)
  if (a === null || b === null) return null
  let v
  if (n.op === '+') v = a + b
  else if (n.op === '−') v = a - b
  else if (n.op === '×') v = a * b
  else { if (b === 0 || a % b !== 0) return null; v = a / b }
  if (v < 0 || !Number.isInteger(v)) return null
  n.val = v
  return v
}
function maxNode(n) { return n.leaf ? n.v : Math.max(n.val || 0, maxNode(n.l), maxNode(n.r)) }
function printNode(n, parentPrec = 0, isRight = false, parentOp = null) {
  if (n.leaf) return n.txt || String(n.v)
  const p = PREC[n.op]
  const inner = `${printNode(n.l, p, false, n.op)} ${n.op} ${printNode(n.r, p, true, n.op)}`
  const need = n.forceBr || p < parentPrec || (p === parentPrec && isRight && (parentOp === '−' || parentOp === '÷'))
  return need ? `(${inner})` : inner
}
function bracketDepth(s) { let d = 0, m = 0; for (const c of s) { if (c === '(') { d++; m = Math.max(m, d) } else if (c === ')') d-- } return m }
function countOps(n) { return n.leaf ? 0 : 1 + countOps(n.l) + countOps(n.r) }

// random binary tree with `nOps` operators
function buildTree(nOps, ops, leafFn) {
  if (nOps === 0) return leafFn()
  const leftOps = ri(0, nOps - 1)
  const op = pick(ops)
  const node = { op, l: buildTree(leftOps, ops, leafFn), r: buildTree(nOps - 1 - leftOps, ops, leafFn) }
  // friendly division: if both sides are plain numbers, make the left a multiple of the right
  if (op === '÷' && node.l.leaf && node.r.leaf && !node.l.txt && !node.r.txt) {
    const d = Math.max(2, Math.min(node.r.v, 12)); node.r = { leaf: true, v: d }
    node.l = { leaf: true, v: d * ri(1, 10) }
  }
  // multiplication with small factors keeps numbers in range
  return node
}

// Expression spec by grade + step (PRD section 5 step table), tuned to each grade's content.
function exprSpec(grade, step) {
  const s = clampStep(step)
  const C = CAPS[grade]
  const opMax = grow(C.opBase, C.opTop, s)
  const facMax = grow(C.facBase, C.facTop, s)
  if (grade === 1) return { nOps: s <= 1 ? 2 : 3, ops: s === 0 ? ['+'] : ['+', '−'], brackets: 0, opMax, facMax, cap: C.cap, pow: false }
  if (grade === 2) return { nOps: [2, 3, 3, 4, 4][s], ops: ['+', '−'], brackets: s >= 2 ? 1 : 0, opMax, facMax, cap: C.cap, pow: false }
  if (grade === 3) return { nOps: [2, 2, 3, 3, 4][s], ops: ['+', '−', '×', '÷'], needMulDiv: true, brackets: s >= 2 ? 1 : 0, opMax, facMax, cap: C.cap, pow: false }
  if (grade === 4) return { nOps: [2, 3, 3, 4, 5][s], ops: ['+', '−', '×', '÷'], needMulDiv: true, brackets: s >= 4 ? 2 : s >= 2 ? 1 : 0, opMax, facMax, cap: C.cap, pow: false }
  return { nOps: [2, 3, 3, 4, 5][s], ops: ['+', '−', '×', '÷'], needMulDiv: true, brackets: s >= 3 ? 2 : s >= 1 ? 1 : 0, opMax, facMax, cap: C.cap, pow: s >= 1 || Math.random() < 0.5 }
}

export function genExpression(grade, step, spec) {
  const g = clampGrade(grade)
  const sp = spec || exprSpec(g, step)
  for (let tries = 0; tries < 4000; tries++) {
    const leafFn = () => {
      if (sp.pow && Math.random() < 0.18) { const b = ri(2, sp.opMax >= 100 ? 9 : 6); const e = b <= 5 && Math.random() < 0.4 ? 3 : 2; return { leaf: true, v: b ** e, txt: `${b}${e === 2 ? '²' : '³'}` } }
      return { leaf: true, v: ri(CAPS[g].opMin, sp.opMax) }
    }
    const t = buildTree(sp.nOps, sp.ops, leafFn)
    // keep × factors small: any × node whose children are both leaves gets factor-sized numbers
    const fix = (n) => {
      if (n.leaf) return
      fix(n.l); fix(n.r)
      if (n.op === '×' && sp.facMax > 0) {
        if (n.l.leaf && !n.l.txt && n.l.v > sp.facMax) n.l = { leaf: true, v: ri(2, sp.facMax) }
        if (n.r.leaf && !n.r.txt && n.r.v > sp.facMax) n.r = { leaf: true, v: ri(2, sp.facMax) }
      }
    }
    fix(t)
    const v = evalNode(t)
    if (v === null || v > sp.cap || maxNode(t) > sp.cap) continue
    const txt = printNode(t)
    if (sp.needMulDiv && !/[×÷]/.test(txt)) continue
    if (sp.needMulDiv && !/[+−]/.test(txt) && sp.nOps >= 2) continue // mix of signs (BODMAS matters)
    if (sp.brackets && bracketDepth(txt) < sp.brackets) continue
    if (!sp.brackets && txt.includes('(')) continue
    return { display: txt, answer: v }
  }
  return null
}

// ---------------------------------------------------------------- tiles
function grade1Mental(step) {
  const s = clampStep(step)
  const kind = pick(['chain', 'chain', 'missing', 'maketen'])
  if (kind === 'missing') {
    const max = grow(9, 20, s)
    const total = ri(3, max); const a = ri(1, total - 1); const b = total - a
    return Math.random() < 0.5 ? { prompt: `? + ${b} = ${total}`, answer: a } : { prompt: `${a} + ? = ${total}`, answer: b }
  }
  if (kind === 'maketen') {
    const ten = s >= 3 ? pick([10, 20]) : 10
    const a = ri(1, ten - 1)
    return { prompt: `${a} + ? = ${ten}`, answer: ten - a }
  }
  const e = genExpression(1, s)
  return e && { prompt: `${e.display} = ?`, answer: e.answer }
}
function grade2Mental(step) {
  const s = clampStep(step)
  const kind = pick(['chain', 'chain', 'doubles'])
  if (kind === 'doubles') return doubleHalf(2, s)
  const e = genExpression(2, s)
  return e && { prompt: `${e.display} = ?`, answer: e.answer }
}
function grade4Operator(step) {
  // fill in the operator: exactly one of + − × ÷ makes it true
  const s = clampStep(step)
  for (let i = 0; i < 300; i++) {
    const a = ri(2, grow(12, 60, s)), b = ri(2, grow(9, 12, s))
    const res = { '+': a + b, '−': a - b, '×': a * b, '÷': a % b === 0 ? a / b : null }
    const op = pick(['+', '−', '×', '÷'])
    const target = res[op]
    if (target === null || target < 0 || target > CAPS[4].cap) continue
    const matches = Object.values(res).filter((v) => v === target).length
    if (matches !== 1) continue
    return { prompt: `${a} ◯ ${b} = ${target}. Which sign goes in the circle?`, answerType: 'choice', options: ['+', '−', '×', '÷'], answer: op }
  }
  return null
}
function genMental(grade, step) {
  const g = clampGrade(grade)
  if (g === 1) return grade1Mental(step)
  if (g === 2) return grade2Mental(step)
  if (g === 4 && Math.random() < 0.25) return grade4Operator(step)
  const e = genExpression(g, step)
  return e && { prompt: `${e.display} = ?`, answer: e.answer }
}

const DH_TOP = { 1: [10, 20], 2: [15, 50], 3: [25, 100], 4: [100, 500], 5: [250, 1000] }
function doubleHalf(grade, step) {
  const [b, t] = DH_TOP[clampGrade(grade)]
  const n = ri(2, grow(b, t, step))
  return Math.random() < 0.5 ? { prompt: `Double ${n} = ?`, answer: n * 2 } : { prompt: `Half of ${n * 2} = ?`, answer: n }
}
function nearDouble(grade, step) {
  const [b, t] = DH_TOP[clampGrade(grade)]
  const n = ri(2, grow(b, t, step))
  const d = clampStep(step) >= 3 ? pick([1, 2]) : 1
  return Math.random() < 0.5 ? { prompt: `${n} + ${n + d} = ?`, answer: 2 * n + d, hint: `Double ${n}, then add ${d}` } : { prompt: `${n + d} + ${n} = ?`, answer: 2 * n + d }
}
function times10(grade, step) {
  const g = clampGrade(grade); const s = clampStep(step)
  const mults = g >= 5 ? [10, 100, 1000] : g >= 4 ? [10, 100, 1000] : [10, 100]
  const m = pick(mults.slice(0, s >= 2 ? mults.length : Math.min(2, mults.length)))
  const nMax = grow(g >= 4 ? 20 : 9, g >= 5 ? 500 : g >= 4 ? 99 : 50, s)
  const n = ri(2, nMax)
  if (Math.random() < 0.5 || n * m > 500000) return { prompt: `${n} × ${m} = ?`, answer: n * m }
  return { prompt: `${(n * m).toLocaleString('en-US')} ÷ ${m} = ?`, answer: n }
}
function roundNear(n, to) { return Math.round(n / to) * to }
function rounding(grade, step) {
  const g = clampGrade(grade); const s = clampStep(step)
  const tos = { 1: [10], 2: [10], 3: [10, 100], 4: [100, 1000], 5: [1000, 10000] }[g]
  const top = { 1: [30, 99], 2: [99, 999], 3: [999, 999], 4: [9999, 99999], 5: [99999, 999999] }[g]
  for (let i = 0; i < 200; i++) {
    const to = pick(tos)
    const n = ri(to + 1, grow(top[0], top[1], s))
    const r = n % to
    if (r === 0 || r * 2 === to) continue // never exactly halfway: one clear answer
    if (s >= 2 && g >= 2 && Math.random() < 0.4) {
      const m = ri(to + 1, grow(top[0], top[1], s)); const rm = m % to
      if (rm === 0 || rm * 2 === to) continue
      return { prompt: `Estimate ${n} + ${m} by rounding each number to the nearest ${to}.`, answer: roundNear(n, to) + roundNear(m, to) }
    }
    return { prompt: `Round ${n.toLocaleString('en-US')} to the nearest ${to.toLocaleString('en-US')}.`, answer: roundNear(n, to) }
  }
  return null
}
function skipCount(grade, step) {
  const g = clampGrade(grade); const s = clampStep(step)
  const bys = { 1: [2, 5, 10], 2: [2, 3, 4, 5, 10], 3: [2, 3, 4, 5, 6, 7, 8, 9, 10], 4: [3, 4, 6, 7, 8, 9, 11, 12, 15], 5: [6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20] }[g]
  const by = pick(bys)
  const len = s >= 3 ? 6 : 5
  const start = by * ri(0, grow(5, 10, s))
  const seq = Array.from({ length: len }, (_, i) => start + by * i)
  if (seq[len - 1] > Math.max(CAPS[g].cap, 200)) return null
  const hole = s === 0 ? len - 1 : ri(1, len - 1)
  const shown = seq.map((v, i) => (i === hole ? '?' : String(v)))
  return { prompt: `Count by ${by}s: ${shown.join(', ')}`, answer: seq[hole] }
}
function compareExpr(grade, step) {
  const g = clampGrade(grade)
  const sp0 = exprSpec(g, Math.max(0, clampStep(step) - 1))
  const sp = { ...sp0, nOps: Math.max(1, Math.min(sp0.nOps, 3)), brackets: 0 }
  for (let i = 0; i < 200; i++) {
    const a = genExpression(g, step, sp), b = Math.random() < 0.35 ? { display: String(ri(1, Math.min(CAPS[g].cap, 60))), answer: null } : genExpression(g, step, sp)
    if (!a || !b) continue
    if (b.answer === null) b.answer = Number(b.display)
    if (a.display === b.display) continue
    const ans = a.answer > b.answer ? '>' : a.answer < b.answer ? '<' : '='
    return { prompt: `${a.display}  ◯  ${b.display}`, sub: 'Which sign goes in the circle?', answerType: 'choice', options: ['<', '=', '>'], answer: ans }
  }
  return null
}

export const MENTAL_TILES = [
  { key: 'mental', label: 'Mental Math', minGrade: 1, gen: genMental },
  { key: 'doubles', label: 'Doubles & Halves', minGrade: 1, gen: doubleHalf },
  { key: 'neardoubles', label: 'Near Doubles', minGrade: 1, gen: nearDouble },
  { key: 'times10', label: '× and ÷ by 10, 100', minGrade: 3, gen: times10 },
  { key: 'rounding', label: 'Rounding', minGrade: 1, gen: rounding },
  { key: 'skip', label: 'Skip Counting', minGrade: 1, gen: skipCount },
  { key: 'compare', label: 'Compare', minGrade: 1, gen: compareExpr },
]
export function tilesForGrade(grade) { return MENTAL_TILES.filter((t) => clampGrade(grade) >= t.minGrade) }

// ---------------------------------------------------------------- brain puzzles
function balancePuzzle(grade, step) {
  const g = clampGrade(grade); const s = clampStep(step)
  const max = grow(CAPS[g].opBase, CAPS[g].opTop, s)
  if (g >= 3 && Math.random() < 0.5) {
    const fm = grow(CAPS[g].facBase, CAPS[g].facTop, s)
    const a = ri(2, fm), x = ri(2, fm), c = ri(2, fm)
    const prod = a * x
    if (prod % c !== 0 || prod / c < 2) return null
    return { prompt: `Make both sides equal:  ${a} × ? = ${c} × ${prod / c}`, answer: x }
  }
  const a = ri(1, max), b = ri(1, max), c = ri(1, Math.min(max, a + b))
  const x = a + b - c
  if (x < 0) return null
  return Math.random() < 0.5 ? { prompt: `Make both sides equal:  ${a} + ${b} = ${c} + ?`, answer: x } : { prompt: `Make both sides equal:  ${c} + ? = ${a} + ${b}`, answer: x }
}
function pyramidPuzzle(grade, step) {
  const g = clampGrade(grade); const s = clampStep(step)
  const base = g <= 1 ? 3 : s >= 3 ? 5 : s >= 1 ? 4 : 3
  const nb = Math.min(base, g === 1 ? 3 : g === 2 ? 4 : 5)
  const bmax = Math.max(2, Math.round(grow(CAPS[g].opBase, CAPS[g].opTop, s) / (nb >= 4 ? 3 : 2)))
  const bottom = Array.from({ length: nb }, () => ri(1, bmax))
  const rows = [bottom]
  while (rows[0].length > 1) { const r = rows[0]; rows.unshift(r.slice(1).map((v, i) => r[i] + v)) }
  if (rows[0][0] > CAPS[g].cap) return null
  // step 0: find the top. Higher steps: a hidden block in the middle or bottom (needs subtraction)
  let ri_ = 0, ci = 0
  if (s >= 1) { ri_ = ri(1, rows.length - 1); ci = ri(0, rows[ri_].length - 1) }
  const answer = rows[ri_][ci]
  // when a bottom/middle block is hidden, keep the top and its neighbours so it is solvable uniquely
  const grid = rows.map((r, i) => r.map((v, j) => (i === ri_ && j === ci ? null : v)))
  if (s >= 1) {
    // hide nothing else; puzzle is solvable because the block above it and its sibling are visible
    const above = ri_ - 1
    if (above < 0) return null
  }
  return { prompt: 'Each block is the sum of the two blocks under it. What number is missing?', answer, visual: { type: 'pyramid', rows: grid } }
}
function patternPuzzle(grade, step) {
  const g = clampGrade(grade); const s = clampStep(step)
  const len = s >= 1 ? 6 : 5
  let seq
  if (s >= 2 && Math.random() < 0.5) {
    // two-step pattern: +a, +b alternating
    const a = ri(1, g + 2), b = ri(1, g + 4); let v = ri(0, 10); seq = [v]
    for (let i = 1; i < len; i++) { v += i % 2 ? a : b; seq.push(v) }
  } else if (g >= 3 && s >= 1 && Math.random() < 0.4) {
    const m = pick([2, 3]); let v = ri(1, 4); seq = [v]
    for (let i = 1; i < len; i++) { v *= m; seq.push(v) }
  } else {
    const d = ri(1, grow(g + 1, g * 4, s)); const st = ri(0, grow(10, 40, s)); seq = Array.from({ length: len }, (_, i) => st + d * i)
  }
  if (seq[seq.length - 1] > Math.max(CAPS[g].cap, 100)) return null
  const hole = s >= 3 ? ri(1, len - 2) : len - 1
  return { prompt: `What number is missing?  ${seq.map((v, i) => (i === hole ? '?' : v)).join(', ')}`, answer: seq[hole] }
}
const RIDDLE_RANGE = { 1: [1, 20], 2: [1, 50], 3: [1, 100], 4: [1, 100], 5: [1, 200] }
function riddlePuzzle(grade, step) {
  const g = clampGrade(grade); const s = clampStep(step)
  const [lo, hi0] = RIDDLE_RANGE[g]
  const hi = grow(Math.min(hi0, 20), hi0, s)
  const target = ri(Math.max(lo, 2), hi)
  const clues = []
  let cands = Array.from({ length: hi + 20 }, (_, i) => i)
  const pool = [
    () => { const A = Math.max(0, target - ri(1, 6)), B = target + ri(1, 6); return [`I am between ${A} and ${B}.`, (n) => n > A && n < B] },
    () => (target % 2 === 0 ? ['I am even.', (n) => n % 2 === 0] : ['I am odd.', (n) => n % 2 === 1]),
    () => { const ks = [3, 4, 5, 10].filter((k) => target % k === 0); if (!ks.length) return null; const k = pick(ks); return [`I am a multiple of ${k}.`, (n) => n % k === 0] },
    () => { if (target < 10) return null; const t = Math.floor(target / 10) % 10; return [`My tens digit is ${t}.`, (n) => n >= 10 && Math.floor(n / 10) % 10 === t] },
    () => { const o = target % 10; return [`My ones digit is ${o}.`, (n) => n % 10 === o] },
    () => { const k = ri(2, 9); return [`If you add ${k} to me, you get ${target + k}.`, (n) => n + k === target + k] },
    () => { if (g < 2) return null; const ds = String(target).split('').reduce((a, c) => a + Number(c), 0); return [`My digits add up to ${ds}.`, (n) => String(n).split('').reduce((a, c) => a + Number(c), 0) === ds] },
  ]
  // the direct "add k" clue gives it away; only allow it at step 0 for grade 1
  // the 'between' clue always comes first, so the answer is unique among ALL whole numbers, not just a range
  const order = [pool[0], ...shuffleArr(pool.slice(1, s === 0 && g === 1 ? 6 : 5).concat(g >= 2 ? [pool[6]] : []))]
  for (const f of order) {
    if (cands.length === 1) break
    const c = f(); if (!c) continue
    const next = cands.filter(c[1]); if (!next.includes(target) || (next.length === cands.length && clues.length > 0)) continue
    cands = next; clues.push(c[0])
  }
  if (cands.length !== 1 || cands[0] !== target || clues.length < 2) return null
  return { prompt: `${clues.join(' ')} What number am I?`, answer: target }
}
function shuffleArr(a) { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = ri(0, i); [b[i], b[j]] = [b[j], b[i]] } return b }

export const PUZZLE_KINDS = [
  { key: 'balance', gen: balancePuzzle },
  { key: 'pyramid', gen: pyramidPuzzle },
  { key: 'pattern', gen: patternPuzzle },
  { key: 'riddle', gen: riddlePuzzle },
]

// ---------------------------------------------------------------- pages (10, no duplicates)
function normalize(raw, kind) {
  if (!raw) return null
  const answerType = raw.answerType || 'number'
  if (answerType === 'number' && (!Number.isInteger(raw.answer) || raw.answer < 0)) return null
  return { id: `${kind}-${uid()}`, kind, prompt: raw.prompt, sub: raw.sub || null, answerType, answer: raw.answer, options: raw.options || null, visual: raw.visual || null }
}
export function genTilePage(tileKey, grade, step, count = 10, prevPrompts = null) {
  const tile = MENTAL_TILES.find((t) => t.key === tileKey) || MENTAL_TILES[0]
  return fillPage(() => normalize(tile.gen(clampGrade(grade), clampStep(step)), tile.key), count, prevPrompts)
}
export function genPuzzlePage(grade, step, count = 10, prevPrompts = null) {
  let k = ri(0, PUZZLE_KINDS.length - 1)
  return fillPage(() => { const kind = PUZZLE_KINDS[k++ % PUZZLE_KINDS.length]; return normalize(kind.gen(clampGrade(grade), clampStep(step)), kind.key) }, count, prevPrompts)
}
function fillPage(make, count, prev) {
  const out = []; const seen = new Set()
  let g = 0
  while (out.length < count && g < 5000) {
    g++
    const it = make(); if (!it) continue
    if (seen.has(it.prompt) || (prev && g < 2500 && prev.has(it.prompt))) continue
    seen.add(it.prompt); out.push(it)
  }
  return out
}
