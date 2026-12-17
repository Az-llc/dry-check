import { loc } from "./io.mjs";

export const SCRIPT_LISTS = ["A_alone", "B_alone", "C_lookup"];
export const TOP_PAIRS = 2000;

const side = (x) => [x.file, x.start, x.end];
const cmpSide = (x, y) => (x[0] !== y[0] ? (x[0] < y[0] ? -1 : 1) : x[1] - y[1] || x[2] - y[2]);
const pairSides = (p) => [side(p.a), side(p.b)].sort(cmpSide);
const pairId = (p) => JSON.stringify(pairSides(p));

function indexRanks(lists) {
  const ranks = new Map();
  for (const [n, rows] of lists) for (const p of rows) {
    const k = pairId(p);
    if (!ranks.has(k)) ranks.set(k, new Map());
    const d = ranks.get(k);
    d.set(n, Math.min(d.get(n) ?? 1e9, p.rank));
  }
  return ranks;
}

export function loadRanks(listsObj, names = SCRIPT_LISTS) {
  const lists = names.map((n) => [n, listsObj[n]]);
  const old = indexRanks(lists);
  const bScore = new Map((listsObj.B_alone ?? []).map((p) => [pairId(p), p.score]));
  const fresh = new Map();
  for (const [n, rows] of lists) {
    const tieVal = n === "C_lookup" ? (p) => `${p.score}|${bScore.get(pairId(p))}` : (p) => `${p.score}`;
    let runStart = 0, prev;
    const keyed = rows.map((p, i) => {
      const v = tieVal(p);
      if (i === 0 || v !== prev) { runStart = i; prev = v; }
      const k = pairId(p);
      let other = Infinity;
      for (const [m, r] of old.get(k)) if (m !== n) other = Math.min(other, r);
      return [runStart, other, p.rank, k];
    });
    keyed.sort((x, y) => x[0] - y[0] || (x[1] === y[1] ? 0 : x[1] < y[1] ? -1 : 1) || x[2] - y[2]);
    keyed.forEach(([, , , k], r) => {
      if (!fresh.has(k)) fresh.set(k, new Map());
      const d = fresh.get(k);
      d.set(n, Math.min(d.get(n) ?? 1e9, r + 1));
    });
  }
  return new Map([...old.keys()].map((k) => [k, fresh.get(k)]));
}

export function topPairs(ranks, n = TOP_PAIRS) {
  const best = (k) => Math.min(...ranks.get(k).values());
  return [...ranks.keys()].sort((x, y) => best(x) - best(y)).slice(0, n).map((k, i) => {
    const [a, b] = JSON.parse(k);
    return { rank: i + 1, a: loc(...a), b: loc(...b), lists: Object.fromEntries(ranks.get(k)) };
  });
}
