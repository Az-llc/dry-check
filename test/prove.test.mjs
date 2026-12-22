import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { replaceFile, repositoryCopies } from "../skills/dry-check/scripts/lib/copies.mjs";
import { planEdit, sameBehaviour } from "../skills/dry-check/scripts/lib/edits.mjs";
import { runProcess } from "../skills/dry-check/scripts/lib/procs.mjs";
import { baselineOf, CAUGHT_BY_RUNNING, EXIT_CODE_CHECK, finalVerdict, ruleProof, runProblems, stillOpen, TIME_LIMIT_CHECK, tryRuns } from "../skills/dry-check/scripts/lib/proof.mjs";
import { ownTypeCheck, testEnv } from "../skills/dry-check/scripts/lib/prove.mjs";
import { differenceToday } from "../skills/dry-check/scripts/lib/rot.mjs";
import { parseTestOutput } from "../skills/dry-check/scripts/lib/testresults.mjs";
import { classicApi } from "../skills/dry-check/scripts/lib/typescript.mjs";
import { copyNodeModules } from "../skills/dry-check/scripts/lib/workspace.mjs";
import { contentSnapshot, FAKE_CLAUDE, makeFixture, NO_TS, readLines, runCli, typescriptDir } from "./helpers.mjs";

const passing = (results) => [...results].filter(([, x]) => x.passed === x.count).map(([k]) => k);
const results = (o) => new Map(Object.entries(o).map(([k, [count, passed]]) => [k, { count, passed, failed: count - passed }]));

test("an edit applies only when its text occurs once and lies in exactly one place, and it keeps the file's line endings", () => {
  const raw = "const a = 1;\r\nconst b = 2;\r\nconst c = 1;\r\n";
  const places = ["src/x.ts:1-1", "src/x.ts:2-2", "src/y.ts:3-3"];
  const plan = (edit) => planEdit({ file: "src/x.ts", ...edit }, { raw, places });
  assert.equal(plan({ old: "const a = 1;", new: "const a = 9;\nconst z = 0;" }).text, "const a = 9;\r\nconst z = 0;\r\nconst b = 2;\r\nconst c = 1;\r\n");
  assert.equal(plan({ old: "const a = 1;\nconst b = 2;", new: "const a = 1;\nconst b = 3;" }).text, raw.replace("b = 2", "b = 3"), "unchanged context in another place does not count");
  assert.ok(plan({ old: "const a = 1;\nconst b = 2;", new: "" }).problem, "two places");
  assert.ok(plan({ old: "const c = 1;", new: "const c = 2;" }).problem, "outside the places of the file");
  assert.ok(plan({ old: "= 1;", new: "= 2;" }).problem, "two occurrences");
  assert.ok(plan({ old: "nope", new: "x" }).problem);
  assert.ok(plan({ old: "const b = 2;\nconst c = 1;", new: "const b = 2;\nconst c = 5;" }).problem, "only unchanged context is in a place");
  assert.ok(planEdit({ file: "src/x.ts", old: "const b = 2;\n", new: "const b = 2;\nlog(b);\n" }, { raw, places: ["src/x.ts:2-2"] }).text, "an insertion at the edge");
  assert.ok(planEdit({ file: "src/x.ts", old: "const b = 2;\nconst c", new: "const b = 2;\nexport const c" }, { raw, places: ["src/x.ts:2-2"] }).problem, "the insertion changes the next line");
  assert.ok(plan({ old: "const a = 1;", new: "const a = 1;" }).problem);
});

test("an edit of comments, formatting or types only changes no behaviour; strings, operators, JSX text and declarations do", { skip: !typescriptDir() && NO_TS }, () => {
  const ts = classicApi(typescriptDir());
  const same = (a, b, file = "a.ts") => sameBehaviour(ts, file, a, b);
  assert.ok(same("export const a = [1, 2]; // one", "/* two */ export const a: number[] = [\n  1,\n  2\n];"));
  assert.ok(same("export const a = <p>x y</p>;", "export const a = (\n  <p>x y</p>\n);".replace(/[()]/g, "").replace("= \n", "= "), "a.tsx"));
  for (const [a, b] of [["f(1)", "f(2)"], ["x = -a", "x = +a"], ["let a = 1", "var a = 1"], ["/a b/.test(s)", "/a  b/.test(s)"], ["s = `a${b} c`", "s = `a${b}  c`"], ["a?.b()", "a.b()"], ["i++", "i--"], ["const { limit: max } = o", "const { limit = max } = o"], ["for (; a;) f()", "for (; ; a) f()"], ["for (a; ;) f()", "for (; a;) f()"], ["class A { [x]; }", "class A { static [x]; }"], ["function f({ a: b }) {}", "function f({ a = b }) {}"]]) {
    for (const file of ["a.ts", "a.js", "a.mjs", "a.jsx"]) assert.equal(same(a, b, file), false, `${file}: ${a}`);
  }
  assert.equal(same("export const a = <p>x y</p>;", "export const a = <p>x z</p>;", "a.jsx"), false);
});

