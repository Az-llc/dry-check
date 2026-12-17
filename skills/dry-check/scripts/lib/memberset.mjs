import { readFileSync } from "node:fs";
import { join } from "node:path";

export const MEMBERSET_MAX_GROUP = 10;

export function memberSets(ts, root, relFiles, MAX = MEMBERSET_MAX_GROUP) {
  const isMember = (n) => ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression);
  const sites = [];
  for (const file of relFiles) {
    const p = join(root, file);
    const sf = ts.createSourceFile(p, readFileSync(p, "utf8"), ts.ScriptTarget.Latest, true);
    const line = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    const add = (n, members) => { const set = [...new Set(members)].sort(); if (set.length >= 2) sites.push({ file, start: line(n.getStart(sf)), end: line(n.getEnd()), set }); };
    const flat = (n, o = []) => { if (ts.isParenthesizedExpression(n)) return flat(n.expression, o); if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.BarBarToken) { flat(n.left, o); flat(n.right, o); } else o.push(n); return o; };
    const isOr = (n) => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.BarBarToken;
    const visit = (n) => {
      if (isOr(n) && !(n.parent && (isOr(n.parent) || (ts.isParenthesizedExpression(n.parent) && isOr(n.parent.parent ?? {}))))) {
        const bySubject = new Map();
        for (const x of flat(n)) {
          if (!ts.isBinaryExpression(x) || ![ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken].includes(x.operatorToken.kind)) continue;
          const [m, s] = isMember(x.right) ? [x.right, x.left] : isMember(x.left) ? [x.left, x.right] : [null, null];
          if (!m) continue;
          const k = s.getText(sf);
          bySubject.set(k, [...(bySubject.get(k) ?? []), m.getText(sf)]);
        }
        for (const ms of bySubject.values()) add(n, ms);
      }
      const tested = (a) => ts.isPropertyAccessExpression(a.parent) && a.parent.expression === a && ["includes", "indexOf"].includes(a.parent.name.text) && ts.isCallExpression(a.parent.parent);
      if (ts.isArrayLiteralExpression(n) && n.elements.length >= 2 && n.elements.every(isMember) && tested(n)) add(n, n.elements.map((e) => e.getText(sf)));
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  const key = (s) => s.set.join("|");
  const within = (a, b) => a.set.every((m) => b.set.includes(m));
  const pairs = new Map();
  const bySet = new Map();
  for (const s of sites) bySet.set(key(s), [...(bySet.get(key(s)) ?? []), s]);
  for (const [k, group] of bySet) {
    const holders = sites.filter((t) => within(group[0], t));
    if (holders.length > MAX) continue;
    for (const a of group) for (const b of holders) {
      if (a === b || (a.file === b.file && a.start <= b.end && b.start <= a.end)) continue;
      const [x, y] = [`${a.file}:${a.start}-${a.end}`, `${b.file}:${b.start}-${b.end}`].sort();
      pairs.set(`${x}|${y}`, { a: x, b: y, kinds: ["memberset"], set: k });
    }
  }
  return { params: { max_group: MAX }, sites: sites.length, unique_pairs: pairs.size, pairs: [...pairs.values()] };
}
