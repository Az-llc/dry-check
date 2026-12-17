import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const UNIT_PARAMS = { chunkLines: 60, splitFunctionLines: 80, descendLines: 120 };

export function mapUnits(ts, root, files, params = UNIT_PARAMS) {
  const { chunkLines: CHUNK, splitFunctionLines: SPLIT_FN, descendLines: DESCEND } = params;
  const units = [];
  const push = (file, name, start, end, lines) => {
    const text = lines.slice(start - 1, end).join("\n");
    if (text.trim().length < 20) return;
    units.push({ id: `U${units.length + 1}`, file, name, start, end, hash: createHash("sha1").update(text).digest("hex").slice(0, 12), text });
  };

  for (const file of files) {
    const source = readFileSync(join(root, file), "utf8");
    const lines = source.split(/\r?\n/);
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const s = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const e = (n) => sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
    const len = (n) => e(n) - s(n) + 1;
    const innerStatements = (n) => {
      let found = null;
      const visit = (c) => {
        if (found) return;
        if (ts.isBlock(c) && c.statements.length > 1) found = c.statements;
        else if (ts.isCaseBlock(c) && c.clauses.length > 1) found = c.clauses;
        else if (ts.isClassDeclaration(c) || ts.isClassExpression(c)) found = c.members;
        else if (ts.isObjectLiteralExpression(c) && c.properties.length > 1 && len(c) > DESCEND) found = c.properties;
        else ts.forEachChild(c, visit);
      };
      ts.forEachChild(n, visit);
      return found;
    };
    const chunk = (nodes, name) => {
      let from = null, to = null;
      const flush = () => { if (from !== null) push(file, name, from, to, lines); from = to = null; };
      for (const n of nodes) {
        if (len(n) > DESCEND) {
          const inner = innerStatements(n);
          if (inner) {
            flush();
            push(file, name, s(n), s(inner[0]) - 1 >= s(n) ? s(inner[0]) - 1 : s(n), lines);
            chunk([...inner], name);
            continue;
          }
        }
        if (from !== null && e(n) - from + 1 > CHUNK) flush();
        if (from === null) from = s(n);
        to = e(n);
      }
      flush();
    };
    const nameOf = (n) => (n.name && ts.isIdentifier(n.name) ? n.name.text : null);
    const fnBody = (st) => {
      if (ts.isFunctionDeclaration(st) && st.body) return [nameOf(st), st];
      if (ts.isVariableStatement(st) && st.declarationList.declarations.length === 1) {
        const d = st.declarationList.declarations[0];
        if (d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) && ts.isIdentifier(d.name)) return [d.name.text, st];
      }
      return null;
    };
    const pending = [];
    const flushPending = () => { if (pending.length) chunk(pending.splice(0), "(top level)"); };
    const handle = (st, prefix) => {
      if (ts.isImportDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isExportDeclaration(st)) return;
      const fn = fnBody(st);
      if (fn || ts.isMethodDeclaration(st) || ts.isConstructorDeclaration(st) || ts.isGetAccessor(st) || ts.isSetAccessor(st)) {
        flushPending();
        const name = prefix + (fn ? fn[0] : ts.isConstructorDeclaration(st) ? "constructor" : st.name.getText(sf));
        if (len(st) <= SPLIT_FN) push(file, name, s(st), e(st), lines);
        else { const inner = innerStatements(st); if (inner) chunk([...inner], name); else push(file, name, s(st), e(st), lines); }
      } else if (ts.isClassDeclaration(st)) {
        flushPending();
        for (const m of st.members) handle(m, `${nameOf(st) ?? "class"}.`);
        flushPending();
      } else pending.push(st);
    };
    for (const st of sf.statements) handle(st, "");
    flushPending();
  }
  if (existsSync(join(root, "package.json")) && lstatSync(join(root, "package.json")).isFile()) {
    const file = "package.json";
    const lines = readFileSync(join(root, file), "utf8").split(/\r?\n/);
    for (let i = 1; i <= lines.length; i += CHUNK) push(file, "(json)", i, Math.min(lines.length, i + CHUNK - 1), lines);
  }
  return units;
}
