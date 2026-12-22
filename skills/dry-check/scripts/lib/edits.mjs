import { loc, splitLoc } from "./io.mjs";

export const MAX_EDITS = 3;

export const lf = (text) => text.replace(/\r\n/g, "\n");

export function parseEdits(raw) {
  const edits = [], rejected = [];
  if (!Array.isArray(raw)) return { edits, rejected: [{ file: "", reason: "no readable list of edits in the reply" }] };
  for (const x of raw) {
    const file = typeof x?.file === "string" ? x.file.trim().replace(/\\/g, "/").replace(/^\.\//, "") : "";
    const reject = (reason) => rejected.push({ file, reason });
    if (!file) reject("no file named");
    else if (typeof x.old !== "string" || !x.old.trim()) reject("no text to replace");
    else if (typeof x.new !== "string") reject("no replacement text");
    else if (edits.length === MAX_EDITS) reject(`more than ${MAX_EDITS} edits`);
    else edits.push({ file, old: lf(x.old), new: lf(x.new), why: typeof x.why === "string" ? x.why.replace(/\s+/g, " ").trim() : "" });
  }
  return { edits, rejected };
}

const lineAt = (text, i) => text.slice(0, i).split("\n").length;

function lineStart(text, line) {
  let at = 0;
  for (let n = 1; n < line; n++) {
    const next = text.indexOf("\n", at);
    if (next < 0) return text.length;
    at = next + 1;
  }
  return at;
}

function commonLength(a, b, max, at) {
  let n = 0;
  while (n < max && a.at(at(n)) === b.at(at(n))) n++;
  return n;
}

function rawOffset(raw, lfOffset) {
  let k = 0;
  for (let n = 0; n < lfOffset; n++) k += raw[k] === "\r" && raw[k + 1] === "\n" ? 2 : 1;
  return k;
}

function placeProblem(text, at, edit, places) {
  const own = [...new Set(places)].map(splitLoc).filter(([f]) => f === edit.file);
  const shorter = Math.min(edit.old.length, edit.new.length);
  const before = commonLength(edit.old, edit.new, shorter, (n) => n);
  const after = commonLength(edit.old, edit.new, shorter - before, (n) => -1 - n);
  const removed = edit.old.slice(before, edit.old.length - after), added = edit.new.slice(before, edit.new.length - after);
  const from = at + before;
  let touched, inside;
  if (removed) {
    const first = lineAt(text, from + (removed.length > 1 && removed.startsWith("\n") ? 1 : 0)), last = lineAt(text, from + removed.length - 1);
    touched = own.filter(([, s, e]) => first <= e && s <= last);
    inside = ([, s, e]) => s <= first && last <= e;
  } else {
    const wholeLines = added.endsWith("\n") || from === text.length;
    touched = own.filter(([, s, e]) => {
      const end = lineStart(text, e + 1);
      return from >= lineStart(text, s) - (added.startsWith("\n") ? 1 : 0) && (from < end || (from === end && wholeLines));
    });
    inside = () => true;
  }
  if (touched.length > 1) return `the edit touches more than one of the rule's places (${touched.map((p) => loc(...p)).join(", ")})`;
  return touched.length && inside(touched[0]) ? null : "the changed text is not inside one of the rule's places";
}

const TARGET = { target: "ESNext", module: "ESNext", jsx: "React" };

function outputShape(ts, file, text) {
  const compilerOptions = { target: ts.ScriptTarget[TARGET.target], module: ts.ModuleKind[TARGET.module], jsx: ts.JsxEmit[TARGET.jsx], removeComments: true };
  const js = ts.transpileModule(text, { fileName: file, compilerOptions }).outputText;
  const shape = [];
  const visit = (node, slot) => {
    const slots = new Map();
    for (const [k, v] of Object.entries(node)) for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c === "object") slots.set(c, k);
    const at = shape.push([slot, node.kind, node.operator, node.keywordToken, node.isExportEquals, ts.isVariableDeclarationList(node) ? node.flags & ts.NodeFlags.BlockScoped : 0]) - 1;
    let children = 0;
    ts.forEachChild(node, (c) => { children++; visit(c, slots.get(c)); });
    shape[at].push(children, children ? null : node.rawText ?? node.text ?? null);
  };
  visit(ts.createSourceFile("output.js", js, ts.ScriptTarget.ESNext, false, ts.ScriptKind.JS), "");
  return JSON.stringify(shape);
}

// Compares the syntax trees of the emitted JavaScript: comparing text would count a reformatted line as a change, and comparing tokens would miss spaces inside a regular expression.
export function sameBehaviour(ts, file, before, after) {
  try {
    return outputShape(ts, file, before) === outputShape(ts, file, after);
  } catch {
    return false;
  }
}

export function planEdit(edit, { raw, places, ts }) {
  if (edit.old === edit.new) return { problem: "the edit changes nothing" };
  const text = lf(raw), at = text.indexOf(edit.old);
  if (at < 0) return { problem: "the text to replace is not in the file" };
  if (text.indexOf(edit.old, at + 1) >= 0) return { problem: "the text to replace occurs more than once in the file" };
  const problem = placeProblem(text, at, edit, places);
  if (problem) return { problem };
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const changed = raw.slice(0, rawOffset(raw, at)) + edit.new.replace(/\n/g, eol) + raw.slice(rawOffset(raw, at + edit.old.length));
  if (sameBehaviour(ts, edit.file, raw, changed)) return { problem: "the edit changes only comments, formatting or types, so the program behaves the same" };
  return { text: changed };
}
