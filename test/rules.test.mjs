import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { isInside } from "../skills/dry-check/scripts/lib/files.mjs";
import { compareRules } from "../skills/dry-check/scripts/lib/report.mjs";
import { clusterPlan, mergeRanges, parseGroups, parseVerify, settleGroups, validPlaces } from "../skills/dry-check/scripts/lib/rules.mjs";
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

test("check replies: a hazard needs two existing places, and a divergence needs a place, a difference and a scenario", () => {
  const lines = () => 10;
  const reply = (x) => JSON.stringify({ verdict: "hazard", rule: "r", reason: "", breaks: "b", risk: "medium", places: ["a.ts:1-2", "b.ts:1-2"], diverged: [], ...x });
  const good = { places: ["a.ts:1-1", "b.ts:1-1"], difference: "|| against ??", scenario: "an empty value", visible: true };
  const x = parseVerify(reply({ diverged: [good, { ...good, scenario: "" }, { ...good, places: ["a.ts:90-91"] }, null] }), lines);
  assert.deepEqual([x.diverged.length, x.diverged_rejected, x.diverged[0].visible], [1, 3, true]);
  assert.equal(parseVerify(reply({ places: ["a.ts:1-2", "b.ts:50-60"] }), lines), null);
  assert.equal(parseVerify(reply({ verdict: "maybe" }), lines), null);
  const wiring = parseVerify(reply({ verdict: "wiring", diverged: [good] }), lines);
  assert.deepEqual([wiring.places, wiring.diverged], [[], []]);
});

test("report order: visible divergence, then any other divergence, then risk", () => {
  const rule = (name, risk, visible) => ({ name, risk, places: [{ file: `${name}.ts`, start: 1 }], diverged: visible === undefined ? [] : [{ visible }] });
  const sorted = [rule("a", "high"), rule("b", "low", false), rule("c", "low", true), rule("d", "medium", true), rule("e", "medium")].sort(compareRules);
  assert.deepEqual(sorted.map((r) => r.name), ["d", "c", "b", "a", "e"]);
});

test("rules stage: one entry per hazard, read-only calls in a copy, and no new call on a rerun", needsTs, inFixture(({ cli, calls, repo, out, tmp }) => {
  writeFileSync(join(repo, "src", "CLAUDE.md"), "agent notes");
  writeFileSync(join(repo, ".env"), "SECRET=1");
  const before = contentSnapshot(repo);
  const run = cli(["run", "--max-usd", "20"], { FAKE_DIVERGED: "1" });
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
  assert.deepEqual([summary.rules.state, summary.rules.rules, summary.rules.hazards, summary.rules.diverged, summary.rules.diverged_visible, summary.rules.findings], ["complete", 2, 1, 1, 1, 2]);
  assert.deepEqual(summary.rules.dropped, { "type-checked": 1 });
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
