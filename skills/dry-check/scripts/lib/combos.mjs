import { loc } from "./io.mjs";

export const COMBO_PARAMS = { aMaxGroup: 30, cTop: 10, cSameTop: 2 };

const cmpTuple = (x, y) => {
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return x.length - y.length;
};

export function comboLists(units, astGroupList, words, params = COMBO_PARAMS) {
  const { aMaxGroup, cTop, cSameTop } = params;
  const index = new Map(units.map((u, i) => [loc(u.file, u.start, u.end), i]));
  const fileOf = units.map((u) => u.file);
  const byFile = new Map();
  units.forEach((u, i) => {
    if (!byFile.has(u.file)) byFile.set(u.file, []);
    byFile.get(u.file).push([u.start, u.end, i]);
  });
  for (const l of byFile.values()) l.sort(cmpTuple);
  const overlapping = (file, lo, hi) => {
    const l = byFile.get(file);
    if (!l) return [];
    let a = 0, b = l.length;
    while (a < b) { const m = (a + b) >> 1; if (l[m][0] <= hi) a = m + 1; else b = m; }
    const out = [];
    for (let k = 0; k < a; k++) if (l[k][1] >= lo) out.push(l[k][2]);
    return out;
  };
  const key = (i, j) => (i < j ? `${i},${j}` : `${j},${i}`);
  const parse = (k) => k.split(",").map(Number);
  const cross = (k) => { const [i, j] = parse(k); return fileOf[i] !== fileOf[j]; };

  const aScore = new Map();
  for (const [, g] of astGroupList) {
    if (g.length > aMaxGroup) continue;
    const us = [...new Set(g.flatMap((o) => overlapping(o.file, o.start, o.end)))].sort((x, y) => x - y);
    for (let x = 0; x < us.length; x++) for (let y = x + 1; y < us.length; y++) {
      const k = key(us[x], us[y]);
      aScore.set(k, Math.min(aScore.get(k) ?? 1e9, g.length));
    }
  }

  const bScore = new Map();
  for (const r of words) {
    const i = index.get(r.a), j = index.get(r.b);
    if (i !== j) bScore.set(key(i, j), r.p);
  }
  const partnersCross = new Map(), partnersSame = new Map();
  const addPartner = (m, x, s, y) => { if (!m.has(x)) m.set(x, []); m.get(x).push([s, y]); };
  for (const [k, s] of bScore) {
    const [i, j] = parse(k);
    const m = cross(k) ? partnersCross : partnersSame;
    addPartner(m, i, s, j);
    addPartner(m, j, s, i);
  }
  const topRanks = (partners, top) => {
    const out = new Map();
    for (const [x, l] of partners) {
      l.sort((p, q) => q[0] - p[0] || p[1] - q[1]);
      l.slice(0, top).forEach(([, y], r) => {
        const k = key(x, y);
        out.set(k, Math.min(out.get(k) ?? 1e9, r + 1));
      });
    }
    return out;
  };
  const cRank = new Map([...topRanks(partnersCross, cTop), ...topRanks(partnersSame, cSameTop)]);

  const byIdx = (p, q) => cmpTuple(parse(p), parse(q));
  const ref = (i) => ({ file: units[i].file, start: units[i].start, end: units[i].end, func: units[i].name });
  const rows = (order, score) => order.map((k, r) => { const [i, j] = parse(k); return { rank: r + 1, score: score.get(k), a: ref(i), b: ref(j) }; });
  return {
    A_alone: rows([...aScore.keys()].sort((p, q) => aScore.get(p) - aScore.get(q) || byIdx(p, q)), aScore),
    B_alone: rows([...bScore.keys()].sort((p, q) => bScore.get(q) - bScore.get(p) || byIdx(p, q)), bScore),
    C_lookup: rows([...cRank.keys()].sort((p, q) => cRank.get(p) - cRank.get(q) || bScore.get(q) - bScore.get(p) || byIdx(p, q)), cRank),
  };
}
