import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { askAll } from "../skills/dry-check/scripts/lib/ask.mjs";
import { Spend } from "../skills/dry-check/scripts/lib/claude.mjs";
import { gitInvocation, isInside } from "../skills/dry-check/scripts/lib/files.mjs";
import { compareRules } from "../skills/dry-check/scripts/lib/report.mjs";
import { freeName, gitVersionOk, historyBuilder, clusterPlan, VERIFY_MATCH, mergeRanges, parseGroups, parseVerify, settleGroups, validPlaces } from "../skills/dry-check/scripts/lib/rules.mjs";
import { contentSnapshot, FAKE_CLAUDE, makeFixture, NO_TS, readLines, runCli, typescriptDir } from "./helpers.mjs";

const needsTs = { skip: !typescriptDir() && NO_TS };
const toolsOf = (c) => c.args[c.args.indexOf("--tools") + 1];
const report = (out) => JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
const inFixture = (fn) => () => {
  const f = makeFixture();
  const log = join(f.tmp, "calls.jsonl");
  const base = ["--root", f.repo, "--out", f.out];
  const env = { DRY_CHECK_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_LOG: log, FAKE_KEEP_ALL: "1" };
  try {
    assert.equal(runCli(["scan", ...base]).code, 0);
    fn({
      ...f, calls: (kind) => readLines(log).filter((c) => !kind || c.kind === kind),
      cli: (args, extra = {}) => {
        const r = runCli([args[0], ...base, ...args.slice(1)], { ...env, ...extra });
        assert.equal(r.code, 0, r.stdout + r.stderr);
        return r.json;
      },
      raw: (args) => runCli([args[0], ...base, ...args.slice(1)], env),
    });
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
};

test("grouping replies: every id ends in exactly one group whatever the model answers", () => {
  const ids = ["F1", "F2", "F3", "F4"];
  assert.deepEqual(settleGroups([["F1", "F3"], ["F3", "F2"], ["F9"], "F4"], ids), [["F1", "F3"], ["F2"], ["F4"]]);
  assert.deepEqual(settleGroups([["F2", "F2"]], ids), [["F2"], ["F1"], ["F3"], ["F4"]]);
  assert.equal(settleGroups([["X"]], ids), null, "a reply without a single known id is no answer");
  assert.equal(parseGroups("no json", ids), null);
  assert.deepEqual(parseGroups('text\n{"groups": [["F1","F2"],["F3"],["F4"]]}', ids), [["F1", "F2"], ["F3"], ["F4"]]);
});

test("more findings than fit one grouping call are grouped in chunks, and the groups are grouped again", () => {
  const n = 300;
  const findings = Array.from({ length: n }, (_, i) => ({ id: `id${String(i).padStart(3, "0")}`, places: [`src/f${i}.ts:1-2`, `src/g${i}.ts:1-2`], rule: `rule ${i % 2}` }));
  const cache = new Map(), opts = { cache, fails: new Map(), model: "m" };
  const answer = (q) => cache.set(q.key, [0, 1].map((k) => q.ids.filter((_, i) => q.items[i].rules[0] === `rule ${k}`)));
  const first = clusterPlan(findings, opts);
  assert.ok(first.groups === null && first.open.length > 1);
  assert.deepEqual(first.open.flatMap((q) => q.items.map((x) => x.findings[0].id)).sort(), findings.map((f) => f.id));
  first.open.forEach(answer);
  const second = clusterPlan(findings, opts);
  assert.equal(second.open.length, 1);
  second.open.forEach(answer);
  const done = clusterPlan(findings, opts);
  assert.equal(done.groups.length, 2);
  assert.deepEqual(done.groups.flatMap((g) => g.findings.map((f) => f.id)).sort(), findings.map((f) => f.id));
  assert.ok(clusterPlan(findings, { ...opts, model: "other" }).open.length > 1, "another model is asked again");
});

test("places: overlapping and adjacent ranges of a file merge; places that do not exist are refused", () => {
  assert.deepEqual(mergeRanges(["b.ts:5-9", "a.ts:20-30", "a.ts:1-5", "a.ts:6-8", "a.ts:25-40", "a.ts:10-11"]), ["a.ts:1-8", "a.ts:10-11", "a.ts:20-40", "b.ts:5-9"]);
  const lines = (f) => (f === "src/a.ts" ? 10 : 0);
  assert.deepEqual(validPlaces(["./src/a.ts:3", "src\\a.ts:8-10", "src/a.ts:9-11", "src/a.ts:5-4", "src/none.ts:1-1", "a.ts", 7], lines), ["src/a.ts:3-3", "src/a.ts:8-10"]);
});

test("check replies: a hazard needs two existing places, a divergence needs a place, a difference and a scenario and is kept for every verdict", () => {
  const lines = () => 10;
  const reply = (x) => JSON.stringify({ verdict: "hazard", rule: "r", reason: "", breaks: "b", risk: "medium", places: ["a.ts:1-2", "b.ts:1-2"], diverged: [], ...x });
  const good = { places: ["a.ts:1-1", "b.ts:1-1"], difference: "|| against ??", scenario: "an empty value" };
  const x = parseVerify(reply({ diverged: [good, { ...good, scenario: "" }, { ...good, places: ["a.ts:90-91"] }, null] }), lines);
  assert.deepEqual([x.diverged.length, x.diverged_rejected, x.risk], [1, 3, "medium"]);
  assert.equal(parseVerify(reply({ risk: "low" }), lines).risk, "medium", "a hazard has no low risk");
  assert.equal(parseVerify(reply({ places: ["a.ts:1-2", "b.ts:50-60"] }), lines), null);
  assert.equal(parseVerify(reply({ verdict: "maybe" }), lines), null);
  const wiring = parseVerify(reply({ verdict: "wiring", diverged: [good] }), lines);
  assert.deepEqual([wiring.places, wiring.diverged.length, wiring.edits], [[], 1, []]);
  const edit = { file: "./a.ts", old: "x\r\ny", new: "z", why: "w" };
  const caught = parseVerify(reply({ verdict: "tests-catch", places: [], edits: [edit, { ...edit, old: "" }, null, { ...edit, new: 5 }, edit, edit, edit] }), lines);
  assert.deepEqual([caught.edits.length, caught.edits_rejected.length, caught.edits[0].file, caught.edits[0].old], [3, 4, "a.ts", "x\ny"]);
  const twoLines = (first) => parseVerify(`${first}\n${reply({ diverged: [good] })}`, lines);
  assert.equal(twoLines(JSON.stringify({ edits: [edit] })).edits.length, 1);
  const broken = twoLines('{"edits": [{"file": "a.ts", "old": "say "x"", "new": "y"}]}');
  assert.deepEqual([broken.verdict, broken.diverged.length, broken.edits.length, broken.edits_rejected.length], ["hazard", 1, 0, 1], "a broken line of edits loses only the edits");
  assert.deepEqual(parseVerify(reply({ edits: "none" }), lines).edits, [], "an unusable edit list leaves the answer valid");
});

test("report order: divergence first, then risk", () => {
  const rule = (name, risk, differs) => ({ name, risk, places: [{ file: `${name}.ts`, start: 1 }], diverged: differs ? [{}] : [] });
  const sorted = [rule("a", "high"), rule("c", "medium", true), rule("d", "high", true), rule("e", "medium")].sort(compareRules);
  assert.deepEqual(sorted.map((r) => r.name), ["d", "c", "a", "e"]);
});

test("rules stage: one entry per hazard, read-only calls in a copy, and no new call on a rerun", needsTs, inFixture(({ cli, calls, repo, out, tmp }) => {
  writeFileSync(join(repo, "src", "CLAUDE.md"), "agent notes");
  writeFileSync(join(repo, ".env"), "SECRET=1");
  const before = contentSnapshot(repo);
  const run = cli(["run", "--max-usd", "20"], { FAKE_DIVERGED: "hazard" });
  assert.equal(run.stopped, null);
  assert.deepEqual([calls("group").length, calls("check").length], [1, 2]);
  assert.ok(calls("group").every((c) => toolsOf(c) === ""));
  for (const c of calls("check")) {
    assert.equal(toolsOf(c), "Read,Grep,Glob");
    assert.equal(c.args[c.args.indexOf("--permission-mode") + 1], "dontAsk");
    assert.ok(!c.args.some((a) => /Edit|Write|Bash/.test(a)));
    assert.ok(c.args.includes("--strict-mcp-config") && c.hooksDisabled);
    assert.ok(!isInside(tmp, c.cwd) && existsSync(dirname(c.cwd)) === false);
    assert.deepEqual([c.agentFiles, c.envFiles, c.nodeModules, c.hasSource], [[], [], false, true]);
  }
  const { summary, rules } = report(out);
  assert.deepEqual([summary.rules.state, summary.rules.rules, summary.rules.hazards, summary.rules.diverged, summary.rules.findings], ["complete", 2, 1, 1, 2]);
  assert.deepEqual(summary.rules.dropped, { "tests-catch": 1 });
  assert.equal(summary.rules.hazards_per_10k_lines, Math.round(100000 / summary.rules.source_lines) / 10);
  assert.equal(rules[0].evidence, "merge");
  assert.equal(rules[0].places.length, 2);
  assert.match(rules[0].diverged[0].basis, /not reproduced/);
  assert.equal(readFileSync(join(out, "report.md"), "utf8").match(/^## /gm).length, 1);
  assert.deepEqual(contentSnapshot(repo), before);

  const n = calls().length;
  const again = cli(["run", "--max-usd", "20"]);
  assert.deepEqual([again.stopped, calls().length, again.estimate_left.total_usd], [null, n, 0]);
  assert.equal(cli(["report"]).summary.rules.state, "complete");
}));

test("the cap stops the rules stage, the report says so, and a higher cap continues from the grouping", needsTs, inFixture(({ cli, raw, calls, out }) => {
  const early = raw(["run", "--max-usd", "5", "--stages", "rules,typo"]);
  assert.equal(early.code, 1);
  cli(["run", "--max-usd", "5", "--stages", "judge,merge"]);
  assert.match(raw(["run", "--max-usd", "5", "--stages", "rules"]).json.error, /rot/);
  const before = cli(["run", "--max-usd", "5", "--stages", "rot"]);
  const notRun = readFileSync(join(out, "report.md"), "utf8");
  assert.match(notRun, /rules stage has not run/);
  assert.equal(notRun.match(/^## /gm).length, 2, "the rot findings are still listed");

  const spent = readLines(join(out, "ai-calls.jsonl")).reduce((a, r) => a + r.cost, 0);
  assert.equal(before.stopped, null);
  const capped = cli(["run", "--max-usd", String(spent + 0.21)], { FAKE_CLAUDE_COST: "0.15" });
  assert.equal(capped.stopped, "cap reached");
  assert.deepEqual([calls("group").length, calls("check").length], [1, 0]);
  assert.equal(capped.estimate_left.stages.rules.calls, 2);
  assert.match(readFileSync(join(out, "report.md"), "utf8"), /rules stage has not finished: 0 of 2/);

  assert.equal(cli(["run", "--max-usd", "20"]).stopped, null);
  assert.deepEqual([calls("group").length, calls("check").length], [1, 2]);
}));

test("a grouping call without a usable answer stops the stage before any check call, and a later run asks again", needsTs, inFixture(({ cli, calls }) => {
  const failed = cli(["run", "--max-usd", "20"], { FAKE_GROUP_FAIL: "1" });
  assert.match(failed.stopped, /^aborted: a grouping call/);
  assert.deepEqual([calls("group").length, calls("check").length], [3, 0]);
  assert.equal(cli(["run", "--max-usd", "20"]).stopped, null);
  assert.equal(calls("check").length, 2);
}));

test("a report before the stages have run or finished never counts merge or rules as complete", needsTs, inFixture(({ cli }) => {
  const states = () => { const s = cli(["report"]).summary; return [s.merge.state, s.rules.state]; };
  assert.deepEqual(states(), ["not-run", "not-run"]);
  assert.equal(cli(["run", "--max-usd", "0.025", "--stages", "judge"]).stopped, "cap reached");
  assert.deepEqual(states(), ["not-run", "not-run"]);
  const none = { FAKE_PLANTED: "none-such" };
  cli(["run", "--max-usd", "20", "--stages", "judge,rot,rules"], none);
  assert.deepEqual([cli(["report"]).summary.merge.pairs, ...states()], [0, "not-run", "complete"]);
  cli(["run", "--max-usd", "20"], none);
  assert.deepEqual(states(), ["complete", "complete"]);
}));

test("rules without rot is refused before any paid call when the command also runs judge or merge, or the judge is unfinished", needsTs, inFixture(({ raw, calls }) => {
  for (const stages of ["judge,rules", "judge,merge,rules", "merge,rules", "rules", "rot,rules"]) {
    const r = raw(["run", "--max-usd", "20", "--stages", stages]);
    assert.ok(r.code === 1 && r.json.error, stages);
  }
  assert.equal(calls().length, 0);
}));

test("a later report keeps the state of the last run for items that gave up, and a later run asks them again", needsTs, inFixture(({ cli, calls, out }) => {
  const run = cli(["run", "--max-usd", "20"], { FAKE_CHECK_FAIL: "1" });
  assert.deepEqual([run.stages.rules.gave_up, run.stages.rules.unsettled, calls("check").length], [2, 0, 6]);
  const atEnd = report(out).summary;
  assert.equal(atEnd.rules.gave_up, 2);
  assert.deepEqual(cli(["report"]).summary, atEnd);
  assert.deepEqual(report(out).summary, atEnd);
  const next = cli(["run", "--max-usd", "20", "--stages", "rules"]);
  assert.deepEqual([next.stages.rules.answered, next.stages.rules.gave_up, calls("check").length], [2, 0, 8]);
}));

test("estimate, report and run use the model of the last rules run unless --rules-model is given", needsTs, inFixture(({ cli, calls }) => {
  cli(["run", "--max-usd", "20", "--rules-model", "haiku"]);
  const n = calls().length;
  assert.equal(cli(["estimate"]).stages.rules.calls, 0);
  assert.equal(cli(["report"]).summary.rules.state, "complete");
  assert.ok(cli(["estimate", "--rules-model", "sonnet"]).stages.rules.grouping_calls > 0);
  cli(["run", "--max-usd", "20"]);
  assert.equal(calls().length, n);
}));

test("without a rules run the rules state is not-run even when the rot stage kept nothing", needsTs, inFixture(({ cli }) => {
  const none = { FAKE_PLANTED: "none-such", FAKE_SAME: "none-such" };
  const state = () => { const s = cli(["report"]).summary.rules; return [s.state, s.findings, s.hazards_per_10k_lines]; };
  cli(["run", "--max-usd", "20", "--stages", "judge,merge,rot"], none);
  assert.deepEqual(state(), ["not-run", 0, null]);
  cli(["run", "--max-usd", "20"], none);
  assert.deepEqual(state(), ["complete", 0, 0]);
}));

test("a merge stage that gave up on every pair is reported as partial, not as skipped", needsTs, inFixture(({ cli }) => {
  const run = cli(["run", "--max-usd", "20", "--stages", "judge,merge"], { FAKE_MERGE_BREAK: "1", FAKE_FIX_FAIL: "1" });
  assert.deepEqual([run.stages.merge.pairs, run.stages.merge.gave_up], [1, 1]);
  const { merge } = cli(["report"]).summary;
  assert.deepEqual(merge, { state: "partial", pairs: 1, without_result: 1 });
}));

test("a report written after an early stop equals a later report, and stages that did not start keep their last run", needsTs, inFixture(({ cli, out }) => {
  const first = cli(["run", "--max-usd", "20"], { FAKE_NO_ANSWER: "rot:retry limit", FAKE_CHECK_FAIL: "1" });
  assert.deepEqual([first.stages.rot.gave_up, first.stages.rules.gave_up], [1, 1]);
  const spent = readLines(join(out, "ai-calls.jsonl")).reduce((a, r) => a + r.cost, 0);
  const runs = () => JSON.parse(readFileSync(join(out, "runs.json"), "utf8"));
  const before = runs();
  const stopped = cli(["run", "--max-usd", String(spent + 0.001)]);
  assert.equal(stopped.stopped, "cap reached");
  const atEnd = report(out).summary;
  assert.deepEqual([atEnd.unsettled, atEnd.rules.gave_up, atEnd.rules.unsettled], [1, 1, 0]);
  assert.deepEqual(cli(["report"]).summary, atEnd);
  assert.notEqual(runs().rot, before.rot);
  assert.equal(runs().rules, before.rules);
}));

test("a pair or group that gave up adds its retry to the estimate, and the later stages keep their cached state", needsTs, inFixture(({ cli }) => {
  const calls = () => Object.values(cli(["estimate"]).stages).map((s) => s.calls);
  const run = cli(["run", "--max-usd", "20"], { FAKE_NO_ANSWER: "judge:src/orders.ts:6-6" });
  const open = run.stages.judge.gave_up;
  assert.ok(open > 0);
  assert.deepEqual(calls(), [open, 0, 0, 0]);
  cli(["run", "--max-usd", "20"], { FAKE_NO_ANSWER: "rot:retry limit" });
  assert.deepEqual(calls(), [0, 0, 1, 0]);
}));

test("a stage stopped before its pairs used up their tries still projects the later stages", needsTs, inFixture(({ cli, out }) => {
  const total = () => Object.values(cli(["estimate"]).stages).slice(1).reduce((n, s) => n + s.calls, 0);
  const fresh = total();
  assert.ok(fresh > 0);
  cli(["run", "--max-usd", "20", "--stages", "judge"], { FAKE_NO_ANSWER: "judge:" });
  const path = join(out, "judge", "failures.jsonl");
  const first = new Map();
  for (const line of readFileSync(path, "utf8").trim().split("\n")) {
    const { key, hash } = JSON.parse(line);
    if (!first.has(key + hash)) first.set(key + hash, line);
  }
  writeFileSync(path, [...first.values()].join("\n") + "\n");
  assert.equal(total(), fresh);
}));

test("check results of another rules model are not reused, and each model keeps its own", needsTs, inFixture(({ cli, calls }) => {
  const checks = (model) => { cli(["run", "--max-usd", "20", "--rules-model", model]); return calls("check").length; };
  assert.deepEqual([checks("haiku"), checks("sonnet"), checks("haiku")], [2, 4, 4]);
}));

test("a rules status without a model falls back to the default model", needsTs, inFixture(({ cli, out }) => {
  cli(["run", "--max-usd", "20"]);
  const path = join(out, "rules", "status.json");
  const { model, ...rest } = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(model, "sonnet");
  writeFileSync(path, JSON.stringify(rest));
  assert.equal(cli(["report"]).summary.rules.state, "complete");
  assert.equal(cli(["estimate"]).stages.rules.calls, 0);
}));

const noGit = spawnSync("git", ["--version"]).status !== 0 && "git is not installed";
const gitIn = (cwd, ...args) => {
  const p = spawnSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
  assert.equal(p.status, 0, p.stderr);
};

test("each check call gets the history of its places in the work copy; outside git there is none", { skip: (!typescriptDir() && NO_TS) || noGit }, inFixture(({ cli, calls, repo }) => {
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  gitIn(repo, "init", "-q");
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "Add orders and invoices");
  const orders = join(repo, "src", "orders.ts");
  writeFileSync(orders, readFileSync(orders, "utf8").replace("subtotal * 0.05", "subtotal * 0.06"));
  gitIn(repo, "commit", "-q", "-am", "Raise the member discount in orders only");
  cli(["scan"]);
  cli(["run", "--max-usd", "20"]);
  const checks = calls("check");
  assert.equal(checks.length, 2);
  for (const c of checks) {
    assert.ok(c.history, "a history file is named in the prompt and exists in the copy");
    assert.equal(c.history.match(/^## src\//gm).length, 2);
  }
  assert.ok(checks.some((c) => /Raise the member discount in orders only/.test(c.history) && /-.*subtotal \* 0\.05/.test(c.history) && /\+.*subtotal \* 0\.06/.test(c.history)));
}));

test("history: none outside git, literal bracketed paths, CRLF checkouts count as unchanged, edited files get no history", { skip: noGit }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "dry-check-history-"));
  try {
    assert.equal(await historyBuilder(dir)(["a.ts:1-2"]), null);
    const file = join(dir, "src", "app", "[id]", "route.ts");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(join(dir, "src", "app", "x.ts"), "other\n");
    writeFileSync(file, "export const a = 1;\nexport const b = 2;\n");
    gitIn(dir, "init", "-q");
    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-q", "-m", "Add the route");
    const place = "src/app/[id]/route.ts:1-2";
    const plain = await historyBuilder(dir)([place]);
    assert.match(plain, /^- \w+ \S+ Add the route$/m);
    writeFileSync(file, "export const a = 1;\r\nexport const b = 2;\r\n");
    assert.match(await historyBuilder(dir)([place]), /Add the route/);
    assert.equal(await historyBuilder(dir)([place], () => true), null, "a stopping stage gets no history");
    writeFileSync(file, "export const a = 9;\nexport const b = 2;\n");
    assert.equal(await historyBuilder(dir)([place]), null, "the only place has uncommitted changes");
    assert.match(await historyBuilder(dir)([place, "src/app/x.ts:1-1"]), /uncommitted changes; history not shown/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the version gate needs git 2.38 or later", () => {
  assert.deepEqual(["git version 2.52.0.windows.1", "git version 2.38.0", "git version 2.37.9", "git version 1.99", ""].map(gitVersionOk), [true, true, false, false, false]);
});

test("prices and budgets of check calls average only calls of the current question shape", () => {
  const dir = mkdtempSync(join(tmpdir(), "dry-check-ledger-"));
  try {
    const path = join(dir, "ai-calls.jsonl");
    writeFileSync(path, [{ stage: "rules", cost: 0.5 }, { stage: "rules", cost: 0.1, ...VERIFY_MATCH }].map((r) => JSON.stringify(r)).join("\n"));
    const spend = new Spend(path, Infinity);
    assert.deepEqual([spend.typical("rules", 9, VERIFY_MATCH), spend.typical("rules", 9)], [0.1, 0.3]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("git runs without a pager, network transports, lazy fetch, fsmonitor or external diff", () => {
  const g = gitInvocation(["log"], { PATH: "x" });
  assert.equal(g.args[0], "--no-pager");
  for (const c of ["protocol.allow=never", "core.fsmonitor=false", "diff.external="]) assert.ok(g.args.some((a, i) => a === c && g.args[i - 1] === "-c"), c);
  assert.deepEqual([g.env.GIT_NO_LAZY_FETCH, g.env.GIT_PROTOCOL_FROM_USER, g.env.GIT_ALLOW_PROTOCOL, g.env.GIT_OPTIONAL_LOCKS, g.env.GIT_LITERAL_PATHSPECS, g.env.PATH, g.args.at(-1)], ["1", "0", "", "0", "1", "x", "log"]);
});

test("after the failure streak aborts, a worker still waiting for its prompt starts no paid call", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "dry-abort-"));
  const saved = { bin: process.env.DRY_CHECK_CLAUDE_BIN, log: process.env.FAKE_CLAUDE_LOG };
  const log = join(tmp, "calls.jsonl"), failuresPath = join(tmp, "failures.jsonl");
  process.env.DRY_CHECK_CLAUDE_BIN = FAKE_CLAUDE;
  process.env.FAKE_CLAUDE_LOG = log;
  try {
    const afterAbort = new Promise((resolve) => {
      const t = setInterval(() => {
        if (readLines(failuresPath).length >= 20) {
          clearInterval(t);
          resolve("late");
        }
      }, 20);
    });
    const items = ["late", ...Array.from({ length: 30 }, (_, i) => `x${i}`)];
    const spend = new Spend(join(tmp, "ledger.jsonl"), 100);
    const aborted = await askAll({
      spend, label: "test", rounds: 1, todoOf: () => items, workers: 2, failuresPath, failureId: (x) => ({ key: x }), accept: () => false,
      callOf: (x) => ({ stage: "rot", maxUsd: 1, typical: 0.01, item: x, args: [], cwd: tmp, timeoutMs: 30000, prompt: x === "late" ? afterAbort : x }),
    });
    assert.ok(aborted);
    assert.equal(readLines(log).length, 20);
  } finally {
    for (const [k, v] of [["DRY_CHECK_CLAUDE_BIN", saved.bin], ["FAKE_CLAUDE_LOG", saved.log]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("the history of a partial clone never fetches missing objects from its promisor", { skip: noGit }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "dry-check-partial-"));
  try {
    const origin = join(dir, "origin"), clone = join(dir, "clone");
    mkdirSync(join(origin, "src"), { recursive: true });
    gitIn(origin, "init", "-q");
    gitIn(origin, "config", "uploadpack.allowFilter", "true");
    writeFileSync(join(origin, "src", "a.ts"), "export const a = 1;\nexport const b = 2;\n");
    gitIn(origin, "add", "-A");
    gitIn(origin, "commit", "-q", "-m", "first");
    writeFileSync(join(origin, "src", "a.ts"), "export const a = 3;\nexport const b = 2;\n");
    gitIn(origin, "commit", "-q", "-am", "second");
    gitIn(dir, "clone", "-q", "--filter=blob:none", "--no-local", pathToFileURL(origin).href, clone);
    const missing = () => spawnSync("git", ["rev-list", "--objects", "--all", "--missing=print"], { cwd: clone, encoding: "utf8", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } }).stdout.split("\n").filter((l) => l.startsWith("?")).length;
    const before = missing();
    assert.ok(before > 0, "the clone lacks the blob of the first commit");
    const h = await historyBuilder(clone)(["src/a.ts:1-2"]);
    assert.equal(missing(), before, "no object was fetched");
    assert.equal(h, null, "without the missing blobs there is no history to show");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the history folder gets a name no entry of the copy has, in any letter case", () => {
  const dir = mkdtempSync(join(tmpdir(), "dry-check-names-"));
  try {
    assert.equal(freeName(dir, ".dry-check-history"), ".dry-check-history");
    mkdirSync(join(dir, ".Dry-Check-History"));
    writeFileSync(join(dir, ".dry-check-history-2"), "");
    assert.equal(freeName(dir, ".dry-check-history"), ".dry-check-history-3");
    assert.equal(freeName(join(dir, "not", "made"), ".dry-check-history"), ".dry-check-history");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("check results and failures written before 0.3.0, without a shape, are not reused", needsTs, inFixture(({ cli, calls, out }) => {
  cli(["run", "--max-usd", "20"]);
  const results = join(out, "rules", "results.jsonl"), failures = join(out, "rules", "failures.jsonl");
  const old = readLines(results).map(({ shape, ...r }) => r);
  writeFileSync(results, old.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(failures, old.map((r) => JSON.stringify({ key: r.key, model: r.model, final: true })).join("\n") + "\n");
  const n = calls("check").length;
  assert.equal(cli(["estimate"]).stages.rules.check_calls, 2);
  cli(["run", "--max-usd", "20"]);
  assert.equal(calls("check").length, n + 2);
}));

for (const groups of ["related", "same,related"]) {
  test(`judge,rot,rules from a fresh scan (--merge-groups ${groups}): pairs judged same reach the rules, and the report says the merge was skipped`, needsTs, inFixture(({ cli, calls, out }) => {
    const estimate = cli(["estimate", "--stages", "judge,rot,rules"]);
    assert.deepEqual(Object.keys(estimate.stages), ["judge", "rot", "rules"]);
    const run = cli(["run", "--max-usd", "20", "--stages", "judge,rot,rules", "--merge-groups", groups]);
    assert.equal(run.stopped, null);
    assert.equal(calls("merge").length, 0);
    assert.equal(run.stages.rot.groups, 1);
    assert.equal(calls("check").length, 1);
    const { summary } = report(out);
    assert.deepEqual([summary.merge.state, summary.merge_check], ["not-run", null]);
    const md = readFileSync(join(out, "report.md"), "utf8");
    assert.match(md, /merge stage was skipped/);
    assert.doesNotMatch(md, /Check used for merges/);
  }));
}