test("TAP: a YAML block starts only after a result line, and its end marker may have trailing spaces", () => {
  const r = parseTestOutput("TAP version 13\nok 1 - a\n  ---\n  x: 1\n  ...  \nok 2 - b\nprinted\n  ---\nnot ok 3 - c\n").results;
  assert.deepEqual([passing(r), [...r.keys()]], [["a", "b"], ["a", "b", "c"]]);
});

test("TAP: nested names, equal names, skipped and todo tests, and result-like lines in diagnostics", () => {
  const nested = [
    "> script", "TAP version 13", "# ok 9 - printed by a test", "# Subtest: suite", "    # Subtest: child", "    ok 1 - child", "      ---", "      error: |-", "        ok 7 - quoted", "      ...",
    "    not ok 2 - other", "    1..2", "not ok 1 - suite", "# Subtest: other", "ok 2 - other", "ok 3 - later # SKIP not now", "not ok 4 - planned # TODO", "ok 5 - a \\# skip in the name", "1..5",
  ].join("\n");
  const { format, results: r } = parseTestOutput(nested);
  assert.equal(format, "tap");
  assert.deepEqual([...r.keys()], ["suite > child", "suite > other", "suite", "other", "later", "planned", "a # skip in the name"]);
  assert.deepEqual(passing(r), ["suite > child", "other", "a # skip in the name"]);
  const same = parseTestOutput("TAP version 13\nok 1 - x\nnot ok 2 - x\nok 3 - file.ts # time=1.2ms {\n    ok 1 - inner # time=0.1ms\n}\n").results;
  assert.deepEqual([same.get("x"), [...same.keys()]], [{ count: 2, passed: 1, failed: 1 }, ["x", "file.ts", "file.ts > inner"]]);
});

test("Jest-style JSON: names carry the file, only passed counts as passed, and text around the JSON line is ignored", () => {
  const json = { testResults: [
    { name: "/copy/a.test.ts", assertionResults: [{ fullName: "sums", status: "passed" }, { fullName: "later", status: "pending" }] },
    { name: "/copy/b.test.ts", assertionResults: [{ ancestorTitles: ["g"], title: "sums", status: "failed" }] },
  ] };
  const { format, results: r } = parseTestOutput(`> script\n${JSON.stringify(json)}\ndone`, (p) => p.replace("/copy/", ""));
  assert.equal(format, "jest-json");
  assert.deepEqual([passing(r), r.size], [["a.test.ts > sums"], 3]);
  assert.equal(parseTestOutput("5 passing"), null);
});

test("Jest-style JSON: all reports on the output count, also after other text on a line, and files that failed to load are named", () => {
  const report = (name, x) => JSON.stringify({ numTotalTests: 1, testResults: [{ name, ...x }] });
  const one = report("a.test.ts", { status: "passed", assertionResults: [{ fullName: "say \"}\"", status: "passed" }] });
  const two = report("b.test.ts", { status: "failed", message: "Cannot find module", assertionResults: [] });
  const r = parseTestOutput(`${one}\nlog without a line break ${two}> next`);
  assert.deepEqual([r.results.has('a.test.ts > say "}"'), r.unloaded], [true, ["b.test.ts"]]);
  assert.equal(parseTestOutput(two.slice(0, -4)), null);
});

const readRun = (o, code = 1) => ({ code, results: results(o) });
const known = (o) => { const r = baselineOf(readRun(o, 0), readRun(o, 0)); assert.equal(r.problem, undefined); return r; };

