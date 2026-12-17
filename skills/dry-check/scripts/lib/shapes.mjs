import { readFileSync } from "node:fs";
import { join } from "node:path";

export const SHAPES_MAX_GROUP = 10;
const MIN_PKG_NAME = 4;

export const SHAPE_TEXT = {
  rewrite: "assignments L = f(L) of the same property chain in one file",
  wrap: "template holes wrapped in the same quote in one named function",
  dataread: "read calls whose first argument reaches the same file-name literal (one hop through a variable or a same-file caller)",
  bypass: "a call to a package function in one file and, in a file importing the same package, a function whose name contains it",
};

export function shapePairs(ts, root, relFiles, MAX = SHAPES_MAX_GROUP) {
  const words = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const isFn = (n) => ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n);
  const isNamedFn = (n) => isFn(n) && !ts.isArrowFunction(n) && !ts.isFunctionExpression(n);
  const enclosingFn = (n) => { for (let p = n.parent; p; p = p.parent) if (isNamedFn(p)) return p; return null; };

  const rewrite = new Map(), wrap = new Map(), dataread = new Map(), calls = [], defs = [], filePkgs = new Map();
  const FILE_NAME = /^[\w.-]*\.[A-Za-z]\w*$/;
  const calleeName = (c) => ts.isPropertyAccessExpression(c.expression) ? c.expression.name.text : ts.isIdentifier(c.expression) ? c.expression.text : null;
  const fnName = (f) => f.name && (ts.isIdentifier(f.name) || ts.isPrivateIdentifier(f.name)) ? f.name.text
    : f.parent && ts.isVariableDeclaration(f.parent) && ts.isIdentifier(f.parent.name) ? f.parent.name.text : null;
  const enclosingAnyFn = (n) => { for (let p = n.parent; p; p = p.parent) if (isFn(p)) return p; return null; };
  const pkgName = (s) => s.replace(/^node:/, "").split("/")[0];
  const push = (m, k, x) => m.set(k, [...(m.get(k) ?? []), x]);
  for (const file of relFiles) {
    const p = join(root, file);
    const sf = ts.createSourceFile(p, readFileSync(p, "utf8"), ts.ScriptTarget.Latest, true);
    const line = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    const place = (n, extra) => ({ file, start: line(n.getStart(sf)), end: line(n.getEnd()), ...extra });
    const pkgImports = new Map();
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || st.moduleSpecifier.text.startsWith(".")) continue;
      filePkgs.set(file, new Set([...(filePkgs.get(file) ?? []), pkgName(st.moduleSpecifier.text)]));
      const nb = st.importClause?.namedBindings;
      if (nb && ts.isNamedImports(nb)) for (const e of nb.elements) pkgImports.set(e.name.text, { pkg: st.moduleSpecifier.text, name: (e.propertyName ?? e.name).text });
    }
    const allCalls = [];
    const collect = (n) => { if (ts.isCallExpression(n)) allCalls.push(n); ts.forEachChild(n, collect); };
    collect(sf);
    const fileLits = (e, hop = 2) => {
      const out = new Set();
      const scan = (c) => {
        if ((ts.isStringLiteral(c) || ts.isNoSubstitutionTemplateLiteral(c)) && FILE_NAME.test(c.text)) out.add(c.text);
        else if (ts.isIdentifier(c) && hop > 0) {
          for (let f = enclosingAnyFn(c); f; f = enclosingAnyFn(f)) {
            let found = false;
            const look = (d) => { if (!found && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && d.name.text === c.text && d.initializer) { found = true; fileLits(d.initializer, hop - 1).forEach((x) => out.add(x)); } else if (!found && !isFn(d)) ts.forEachChild(d, look); };
            if (f.body) ts.forEachChild(f.body, look);
            const i = f.parameters.findIndex((q) => ts.isIdentifier(q.name) && q.name.text === c.text);
            const name = fnName(f);
            if (i >= 0 && name) for (const k of allCalls) if (calleeName(k) === name && k.arguments[i]) fileLits(k.arguments[i], hop - 1).forEach((x) => out.add(x));
            if (found || i >= 0) break;
          }
        } else ts.forEachChild(c, scan);
      };
      scan(e);
      return out;
    };
    const visit = (n) => {
      if (ts.isCallExpression(n) && /^read/i.test(calleeName(n) ?? "") && n.arguments[0]) {
        for (const lit of fileLits(n.arguments[0])) push(dataread, lit, place(n, { what: `${calleeName(n)}(${lit})` }));
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left)) {
        const L = n.left.getText(sf);
        let reads = false;
        const scan = (c) => { if (!reads && ts.isPropertyAccessExpression(c) && c.getText(sf) === L) reads = true; else ts.forEachChild(c, scan); };
        scan(n.right);
        if (reads) push(rewrite, `${file}|${L}`, place(n.parent && ts.isExpressionStatement(n.parent) ? n.parent : n, { what: L }));
      }
      if (ts.isTemplateExpression(n)) {
        const fn = enclosingFn(n);
        const lits = [n.head.text, ...n.templateSpans.map((s) => s.literal.text)];
        n.templateSpans.forEach((s, i) => {
          const before = lits[i].slice(-1), after = lits[i + 1].slice(0, 1);
          if (fn && before && before === after && `'"\``.includes(before)) push(wrap, `${file}|${fn.pos}|${before}`, place(s.expression, { what: `${before}\${${s.expression.getText(sf)}}${before}` }));
        });
      }
      if (ts.isCallExpression(n)) {
        for (const a of [n.expression, ...n.arguments]) if (ts.isIdentifier(a) && pkgImports.has(a.text)) {
          const im = pkgImports.get(a.text);
          if (im.name.length >= MIN_PKG_NAME) calls.push(place(n, { name: im.name, pkg: im.pkg }));
        }
      }
      const defName = ts.isFunctionDeclaration(n) && n.name ? n.name.text
        : ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)) ? n.name.text
        : ts.isMethodDeclaration(n) && ts.isIdentifier(n.name) ? n.name.text : null;
      if (defName) defs.push(place(n, { name: defName }));
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  const loc = (x) => `${x.file}:${x.start}-${x.end}`;
  const pairs = new Map(), stats = {};
  const add = (kind, u, v, why) => {
    if (u.file === v.file && u.start <= v.end && v.start <= u.end) return false;
    const [a, b] = [loc(u), loc(v)].sort();
    const k = `${a}|${b}`;
    const r = pairs.get(k) ?? { a, b, kinds: [], why: {} };
    if (r.kinds.includes(kind)) return false;
    r.kinds.push(kind); r.why[kind] = why; pairs.set(k, r); return true;
  };
  for (const [kind, groups] of [["rewrite", rewrite], ["wrap", wrap], ["dataread", dataread]]) {
    let n = 0;
    for (const g of groups.values()) {
      if (g.length < 2 || g.length > MAX) continue;
      for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
        if (kind === "wrap" && g[i].what === g[j].what) continue;
        if (add(kind, g[i], g[j], `${g[i].what} / ${g[j].what}`)) n++;
      }
    }
    stats[kind] = { pairs: n };
  }
  let nb = 0;
  const byName = new Map();
  for (const c of calls) push(byName, c.name, c);
  for (const [name, cs] of byName) {
    const helpers = defs.filter((d) => d.name !== name && words(d.name).includes(name.toLowerCase()) && !cs.some((c) => c.file === d.file && c.start >= d.start && c.end <= d.end));
    const outside = (h) => cs.filter((c) => c.file !== h.file && filePkgs.get(h.file)?.has(pkgName(c.pkg)));
    for (const h of helpers) {
      const sites = outside(h);
      if (sites.length > MAX) continue;
      for (const c of sites) if (add("bypass", c, h, `${c.pkg}.${name} / ${h.name}`)) nb++;
    }
  }
  stats.bypass = { pairs: nb, call_sites: calls.length };
  const rows = [...pairs.values()].sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : 1));
  return { params: { max_group: MAX, min_pkg_name: MIN_PKG_NAME }, kinds: stats, unique_pairs: rows.length, pairs: rows };
}
