import assert from "node:assert/strict";
import { test } from "node:test";
import { isolatedEnv, Spend } from "../skills/dry-check/scripts/lib/claude.mjs";
import { SequenceMatcher, splitLinesPy, unifiedDiff } from "../skills/dry-check/scripts/lib/difflib.mjs";
import { comparePaths } from "../skills/dry-check/scripts/lib/files.mjs";
import { parseVerdicts } from "../skills/dry-check/scripts/lib/judge.mjs";
import { loadRanks, topPairs } from "../skills/dry-check/scripts/lib/lists.mjs";
import { isReal, lastJson, touched } from "../skills/dry-check/scripts/lib/merge.mjs";
import { groupsOf, MAX_PLACES_SHOWN, parseRot, rotUnits } from "../skills/dry-check/scripts/lib/rot.mjs";
import { newErrors, parseTscOutput } from "../skills/dry-check/scripts/lib/typescript.mjs";
import { pyRound, wordPairs } from "../skills/dry-check/scripts/lib/wordpairs.mjs";

test("pyRound matches Python round(x, 3), ties to even on the exact binary value", () => {
  const xs = [0.0625, 0.1875, 2.675, 1.0005, 1 / 3, 0.25, 0.0005, 0.0015, 12.3456];
  assert.deepEqual(xs.map((x) => pyRound(x, 3)), [0.062, 0.188, 2.675, 1.0, 0.333, 0.25, 0.001, 0.002, 12.346]);
});

test("SequenceMatcher opcodes and unified diff match difflib", () => {
  const a = "a b c d e f g h i j".split(" "), b = "a B c d x y e f g h i".split(" ");
  assert.deepEqual(new SequenceMatcher(a, b, false).opcodes(), [
    ["equal", 0, 1, 0, 1], ["replace", 1, 2, 1, 2], ["equal", 2, 4, 2, 4], ["insert", 4, 4, 4, 6], ["equal", 4, 9, 6, 11], ["delete", 9, 10, 11, 11],
  ]);
  const nl = (l) => l.map((x) => `${x}\n`);
  assert.equal(unifiedDiff(nl(a), nl(b), "f.ts", "f.ts"), "--- f.ts\n+++ f.ts\n@@ -1,10 +1,11 @@\n a\n-b\n+B\n c\n d\n+x\n+y\n e\n f\n g\n h\n i\n-j\n");
});

test("splitLinesPy follows str.splitlines", () => {
  assert.deepEqual(splitLinesPy("x\r\ny\rz\x0bw\x85v\u2028u\n\nend"), ["x", "y", "z", "w", "v", "u", "", "end"]);
  assert.deepEqual(splitLinesPy("p\r\nq\n", true), ["p\r\n", "q\n"]);
});

test("touched gives the original line ranges a change reaches", () => {
  assert.deepEqual(touched("a\nb\nc\n", "a\nX\nb\nc\n"), [[2, 2]]);
  assert.deepEqual(touched("a\nb\nc\n", "a\nc\n"), [[2, 2]]);
});

test("loadRanks with tie order 'other' and the min-rank merge match script_lists.py", () => {
  const side = (s) => ({ file: "a.ts", start: s, end: s + 1, func: "x" });
  const other = (s) => ({ file: "b.ts", start: s, end: s + 1, func: "x" });
  const P = Object.fromEntries([..."pqrstu"].map((k, i) => [k, { a: side(i + 1), b: other(i + 1) }]));
  const rows = (list) => list.map(([k, score], i) => ({ rank: i + 1, score, ...P[k] }));
  const ranks = loadRanks({
    A_alone: rows([["p", 1], ["q", 1], ["r", 2], ["s", 3]]),
    B_alone: rows([["s", 5.0], ["r", 5.0], ["q", 2.5], ["t", 1.0]]),
    C_lookup: rows([["u", 1], ["t", 1], ["p", 2]]),
  });
  const top = topPairs(ranks, 10);
  assert.deepEqual(top.map((r) => Number(r.a.split(":")[1].split("-")[0])), [1, 3, 6, 2, 4, 5]);
  assert.deepEqual(top.map((r) => r.lists), [
    { A_alone: 1, C_lookup: 3 }, { A_alone: 3, B_alone: 1 }, { C_lookup: 1 }, { A_alone: 2, B_alone: 3 }, { A_alone: 4, B_alone: 2 }, { B_alone: 4, C_lookup: 2 },
  ]);
});

test("wordPairs scores identical text above the shared-word pairs and drops pairs under the floor", () => {
  const u = (id, file, text) => ({ id, file, start: 1, end: 3, text });
  const units = [
    u("U1", "a.ts", "function totalPrice(items) { return items.reduce(sumPrice, 0) }"),
    u("U2", "b.ts", "function totalPrice(items) {\n  return items.reduce(sumPrice, 0)\n}"),
    u("U3", "c.ts", "const unrelatedThing = 42"),
  ];
  const { pairs } = wordPairs(units);
  assert.equal(pairs.length, 1);
  assert.ok(pairs[0].p >= 100);
  assert.deepEqual([pairs[0].a, pairs[0].b], ["a.ts:1-3", "b.ts:1-3"]);
});

test("comparePaths orders like a recursive walk with case-folded names", () => {
  const files = ["src/b.ts", "src/a_b.ts", "src/ab.ts", "src/A/x.ts", "src/a-b.ts", "src/a/y.ts"];
  assert.deepEqual([...files].sort(comparePaths), ["src/A/x.ts", "src/a/y.ts", "src/a-b.ts", "src/ab.ts", "src/a_b.ts", "src/b.ts"]);
});