test("baseline: only tests that passed in both runs count; without readable results both runs must exit 0", () => {
  const base = baselineOf(readRun({ t: [1, 1], flaky: [1, 1], bad: [1, 0], twice: [2, 2] }), readRun({ t: [1, 1], flaky: [1, 0], bad: [1, 0], twice: [2, 2] }));
  assert.deepEqual([base.mode, [...base.tests.keys()], base.stable, base.unstable, base.failing], ["tests", ["t", "twice"], 2, 2, ["flaky", "bad"]]);
  assert.ok(baselineOf(readRun({ t: [1, 0] }), readRun({ t: [1, 1] })).problem);
  assert.equal(baselineOf({ code: 0, results: null }, { code: 0, results: null }).mode, "exit-code");
  assert.ok(baselineOf({ code: 0, results: null }, { code: 1, results: null }).problem);
  const unloaded = baselineOf({ ...readRun({ t: [1, 1] }), unloaded: ["x.test.ts"] }, readRun({ t: [1, 1] }));
  assert.ok(unloaded.problem && unloaded.names.includes("x.test.ts"));
});

test("a run is clean only when stable tests pass, nothing new fails, and an exit code that was 0 stays 0", () => {
  const base = baselineOf(readRun({ t: [1, 1], twice: [2, 2], bad: [1, 0] }), readRun({ t: [1, 1], twice: [2, 2], bad: [1, 0] }));
  const good = { t: [1, 1], twice: [2, 2], bad: [1, 0] };
  assert.deepEqual(runProblems(base, readRun(good)), [], "the exit code was not 0 before");
  assert.deepEqual(runProblems(base, readRun({ ...good, twice: [1, 1] })), ["twice"], "one of two tests of that name is missing");
  assert.deepEqual(runProblems(base, { code: 1, results: null }), ["t", "twice"]);
  assert.deepEqual(runProblems(base, readRun({ ...good, fresh: [1, 0] })), ["fresh"]);
  assert.deepEqual(runProblems(known({ t: [1, 1] }), readRun({ t: [1, 1] }, 1)), [EXIT_CODE_CHECK]);
  assert.deepEqual(runProblems(known({ t: [1, 1] }), readRun({ t: [1, 0] }, 1)), ["t"]);
  assert.deepEqual(runProblems(base, { timedOut: true, results: null }), [TIME_LIMIT_CHECK]);
});

test("one edit: a failure counts only when a second run confirms it and the unchanged copy still passes", async () => {
  const base = known({ t: [1, 1], u: [1, 1] });
  const ok = readRun({ t: [1, 1], u: [1, 1] }, 0), noT = readRun({ t: [1, 0], u: [1, 1] }), noU = readRun({ t: [1, 1] }), slow = { timedOut: true, results: null };
  const outcome = async (runs, unchanged = ok, baseline = base) => { const r = await tryRuns(baseline, async () => runs.shift(), async () => unchanged); return [r.drift ? "drift" : r.outcome, r.by, runs.length]; };
  assert.deepEqual(await outcome([ok, ok]), ["survived", undefined, 1]);
  assert.deepEqual(await outcome([noT, noT]), ["caught", "tests", 0]);
  assert.deepEqual(await outcome([noT, noT], noT), ["drift", undefined, 0]);
  assert.deepEqual(await outcome([slow, slow], slow), ["drift", undefined, 0]);
  assert.deepEqual(await outcome([slow, slow]), ["caught", "timeout", 0]);
  for (const runs of [[noT, noU], [noT, ok], [slow, noT], [noT, slow]]) assert.deepEqual(await outcome(runs), ["inconclusive", undefined, 0]);
  const exitOnly = baselineOf({ code: 0, results: null }, { code: 0, results: null }), pass = { code: 0, results: null }, fail = { code: 1, results: null };
  assert.equal((await outcome([pass], pass, exitOnly))[0], "inconclusive", "an exit code cannot show that the tests ran");
  assert.equal((await outcome([fail, fail], pass, exitOnly))[0], "caught");
  assert.equal((await outcome([fail, fail], fail, exitOnly))[0], "drift");
  assert.equal((await outcome([noT, noT], noU))[0], "caught", "another test failing on the unchanged copy says nothing about this one");
  assert.equal((await outcome([noT, noT], slow))[0], "drift");
  const exitChanged = readRun({ t: [1, 1], u: [1, 1] }, 1);
  assert.deepEqual([(await outcome([exitChanged, exitChanged]))[0], (await outcome([exitChanged, exitChanged], noU))[0]], ["caught", "drift"]);
});

