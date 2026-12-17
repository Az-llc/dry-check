import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const AST_PARAMS = { jaccard: 0.6, minShared: 5, minShapeTokens: 30, rareFeatureMax: 40 };

export const isTextClueFile = (f) => /^package(\.nls.*)?\.json$/.test(f) || (f.startsWith("l10n/") && f.endsWith(".json"));

export function astGroups(ts, root, files, textFiles, params = AST_PARAMS) {
  const { jaccard: JACCARD, minShared: MIN_SHARED, minShapeTokens: MIN_SHAPE_TOKENS, rareFeatureMax } = params;
  const groups = new Map();
  const add = (key, file, start, end, fn) => {
    let g = groups.get(key);
    if (!g) groups.set(key, (g = []));
    g.push({ file, start, end, fn });
  };

  const lastName = (n) => {
    if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) return n.text;
    if (ts.isPropertyAccessExpression(n)) return n.name.text;
    if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)) return n.argumentExpression.text;
    if (ts.isCallExpression(n)) return `${lastName(n.expression)}()`;
    if (ts.isNonNullExpression(n) || ts.isParenthesizedExpression(n) || ts.isAsExpression(n)) return lastName(n.expression);
    if (ts.isTypeOfExpression(n)) return `typeof ${lastName(n.expression)}`;
    return null;
  };
  const literalText = (n) => {
    if (ts.isStringLiteralLike(n)) return JSON.stringify(n.text);
    if (ts.isNumericLiteral(n)) return n.text;
    if (ts.isPrefixUnaryExpression(n) && ts.isNumericLiteral(n.operand)) return ts.tokenToString(n.operator) + n.operand.text;
    if (n.kind === ts.SyntaxKind.NullKeyword) return "null";
    if (n.kind === ts.SyntaxKind.TrueKeyword) return "true";
    if (n.kind === ts.SyntaxKind.FalseKeyword) return "false";
    if (ts.isIdentifier(n) && n.text === "undefined") return "undefined";
    return null;
  };
  const EQ = new Set([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
  const REL = new Set([ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken]);
  const isFn = (n) => ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n) || ts.isConstructorDeclaration(n);
  const fnName = (n) => {
    if (n.name && (ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name))) return n.name.text;
    const p = n.parent;
    if (p && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && ts.isIdentifier(p.name)) return p.name.text;
    return ts.isConstructorDeclaration(n) ? "constructor" : null;
  };

  const functions = [];
  const scanTs = (file) => {
    const sf = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
    const line = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    const span = (n) => [line(n.getStart(sf)), line(n.getEnd())];
    const shape = (n) => {
      const toks = [];
      const v = (c) => {
        if (ts.isIdentifier(c) || ts.isPrivateIdentifier(c)) toks.push("I");
        else if (ts.isStringLiteralLike(c)) toks.push("S");
        else if (ts.isNumericLiteral(c)) toks.push("N");
        else { toks.push(c.kind); ts.forEachChild(c, v); }
      };
      v(n);
      return toks;
    };
    const visit = (n, fnStack) => {
      const cur = fnStack[fnStack.length - 1];
      const [s, e] = span(n);
      const here = cur?.name ?? "(top)";
      if (isFn(n) && n.body) {
        const f = { file, name: fnName(n) ?? `${here}>fn@${s}`, start: s, end: e, feats: new Set() };
        functions.push(f);
        fnStack = [...fnStack, f];
      }
      if (ts.isBlock(n) && n.statements.length >= 3) {
        const toks = shape(n);
        if (toks.length >= MIN_SHAPE_TOKENS) add(`shape:${createHash("sha1").update(toks.join(",")).digest("hex").slice(0, 12)}`, file, s, e, here);
      }
      if (ts.isStringLiteralLike(n)) {
        const p = n.parent;
        const isModule = ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isExternalModuleReference(p) || (ts.isCallExpression(p) && p.expression.kind === ts.SyntaxKind.ImportKeyword);
        if (!isModule && !ts.isLiteralTypeNode(p) && (n.text.length >= 2 || /[^\x00-\x7f]/.test(n.text))) {
          add(`str:${n.text}`, file, s, e, here);
          for (const f of fnStack) f.feats.add(`s:${n.text}`);
        }
      } else if (ts.isTemplateExpression(n)) {
        const fixed = [n.head.text, ...n.templateSpans.map((t) => t.literal.text)].join("${}");
        if (fixed.replaceAll("${}", "").trim().length >= 4) add(`tpl:${fixed}`, file, s, e, here);
      } else if (ts.isNumericLiteral(n)) {
        add(`num:${n.text}`, file, s, e, here);
      } else if (ts.isRegularExpressionLiteral(n)) {
        add(`re:${n.text}`, file, s, e, here);
      } else if (ts.isBinaryExpression(n) && (EQ.has(n.operatorToken.kind) || REL.has(n.operatorToken.kind))) {
        const kind = EQ.has(n.operatorToken.kind) ? "eq" : "rel";
        const l = literalText(n.left) ?? lastName(n.left);
        const r = literalText(n.right) ?? lastName(n.right);
        if (l && r) add(`cmp:${kind}:${[l, r].sort().join(" ~ ")}`, file, s, e, here);
      } else if (ts.isCallExpression(n)) {
        const callee = lastName(n.expression);
        if (callee) {
          for (const f of fnStack) f.feats.add(`c:${callee}`);
          const lits = n.arguments.map((a) => literalText(a));
          if (lits.some((x) => x !== null && x !== "undefined")) add(`call:${callee}(${lits.map((x) => x ?? "_").join(",")})`, file, s, e, here);
        }
      } else if (ts.isPropertyAccessExpression(n)) {
        for (const f of fnStack) f.feats.add(`p:${n.name.text}`);
      }
      ts.forEachChild(n, (c) => visit(c, fnStack));
    };
    visit(sf, []);
  };

  const scanText = (file) => {
    readFileSync(join(root, file), "utf8").split(/\r?\n/).forEach((text, i) => {
      for (const m of text.matchAll(/"((?:[^"\\]|\\.)*)"/g)) if (m[1].length >= 2 || /[^\x00-\x7f]/.test(m[1])) add(`str:${m[1]}`, file, i + 1, i + 1, "(json)");
      for (const m of text.matchAll(/(?<![\w."-])-?\d+(?:\.\d+)?(?![\w"-])/g)) add(`num:${m[0]}`, file, i + 1, i + 1, "(json)");
    });
  };

  for (const f of files) scanTs(f);
  for (const f of textFiles) scanText(f);

  const df = new Map();
  for (const f of functions) for (const x of f.feats) df.set(x, (df.get(x) ?? 0) + 1);
  const rare = functions.map((f) => new Set([...f.feats].filter((x) => df.get(x) <= rareFeatureMax)));
  const byFeat = new Map();
  rare.forEach((s, i) => { for (const x of s) { let a = byFeat.get(x); if (!a) byFeat.set(x, (a = [])); a.push(i); } });
  let simPairs = 0;
  rare.forEach((a, i) => {
    if (a.size < MIN_SHARED) return;
    const shared = new Map();
    for (const x of a) for (const j of byFeat.get(x)) if (j > i) shared.set(j, (shared.get(j) ?? 0) + 1);
    for (const [j, n] of shared) {
      const b = rare[j], fa = functions[i], fb = functions[j];
      if (n < MIN_SHARED || n / (a.size + b.size - n) < JACCARD) continue;
      if (fa.file === fb.file && fa.start <= fb.start && fb.end <= fa.end) continue;
      simPairs++;
      const key = `sim:${fa.file}:${fa.start}|${fb.file}:${fb.start}`;
      add(key, fa.file, fa.start, fa.end, fa.name);
      add(key, fb.file, fb.start, fb.end, fb.name);
    }
  });
  return { functions: functions.length, simPairs, groups: [...groups].filter(([, g]) => g.length >= 2) };
}
