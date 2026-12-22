// V1.6 Phase 8 acceptance check: 200 problems per tile x grade x step; independent re-check.
import { MENTAL_TILES, genTilePage, genPuzzlePage, PUZZLE_KINDS } from './lib/mentalMath.js'
// independent BODMAS evaluator (shunting-yard) over the displayed text
function evalText(t) {
  const toks = t.replace(/,/g, '').replace(/(\d+)²/g, '($1*$1)').replace(/(\d+)³/g, '($1*$1*$1)').replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-').match(/\d+|[-+*/()]/g)
  const out = [], ops = [], P = { '+': 1, '-': 1, '*': 2, '/': 2 }; let bad = false
  const apply = () => { const o = ops.pop(), b = out.pop(), a = out.pop(); let v = o === '+' ? a + b : o === '-' ? a - b : o === '*' ? a * b : a / b; if (v < 0 || !Number.isInteger(v)) bad = true; out.push(v) }
  for (const k of toks) {
    if (/\d/.test(k)) out.push(Number(k))
    else if (k === '(') ops.push(k)
    else if (k === ')') { while (ops[ops.length - 1] !== '(') apply(); ops.pop() }
    else { while (ops.length && ops[ops.length - 1] !== '(' && P[ops[ops.length - 1]] >= P[k]) apply(); ops.push(k) }
  }
  while (ops.length) apply()
  return bad ? null : out[0]
}
let fails = 0, total = 0
const bump = (msg) => { fails++; if (!globalThis.seenK) globalThis.seenK = new Set(); const k = msg.split(" ").slice(0,3).join(" "); if (!globalThis.seenK.has(k)) { globalThis.seenK.add(k); console.log("FAIL", msg) } }
for (let g = 1; g <= 5; g++) for (let s = 0; s <= 4; s++) {
  for (const t of MENTAL_TILES.filter((x) => g >= x.minGrade)) {
    let items = []
    for (let p = 0; p < 20; p++) { const pg = genTilePage(t.key, g, s, 10); if (pg.length !== 10) bump(`${t.key} g${g} s${s} page size ${pg.length}`); if (new Set(pg.map((x) => x.prompt)).size !== pg.length) bump(`${t.key} dup in page`); items = items.concat(pg) }
    for (const it of items) {
      total++
      if (it.answerType === 'number' && (!Number.isInteger(it.answer) || it.answer < 0)) bump(`${t.key} g${g} s${s} bad answer ${it.prompt} -> ${it.answer}`)
      if (it.answerType === 'choice' && !it.options.includes(it.answer)) bump(`${t.key} choice not in options ${it.prompt}`)
      const m = it.prompt.match(/^(.*) = \?$/)
      if (m && !m[1].includes('?') && /[+−×÷]/.test(m[1])) { const v = evalText(m[1]); if (v !== it.answer) bump(`${t.key} g${g} s${s} BODMAS mismatch ${it.prompt} -> ${it.answer} vs ${v}`) }
      if (t.key === 'compare') { const [l, r] = it.prompt.split('◯').map((x) => x.trim()); const a = evalText(l), b = evalText(r); const exp = a > b ? '>' : a < b ? '<' : '='; if (a === null || b === null || exp !== it.answer) bump(`compare mismatch ${it.prompt}`) }
    }
  }
  let pz = []
  for (let p = 0; p < 20; p++) { const pg = genPuzzlePage(g, s, 10); if (pg.length !== 10) bump(`puzzle g${g} s${s} page ${pg.length}`); if (new Set(pg.map((x) => x.prompt + JSON.stringify(x.visual))).size !== pg.length) bump('puzzle dup'); pz = pz.concat(pg) }
  for (const it of pz) { total++; if (!Number.isInteger(it.answer) || it.answer < 0) bump(`puzzle ${it.kind} bad ${it.prompt} ${it.answer}`) ; if (it.visual?.type === 'pyramid') { const r = it.visual.rows; for (let i = 0; i < r.length - 1; i++) for (let j = 0; j < r[i].length; j++) { const v = r[i][j] ?? it.answer, a = r[i + 1][j] ?? it.answer, b = r[i + 1][j + 1] ?? it.answer; if (v !== a + b) bump('pyramid inconsistent') } } }
}
console.log(`checked ${total} items, failures: ${fails}`)