test("a rerun tries again what was inconclusive, and what timed out when the limit is longer now", () => {
  const timedOut = { outcome: "caught", timed_out: true, timeout_seconds: 60 };
  assert.deepEqual([null, { outcome: "inconclusive" }, { outcome: "caught" }, { outcome: "survived" }].map((r) => stillOpen(r, 60000)), [true, true, false, false]);
  assert.deepEqual([60000, 61000, null].map((ms) => stillOpen(timedOut, ms)), [false, true, true]);
});

test("one rule: a surviving edit proves the hazard, all applicable edits caught clears it, anything else stays as read", () => {
  const state = (...outcomes) => ruleProof(outcomes.map((_, i) => i), (i) => outcomes[i] && { outcome: outcomes[i] }).state;
  assert.equal(state("caught", "survived", null), "slips-through");
  assert.equal(state("caught", "not-applicable"), "caught");
  assert.equal(state("caught", "inconclusive"), "unproven");
  assert.equal(state("not-applicable"), "no-usable-edit");
  assert.equal(state(), "no-usable-edit");
  assert.equal(state("caught", null), "not-tried");
  const final = (read) => ["slips-through", "caught", "unproven", "no-usable-edit", "not-tried"].map((s) => finalVerdict(read, s));
  assert.deepEqual(final("hazard"), ["hazard", CAUGHT_BY_RUNNING, "hazard", "hazard", "hazard"]);
  assert.deepEqual(final("tests-catch"), ["hazard", "tests-catch", "tests-catch", "tests-catch", "tests-catch"]);
});

