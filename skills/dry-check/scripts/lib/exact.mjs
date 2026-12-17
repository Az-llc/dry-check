import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const KIND_TEXT = {
  lit: "function params+body equal with literals abstracted",
  full: "function params+body equal with identifiers and literals abstracted (type-2)",
  const: "named literal constants with the same value, different files",
  strset: "string-list literals with the same set of strings",
  win: "1-6 consecutive statements of one block equal with literals abstracted; nested windows of a pair collapsed to the largest",
};

export function exactFamilies(ts, root, relFiles, { kinds = ["lit", "full", "const", "strset", "win"], winAbs = false, winMin = 1 } = {}) {
  const P = {
    min_tokens: 20, lit_max_group: null, full_max_group: 10, const_max_group: 10, strset_max_group: 3,
    trivial_numbers: ["0", "1", "-1", "2", "10", "100", "1000"],
  };
  const ENABLED = new Set(kinds);
  if (ENABLED.has("win")) Object.assign(P, { win_statements: [winMin, 6], win_max_group: P.full_max_group });
  if (winAbs) P.win_abstract = "identifiers and binary operators";
  const TRIVIAL_NUM = new Set(P.trivial_numbers);
  const KINDS = Object.fromEntries(Object.entries(KIND_TEXT).filter(([k]) => ENABLED.has(k)));
  const push = (m, k, x) => { const g = m.get(k) ?? []; g.push(x); m.set(k, g); };

  const groups = { lit: new Map(), full: new Map(), const: new Map(), strset: new Map(), win: new Map() };
  const files = relFiles.map((f) => [join(root, f), f]).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  for (const [abs, file] of files) {
    const sf = ts.createSourceFile(file, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true);
    const line = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    const place = (n, name) => ({ file, start: line(n.getStart(sf)), end: line(n.getEnd()), name });
    const toks = (n, absId) => { const t = []; const v = (c) => { if (ts.isIdentifier(c)) t.push(absId ? "I" : "I:" + c.text); else if (ts.isStringLiteralLike(c) || ts.isNoSubstitutionTemplateLiteral(c)) t.push("S"); else if (ts.isNumericLiteral(c)) t.push("N"); else { t.push(c.kind); ts.forEachChild(c, v); } }; v(n); return t; };
    const winToks = (n) => { const t = []; const v = (c) => { if (ts.isIdentifier(c)) t.push(winAbs ? "I" : "I:" + c.text); else if (winAbs && c.parent && ts.isBinaryExpression(c.parent) && c.parent.operatorToken === c) t.push("OP"); else if (ts.isStringLiteralLike(c) || ts.isNumericLiteral(c)) t.push("L"); else { t.push(c.kind); ts.forEachChild(c, v); } }; v(n); return t; };
    const fnName = (n) => (n.name ? n.name.getText(sf) : n.parent && (ts.isVariableDeclaration(n.parent) || ts.isPropertyAssignment(n.parent) || ts.isPropertyDeclaration(n.parent)) ? n.parent.name.getText(sf) : "");
    const visit = (n) => {
      if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n.body) {
        const parts = [...(n.parameters ?? []), n.body];
        for (const [mode, absId] of [["lit", false], ["full", true]]) {
          const t = parts.flatMap((x) => toks(x, absId));
          if (t.length >= P.min_tokens) push(groups[mode], createHash("sha1").update(t.join(",")).digest("hex"), place(n, fnName(n)));
        }
      }
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (ts.isNumericLiteral(n.initializer) || ts.isStringLiteralLike(n.initializer) || ts.isRegularExpressionLiteral(n.initializer) || (ts.isPrefixUnaryExpression(n.initializer) && ts.isNumericLiteral(n.initializer.operand)))) {
        const vtxt = n.initializer.getText(sf);
        const isNum = !ts.isStringLiteralLike(n.initializer) && !ts.isRegularExpressionLiteral(n.initializer);
        if (!(isNum && TRIVIAL_NUM.has(vtxt))) push(groups.const, (isNum ? "num:" : "lit:") + (ts.isStringLiteralLike(n.initializer) ? n.initializer.text : vtxt), place(n, n.name.text));
      }
      if (ts.isPropertyDeclaration(n) && n.initializer && ts.isNumericLiteral(n.initializer) && !TRIVIAL_NUM.has(n.initializer.text)) push(groups.const, "num:" + n.initializer.text, place(n, n.name.getText(sf)));
      if (ts.isArrayLiteralExpression(n) && n.elements.length >= 2 && n.elements.every((x) => ts.isStringLiteralLike(x))) push(groups.strset, "set:" + [...new Set(n.elements.map((x) => x.text))].sort().join("|"), place(n, ""));
      if (KINDS.win && (ts.isBlock(n) || ts.isSourceFile(n) || ts.isCaseClause(n))) {
        const st = n.statements.filter((x) => !ts.isImportDeclaration(x));
        const tk = st.map(winToks);
        for (let i = 0; i < st.length; i++) for (let k = P.win_statements[0]; k <= P.win_statements[1] && i + k <= st.length; k++) {
          const t = tk.slice(i, i + k).flat();
          if (t.length < P.min_tokens) continue;
          push(groups.win, createHash("sha1").update(t.join(",")).digest("hex"), { file, start: line(st[i].getStart(sf)), end: line(st[i + k - 1].getEnd()), name: "", n: t.length });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  const maxOf = { lit: P.lit_max_group, full: P.full_max_group, const: P.const_max_group, strset: P.strset_max_group, win: P.win_max_group };
  const crossOnly = { lit: false, full: false, const: true, strset: false, win: false };
  const loc = (x) => `${x.file}:${x.start}-${x.end}`;
  const pairs = new Map();
  const stats = {};

  const windowPairs = () => {
    const byStart = new Map();
    for (const g of groups.win.values()) {
      if (g.length < 2 || g.length > maxOf.win) continue;
      for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
        const [u, v] = [g[i], g[j]];
        if (u.file === v.file && u.start <= v.end && v.start <= u.end) continue;
        const pk = `${u.file}|${v.file}:${u.start},${v.start}`;
        const prev = byStart.get(pk);
        if (!prev || prev[0].end - prev[0].start < u.end - u.start) byStart.set(pk, [u, v, g.length]);
      }
    }
    const list = [...byStart.values()];
    return list.filter(([u, v]) => !list.some(([x, y]) => (x !== u || y !== v) && x.file === u.file && y.file === v.file && x.start <= u.start && u.end <= x.end && y.start <= v.start && v.end <= y.end && (x.end - x.start > u.end - u.start || y.end - y.start > v.end - v.start)));
  };

  for (const kind of Object.keys(KINDS)) {
    if (kind === "win") {
      const kept = windowPairs();
      const used = new Set();
      let largest = 0;
      for (const [u, v, size] of kept) {
        const [a, b] = loc(u) < loc(v) ? [u, v] : [v, u];
        const k = `${loc(a)}|${loc(b)}`;
        const r = pairs.get(k) ?? { a: loc(a), b: loc(b), a_name: a.name, b_name: b.name, kinds: [], group_size: {} };
        if (!r.kinds.includes(kind)) { r.kinds.push(kind); r.group_size[kind] = size; used.add(k); largest = Math.max(largest, size); }
        pairs.set(k, r);
      }
      stats[kind] = { what: KINDS[kind], max_group: maxOf[kind], cross_file_only: false, groups: null, pairs: used.size, largest_group: largest };
      continue;
    }
    let ng = 0, np = 0, largest = 0;
    for (const g of groups[kind].values()) {
      if (g.length < 2 || (maxOf[kind] && g.length > maxOf[kind])) continue;
      let used = 0;
      for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
        const [u, v] = [g[i], g[j]];
        if (crossOnly[kind] && u.file === v.file) continue;
        if (u.file === v.file && ((u.start <= v.start && v.end <= u.end) || (v.start <= u.start && u.end <= v.end))) continue;
        if (loc(u) === loc(v)) continue;
        const [a, b] = loc(u) < loc(v) ? [u, v] : [v, u];
        const k = `${loc(a)}|${loc(b)}`;
        const r = pairs.get(k) ?? { a: loc(a), b: loc(b), a_name: a.name, b_name: b.name, kinds: [], group_size: {} };
        if (!r.kinds.includes(kind)) { r.kinds.push(kind); r.group_size[kind] = g.length; np++; used++; }
        pairs.set(k, r);
      }
      if (used) { ng++; largest = Math.max(largest, g.length); }
    }
    stats[kind] = { what: KINDS[kind], max_group: maxOf[kind], cross_file_only: crossOnly[kind], groups: ng, pairs: np, largest_group: largest };
  }
  const rows = [...pairs.values()].sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : 0));
  return { params: P, files: files.length, kinds: stats, unique_pairs: rows.length, pairs: rows };
}
