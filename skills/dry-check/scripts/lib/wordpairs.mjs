import { loc } from "./io.mjs";

export const WORD_PARAMS = { maxDf: 30, minScore: 0.25, repeatChars: 12 };

const PY_SPACE = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const WORD = /[A-Za-z_$][\p{L}\p{N}_$]{3,}|\p{Nd}{2,}/gu;
const STRING = /(["'`])((?:\\[^\n]|(?!\1)[^\n]){4,80})\1/gu;
const REGEX = new RegExp(`(?<=[(,=:!&|?${PY_SPACE}])/(?![*/])((?:\\\\[^\\n]|\\[[^\\]\\n]*\\]|[^/\\\\\\n\\[]){4,80})/[a-z]*`, "gu");
const SPACES = new RegExp(`[${PY_SPACE}]+`, "gu");

export function pyRound(x, digits) {
  const exact = Math.abs(x).toFixed(100);
  const dot = exact.indexOf(".");
  const rest = exact.slice(dot + 1 + digits);
  if (!/^50*$/.test(rest)) return Number(x.toFixed(digits));
  const kept = exact.slice(0, dot + 1 + digits);
  const last = Number(kept[kept.length - 1]);
  const down = Number(kept);
  const up = Number((down + 10 ** -digits).toFixed(digits));
  return Math.sign(x) * (last % 2 === 0 ? down : up);
}

const idLess = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

export function wordPairs(units, params = WORD_PARAMS) {
  const { maxDf, minScore, repeatChars } = params;
  const where = new Map(units.map((u) => [u.id, loc(u.file, u.start, u.end)]));
  const tok = new Map();
  const norm = new Map();
  let repeated = 0;
  for (const u of units) {
    const strings = [...u.text.matchAll(STRING)].map((m) => m[2]);
    const t = new Set(u.text.match(WORD) ?? []);
    for (const s of strings) t.add(`s:${s}`);
    for (const m of u.text.matchAll(REGEX)) t.add(`r:${m[1]}`);
    tok.set(u.id, t);
    const k = u.text.replace(SPACES, "");
    if (!norm.has(k)) norm.set(k, []);
    norm.get(k).push(u.id);
    const counts = new Map();
    for (const s of strings) counts.set(s, (counts.get(s) ?? 0) + 1);
    if ([...counts].some(([s, n]) => n >= 2 && [...s].length >= repeatChars)) repeated++;
  }
  const holders = new Map();
  for (const [id, s] of tok) for (const w of s) {
    if (!holders.has(w)) holders.set(w, []);
    holders.get(w).push(id);
  }
  const score = new Map();
  const bump = (x, y, v) => {
    const k = `${x}|${y}`;
    const r = score.get(k);
    if (r) r.s += v;
    else score.set(k, { x, y, s: v });
  };
  for (const h0 of holders.values()) {
    if (h0.length < 2 || h0.length > maxDf) continue;
    const h = [...h0].sort(idLess);
    const weight = 1 / (h.length - 1);
    for (let i = 0; i < h.length; i++) for (let j = i + 1; j < h.length; j++) bump(h[i], h[j], weight);
  }
  let identical = 0;
  for (const ids0 of norm.values()) {
    const ids = [...ids0].sort(idLess);
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) { identical++; bump(ids[i], ids[j], 100); }
  }
  const order = [...score.values()].filter((r) => r.s >= minScore).sort((p, q) => q.s - p.s || idLess(p.x, q.x) || idLess(p.y, q.y));
  return {
    summary: { max_df: maxDf, min_score: minScore, identical_text_pairs: identical, units_with_a_repeated_string: repeated, pairs: order.length },
    pairs: order.map((r) => ({ p: pyRound(r.s, 3), a: where.get(r.x), b: where.get(r.y) })),
  };
}