test("isReal: both places rewritten, or one place rewritten to use a name declared in the other file", () => {
  const base = { merged: true, typeOk: true, answer: { shared: "src/x.ts helperName" }, diff: "+++ x\n+  helperName(a)\n", keptText: () => "export function helperName() {}" };
  assert.equal(isReal({ ...base, hit: { a: true, b: true } }), true);
  assert.equal(isReal({ ...base, hit: { a: false, b: false } }), false);
  assert.equal(isReal({ ...base, hit: { a: true, b: false } }), true);
  assert.equal(isReal({ ...base, hit: { a: true, b: false }, keptText: () => "nothing" }), false);
  assert.equal(isReal({ ...base, typeOk: false, hit: { a: true, b: true } }), false);
});

test("answer parsers take the last JSON line of the agreed shape", () => {
  assert.deepEqual(lastJson('text\n```\n{"merged": true, "shared": "a", "why": "b"}\n```'), { merged: true, shared: "a", why: "b" });
  assert.equal(lastJson("no json"), null);
  assert.equal(parseVerdicts('{"id":1,"verdict":"same","what":"x"}').get(1).verdict, "same");
  assert.equal(parseVerdicts('{"id":1,"verdict":"maybe"}').size, 0);
  assert.equal(parseRot('x\n{"keep": false, "drop_reason": "tiny-helper"}').drop_reason, "tiny-helper");
});

test("groupsOf joins pairs that share or overlap a place", () => {
  const g = groupsOf([
    { a: "a.ts:1-10", b: "b.ts:1-10" },
    { a: "b.ts:5-6", b: "c.ts:1-2" },
    { a: "d.ts:1-2", b: "e.ts:1-2" },
  ]);
  assert.equal(g.length, 2);
  assert.equal(g[0].length, 2);
});

test("rotUnits asks about every pair of a group too large for one question, and only once about near-identical pairs", () => {
  const chain = Array.from({ length: MAX_PLACES_SHOWN + 5 }, (_, i) => ({ a: `f${i}.ts:1-10`, b: `f${i + 1}.ts:5-14`, evidence: "judge" }));
  const units = rotUnits([...chain, { a: "f1.ts:5-13", b: "f0.ts:1-9", evidence: "judge" }, { a: "x.ts:1-2", b: "y.ts:1-2", evidence: "judge" }]);
  assert.equal(units.length, chain.length + 1);
  assert.equal(units.reduce((n, u) => n + u.pairs, 0), chain.length + 2);
  for (const u of units) assert.ok(new Set(u.shown.flatMap((r) => [r.a, r.b])).size <= MAX_PLACES_SHOWN);
});

test("type check errors are compared to the baseline as a multiset, ignoring line shifts", () => {
  const before = parseTscOutput("src/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.\n");
  const after = parseTscOutput("src/a.ts(4,1): error TS2322: Type 'string' is not assignable to type 'number'.\nsrc/b.ts(1,5): error TS2304: Cannot find name 'x'.\n  more detail\nerror TS5083: Cannot read file 'x'.\n");
  const fresh = newErrors(before, after);
  assert.equal(fresh.length, 2);
  assert.equal(fresh[0].code, "TS2304");
  assert.match(fresh[0].message, /more detail/);
  assert.equal(fresh[1].file, null);
});

test("isolatedEnv drops inherited Claude settings but keeps login and adds the isolation switches", () => {
  const env = isolatedEnv({ PATH: "p", CLAUDECODE: "1", CLAUDE_CODE_SUBAGENT_MODEL: "x", ANTHROPIC_MODEL: "y", CLAUDE_CONFIG_DIR: "c", ANTHROPIC_API_KEY: "k" });
  assert.deepEqual(Object.keys(env).sort(), ["ANTHROPIC_API_KEY", "CLAUDE_CODE_DISABLE_AUTO_MEMORY", "CLAUDE_CODE_DISABLE_CLAUDE_MDS", "CLAUDE_CONFIG_DIR", "PATH"]);
});

const answered = (cost) => ({ json: {}, code: 0, timedOut: false, killed: false, cost });

test("Spend reserves each call's budget, clamps it to what is left, and stops at the cap", async () => {
  const s = new Spend("unused-ledger-path.jsonl", 1);
  s.record = function (row) { this.rows.push(row); this.spent += row.cost; };
  const a = await s.take("merge", { maxUsd: 0.6, typical: 0.05 });
  const b = await s.take("merge", { maxUsd: 0.6, typical: 0.05 });
  assert.deepEqual([a.budget, b.budget.toFixed(2), b.clamped], [0.6, "0.40", true]);
  let third = null;
  const waiting = s.take("merge", { maxUsd: 0.6, typical: 0.05 }).then((l) => { third = l; });
  await new Promise((r) => setImmediate(r));
  assert.equal(third, null, "no budget left while two calls run");
  s.settle(a, { item: "x" }, answered(0.1));
  await waiting;
  assert.equal(third.budget.toFixed(2), "0.50");
  s.settle(b, { item: "y" }, { json: {}, code: null, timedOut: true, killed: true, cost: null });
  assert.equal(s.rows.at(-1).estimated, true, "a killed call counts its whole budget");
  assert.equal(s.spent.toFixed(2), "0.50");
  s.settle(third, { item: "z" }, answered(0.3));
  assert.equal(await s.take("merge", { maxUsd: 0.6, typical: 0.05 }), null);
  assert.equal(s.capped, true);
});

test("Spend leaves failed and estimated calls out of the typical price", () => {
  const s = new Spend("unused-ledger-path.jsonl", 1);
  s.rows = [{ stage: "judge", cost: 0, failed: true }, { stage: "judge", cost: 0.5, estimated: true }, { stage: "judge", cost: 0.002 }, { stage: "judge", cost: 0.004 }];
  assert.equal(s.typical("judge", 9).toFixed(3), "0.003");
  assert.equal(s.typical("rot", 9), 9);
});