test("restoring a copy removes stray files, folders and links, never through a link, and puts replaced files back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dry-check-stray-"));
  try {
    const root = join(dir, "root"), copy = join(dir, "copy"), outside = join(dir, "outside");
    const files = ["src/a.ts", "src/b.ts", "src/c.ts", "lib/d.ts"];
    for (const d of [outside, join(root, "src"), join(root, "lib"), join(root, "node_modules", "x")]) mkdirSync(d, { recursive: true });
    for (const f of files) writeFileSync(join(root, f), f);
    writeFileSync(join(outside, "keep"), "x");
    const copies = repositoryCopies({ root, files }, { kind: "none", config: "none", extra_files: [] }, {});
    await copies.create(copy);
    const link = (path) => symlinkSync(outside, path, process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(copy, "node_modules", "x", "cache"), "x");
    writeFileSync(join(copy, "stray"), "x");
    mkdirSync(join(copy, "src", "made"));
    link(join(copy, "src", "made", "linked"));
    rmSync(join(copy, "src", "a.ts"));
    mkdirSync(join(copy, "src", "a.ts"));
    writeFileSync(join(copy, "src", "a.ts", "inner"), "x");
    rmSync(join(copy, "src", "b.ts"));
    link(join(copy, "src", "b.ts"));
    rmSync(join(copy, "src", "c.ts"));
    linkSync(join(outside, "keep"), join(copy, "src", "c.ts"));
    rmSync(join(copy, "lib"), { recursive: true });
    link(join(copy, "lib"));
    await copies.restoreFiles(copy);
    assert.deepEqual([readdirSync(copy).sort(), readdirSync(join(copy, "src")).sort()], [["lib", "node_modules", "src"], ["a.ts", "b.ts", "c.ts"]]);
    for (const f of files) assert.equal(readFileSync(join(copy, f), "utf8"), f);
    assert.deepEqual([readdirSync(outside), readFileSync(join(outside, "keep"), "utf8")], [["keep"], "x"]);
    assert.equal(existsSync(join(copy, "node_modules", "x", "cache")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an edit is not written through a hard link the tests made", () => {
  const dir = mkdtempSync(join(tmpdir(), "dry-check-hard-"));
  try {
    writeFileSync(join(dir, "a.ts"), "original");
    linkSync(join(dir, "a.ts"), join(dir, "outside"));
    replaceFile(join(dir, "a.ts"), "edited");
    assert.deepEqual(["a.ts", "outside"].map((f) => readFileSync(join(dir, f), "utf8")), ["edited", "original"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the test command gets CI and no agent variables, and only a type check of the repository itself is used", () => {
  assert.deepEqual(testEnv({ PATH: "p", CLAUDE_X: "1", anthropic_api_key: "k" }), { PATH: "p", CI: "1" });
  assert.equal(ownTypeCheck({ kind: "generated", args: [] }).kind, "none");
  assert.deepEqual(ownTypeCheck({ kind: "jsconfig", config: "jsconfig.json", args: ["--checkJs"] }).args, []);
});

test("a command that leaves a process behind holding its output still ends after the time limit", async () => {
  const code = "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit', detached: true }).unref()";
  const t0 = Date.now();
  const p = await runProcess(process.execPath, ["-e", code], { timeoutMs: 1000 });
  assert.equal(p.timedOut, true);
  assert.ok(Date.now() - t0 < 15000);
});

test("links to files in node_modules/.bin are recreated inside the copy when asked for", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dry-check-bin-"));
  try {
    const nm = join(dir, "repo", "node_modules"), copy = join(dir, "copy");
    mkdirSync(join(nm, ".bin"), { recursive: true });
    mkdirSync(join(nm, "runner"));
    writeFileSync(join(nm, "runner", "cli.js"), "original");
    try {
      symlinkSync(join(nm, "runner", "cli.js"), join(nm, ".bin", "runner"), "file");
    } catch (e) {
      if (e.code !== "EPERM") throw e;
      t.skip("this account cannot create links to files");
      return;
    }
    assert.equal((await copyNodeModules(join(dir, "repo"), copy, { fileLinks: true })).links, 1);
    writeFileSync(join(copy, "node_modules", ".bin", "runner"), "written through the link");
    assert.equal(readFileSync(join(copy, "node_modules", "runner", "cli.js"), "utf8"), "written through the link");
    assert.equal(readFileSync(join(nm, "runner", "cli.js"), "utf8"), "original");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const needsTs = { skip: !typescriptDir() && NO_TS };
const TEST_COMMAND = "node --test --test-reporter=tap test/total.test.mjs";
const TEST_FILE = `import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
const js = ts.transpileModule(readFileSync("src/orders.ts", "utf8"), { compilerOptions: { module: "esnext", target: "es2020" } }).outputText;
const { orderTotal } = await import("data:text/javascript," + encodeURIComponent(js));
mkdirSync("node_modules/.cache", { recursive: true });
appendFileSync("node_modules/.cache/runs", "x");
const runs = readFileSync("node_modules/.cache/runs", "utf8").length;
mkdirSync("stray/folder", { recursive: true });
if (process.env.DELETE_FILE && runs === 3) rmSync(process.env.DELETE_FILE);
if (process.env.LEAVE_PROCESS) spawn(process.execPath, ["-e", "setTimeout(() => {}, 12000)"], { detached: true, stdio: "ignore" }).unref();
test("service", () => assert.ok(runs <= Number(process.env.FAIL_AFTER ?? "1000")));
writeFileSync("stray.txt", "left by the tests");
test("member discount", () => assert.equal(orderTotal([{ price: 5000, quantity: 2 }], true), 10260));
test("already failing", () => assert.equal(1, 2));
`;
const EDIT = {
  ordersDiscount: { file: "src/orders.ts", old: "subtotal * 0.05", new: "subtotal * 0.06", why: "raise the discount" },
  invoicesDiscount: { file: "src/invoices.ts", old: "subtotal * 0.05", new: "subtotal * 0.06", why: "raise the discount" },
  ordersType: { file: "src/orders.ts", old: "return Math.round(taxed);", new: "return String(taxed);", why: "return text" },
  ordersRetry: { file: "src/orders.ts", old: "ORDER_RETRY_LIMIT = 7311", new: "ORDER_RETRY_LIMIT = 7312", why: "retry more" },
  missing: { file: "src/orders.ts", old: "not in the file", new: "x", why: "" },
};

const removeWhenFree = (dir) => {
  for (let k = 0; ; k++) {
    try {
      return rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      if (k === 40) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
};

const inProveFixture = (edits, extra, fn) => () => {
  const f = makeFixture();
  const base = ["--root", f.repo, "--out", f.out];
  const work = join(f.tmp, "work");
  const env = { DRY_CHECK_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_LOG: join(f.tmp, "calls.jsonl"), FAKE_KEEP_ALL: "1", FAKE_EDITS: JSON.stringify(edits), NODE_TEST_CONTEXT: undefined, TMPDIR: work, TEMP: work, TMP: work, ...extra };
  try {
    mkdirSync(join(f.repo, "test"));
    writeFileSync(join(f.repo, "test", "total.test.mjs"), TEST_FILE);
    const cli = (args, more = {}) => runCli([args[0], ...base, ...args.slice(1)], { ...env, ...more });
    const ok = (args, more) => { const r = cli(args, more); assert.equal(r.code, 0, r.stdout + r.stderr); return r.json; };
    ok(["scan"]);
    ok(["run", "--max-usd", "20"]);
    fn({ ...f, copies: () => readdirSync(join(work, "dry-check-work")), cli, ok, report: () => JSON.parse(readFileSync(join(f.out, "report.json"), "utf8")), rows: () => readLines(join(f.out, "prove", "results.jsonl")), calls: () => readLines(env.FAKE_CLAUDE_LOG) });
  } finally {
    removeWhenFree(f.tmp);
  }
};

test("prove: one edit is caught, one slips through, a rule read as caught by tests becomes a hazard, and a rerun resumes, also after another command", needsTs, inProveFixture({ hazard: [EDIT.ordersDiscount, EDIT.invoicesDiscount], "tests-catch": [EDIT.ordersRetry] }, {}, ({ cli, ok, repo, report, rows, calls, copies }) => {
  assert.equal(report().summary.prove.state, "not-run");
  assert.equal(report().summary.rules.hazards, 1);
  const refused = cli(["prove"]);
  assert.equal(refused.code, 1);
  assert.match(refused.json.error, /--test-command/);
  const unreadable = cli(["prove", "--test-command", 'node -e "process.exit(1)"']);
  assert.equal(unreadable.code, 2);
  assert.match(unreadable.json.error, /--tap/);
  assert.equal(rows().length, 0);

  const before = contentSnapshot(repo), paid = calls().length;
  const run = ok(["prove", "--test-command", TEST_COMMAND]);
  assert.deepEqual([run.stopped, run.prove.rules.slips_through, run.prove.edits.caught, run.prove.edits.slipped], [null, 2, 1, 2]);
  assert.deepEqual([run.prove.run.results_from, run.prove.run.baseline_seconds.length], ["tap", 2]);
  assert.deepEqual(rows().find((r) => r.outcome === "caught").tests.filter((t) => /member discount/.test(t)).length, 1);
  assert.deepEqual(contentSnapshot(repo), before);
  assert.equal(existsSync(join(repo, "node_modules", ".cache")), false);
  assert.deepEqual(copies(), []);
  assert.equal(calls().length, paid, "prove makes no AI call");
  const { summary, rules } = report();
  assert.deepEqual([summary.prove.state, summary.rules.hazards, summary.rules.dropped], ["complete", 2, {}]);
  assert.deepEqual(rules.map((r) => [r.read_verdict, r.proof.state]).sort(), [["hazard", "slips-through"], ["tests-catch", "slips-through"]]);
  assert.equal(summary.rules.hazards_per_10k_lines, Math.round(200000 / summary.rules.source_lines) / 10);

  const exitOnly = ok(["prove", "--test-command", 'node -e "0"']).prove;
  assert.deepEqual([exitOnly.rules.slips_through, exitOnly.rules.unproven, exitOnly.edits.inconclusive], [0, 2, 3]);
  assert.equal(report().summary.prove.test_command, exitOnly.test_command);

  const n = rows().length;
  const again = ok(["prove", "--test-command", TEST_COMMAND]);
  assert.deepEqual([rows().length, again.prove.rules, again.prove.run], [n, run.prove.rules, run.prove.run]);
}));

test("prove: a rule whose applicable edits are all caught is no hazard any more, by the type check or by the tests", needsTs, inProveFixture({ hazard: [EDIT.missing, EDIT.ordersType, EDIT.ordersDiscount], "tests-catch": "none" }, { FAKE_DIVERGED: "hazard" }, ({ ok, report, rows }) => {
  const run = ok(["prove", "--test-command", TEST_COMMAND]);
  assert.deepEqual(run.prove.rules, { total: 2, tried: 1, slips_through: 0, caught: 1, unproven: 0, no_usable_edit: 1, not_tried: 0 });
  assert.deepEqual(rows().map((r) => [r.outcome, r.by]), [["not-applicable", undefined], ["caught", "types"], ["caught", "tests"]]);
  const { summary, rules, differing, caught_by_running: caught } = report();
  assert.equal(caught.length, 1);
  assert.deepEqual([rules.length, summary.rules.dropped], [0, { [CAUGHT_BY_RUNNING]: 1, "tests-catch": 1 }]);
  assert.deepEqual(differing.map((r) => r.verdict), [CAUGHT_BY_RUNNING], "the difference today is still reported");
}));

test("prove: when the unchanged copy stops passing, the run aborts and records nothing for that edit; a rerun continues", needsTs, inProveFixture({ hazard: [EDIT.ordersDiscount] }, {}, ({ ok, rows, report }) => {
  const drifted = ok(["prove", "--test-command", TEST_COMMAND], { FAIL_AFTER: "2" });
  assert.ok(drifted.stopped);
  assert.deepEqual([rows().length, drifted.prove.complete, report().summary.prove.state, report().summary.rules.hazards], [0, false, "partial", 1]);
  const again = ok(["prove", "--test-command", TEST_COMMAND]);
  assert.deepEqual([again.stopped, again.prove.rules.caught, report().summary.prove.state], [null, 1, "complete"]);
}));

test("prove: when the tests delete a source file of the repository, the reason of the abort is still returned", needsTs, inProveFixture({ hazard: [EDIT.ordersDiscount] }, {}, ({ ok, repo, rows, copies }) => {
  const run = ok(["prove", "--test-command", TEST_COMMAND], { DELETE_FILE: join(repo, "src", "orders.ts") });
  assert.ok(run.stopped && run.prove.aborted);
  assert.deepEqual([run.error, run.prove.complete, rows().length, copies()], [undefined, false, 0, []]);
}));

test("prove: a process the tests leave running does not lose the result, and a copy that cannot be removed is named", needsTs, inProveFixture({ hazard: [EDIT.invoicesDiscount] }, {}, ({ ok, report, copies }) => {
  const run = ok(["prove", "--test-command", TEST_COMMAND], { LEAVE_PROCESS: "1" });
  assert.deepEqual([run.stopped, run.prove.rules.slips_through, report().summary.prove.state], [null, 1, "complete"]);
  const left = copies();
  assert.equal(Boolean(run.warning), left.length > 0);
  for (const name of left) assert.ok(run.warning.includes(name));
}));

test("rot answers from before 0.4.0, without a shape, are asked again and counted by the estimate", needsTs, inProveFixture({}, {}, ({ ok, out, calls }) => {
  const path = join(out, "rot", "results.jsonl"), asked = () => calls().filter((c) => c.kind === "rot").length;
  writeFileSync(path, readLines(path).map(({ shape, differs, ...r }) => JSON.stringify(r)).join("\n") + "\n");
  const n = asked();
  assert.equal(ok(["estimate"]).stages.rot.calls, 2);
  ok(["run", "--max-usd", "20"]);
  assert.equal(asked(), n + 2);
}));

test("the rot answer says in a field of its own whether the copies differ today", () => {
  assert.equal(differenceToday({ differs_today: false, differs: "No visible difference." }), "");
  assert.equal(differenceToday({ differs_today: true, differs: "\u7a0e\u7387" }), "\u7a0e\u7387");
  assert.ok(differenceToday({ differs_today: true, differs: "" }));
  assert.equal(differenceToday({ differs: "" }), "");
});

for (const [reason, reported] of [["external-spec", 1], ["test-fixture", 0]]) {
  test(`a group the rot stage drops as ${reason} with a difference today ${reported ? "reaches" : "does not reach"} the rules stage and the report`, needsTs, inProveFixture({}, { FAKE_KEEP_ALL: "", FAKE_DIFFERS: "one copy retries once more", FAKE_DROP_REASON: reason, FAKE_DIVERGED: "tests-catch" }, ({ out, calls, report, ok }) => {
    const { summary, differing } = report();
    assert.deepEqual([summary.dropped, summary.rules.findings, differing.length], [{ [reason]: 1 }, 1 + reported, reported]);
    assert.equal(calls().filter((c) => c.kind === "check").length, 1 + reported);
    assert.equal(ok(["estimate"]).total_usd, 0);
    if (!reported) return;
    assert.deepEqual([differing[0].verdict, differing[0].diverged.length, summary.rules.diverged, summary.rules.diverged_hazards], ["tests-catch", 1, 1, 0]);
    assert.ok(readFileSync(join(out, "report.md"), "utf8").includes(differing[0].diverged[0].difference));
  }));
}
