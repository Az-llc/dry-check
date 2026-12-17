import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isInside } from "../skills/dry-check/scripts/lib/files.mjs";
import { test } from "node:test";
import { contentSnapshot, FAKE_CLAUDE, makeFixture, NO_TS, readLines, runCli, typescriptDir } from "./helpers.mjs";

const ISOLATION = ["--strict-mcp-config", "--disable-slash-commands", "--output-format", "json", "--no-session-persistence"];
const hasSeq = (args, seq) => args.some((_, i) => seq.every((s, k) => args[i + k] === s));

test("AI stages with a fake claude: cost cap, resume from cache, merge in a copy, rot report", { skip: !typescriptDir() && NO_TS }, () => {
  const f = makeFixture();
  const log = join(f.tmp, "calls.jsonl");
  const env = { DRY_CHECK_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_COST: "0.01", CLAUDE_CODE_SUBAGENT_MODEL: "must-not-leak" };
  try {
    mkdirSync(join(f.repo, ".claude"), { recursive: true });
    writeFileSync(join(f.repo, ".claude", "settings.json"), "{}");
    writeFileSync(join(f.repo, "src", "Claude.local.md"), "agent notes");
    assert.equal(runCli(["scan", "--root", f.repo, "--out", f.out]).code, 0);
    const before = contentSnapshot(f.repo);

    const noCap = runCli(["run", "--root", f.repo, "--out", f.out], env);
    assert.equal(noCap.code, 1);
    assert.match(noCap.json.error, /--max-usd/);

    const capped = runCli(["run", "--root", f.repo, "--out", f.out, "--max-usd", "0.025"], env);
    assert.equal(capped.code, 0, capped.stdout + capped.stderr);
    assert.equal(capped.json.stopped, "cap reached");
    assert.ok(capped.json.spent_usd <= 0.025);
    assert.equal(readLines(log).length, 1, "the first call reserves the rest of the cap, and its price leaves no room for a second");

    const full = runCli(["run", "--root", f.repo, "--out", f.out, "--max-usd", "5"], env);
    assert.equal(full.code, 0, full.stdout + full.stderr);
    assert.equal(full.json.stopped, null);
    const calls = readLines(log);
    const judgeCalls = calls.filter((c) => c.kind === "judge").length;
    assert.equal(judgeCalls, full.json.stages.judge.pairs, "pairs judged in the capped run are not asked again");
    assert.equal(full.json.stages.merge.pairs, 1);
    assert.equal(full.json.stages.merge.real, 1);
    assert.equal(full.json.stages.rot.groups, 2);

    const report = JSON.parse(readFileSync(join(f.out, "report.json"), "utf8"));
    assert.equal(report.findings.length, 1);
    assert.deepEqual(report.summary.dropped, { "external-spec": 1 });
    const top = report.findings[0];
    assert.equal(top.evidence, "merge");
    assert.equal(top.risk, "high");
    assert.deepEqual(top.places.map((p) => `${p.file}:${p.start}-${p.end}`), ["src/invoices.ts:5-13", "src/orders.ts:8-16"]);
    assert.ok(top.places.every((p) => p.must_change));
    assert.ok(top.breaks.length > 0 && top.reason.length > 0);
    const md = readFileSync(join(f.out, "report.md"), "utf8");
    assert.match(md, /src\/orders\.ts:8/);
    assert.match(md, /tsc --noEmit -p tsconfig\.json/);

    for (const c of calls) {
      assert.ok(hasSeq(c.args, ISOLATION) && hasSeq(c.args, ["--setting-sources", "project,local"]), `isolation flags on ${c.kind}`);
      assert.ok(c.hooksDisabled, `hooks disabled on ${c.kind}`);
      assert.ok(c.args.includes("--model"));
      assert.ok(!c.claudeVars.includes("CLAUDE_CODE_SUBAGENT_MODEL"));
      assert.ok(c.claudeVars.includes("CLAUDE_CODE_DISABLE_AUTO_MEMORY"));
    }
    assert.ok(calls.filter((c) => c.kind === "judge").every((c) => hasSeq(c.args, ["--model", "haiku"]) && !c.args.includes("--effort")));
    assert.ok(calls.filter((c) => c.kind !== "judge").every((c) => hasSeq(c.args, ["--model", "sonnet", "--effort", "medium"])));
    const mergeCalls = calls.filter((c) => c.kind === "merge");
    assert.ok(mergeCalls.length >= 1);
    for (const c of mergeCalls) {
      assert.ok(!isInside(f.tmp, c.cwd), "work copies live outside the target");
      assert.deepEqual(c.agentFiles, [], "agent configuration is not copied");
      assert.ok(c.nodeModules, "the copy reaches a copy of node_modules");
      assert.ok(!c.args.includes("--resume") && !c.args.includes("--session-id"));
      assert.equal(existsSync(dirname(c.cwd)), false, "the run folder is removed");
    }

    assert.deepEqual(contentSnapshot(f.repo), before, "target files unchanged");
    assert.equal(existsSync(join(f.repo, "node_modules", ".cache")), false, "work copies removed");
    const ledger = readLines(join(f.out, "ai-calls.jsonl"));
    assert.equal(ledger.length, calls.length);
    assert.ok(ledger.every((r) => typeof r.cost === "number" && r.model && r.effort));

    const again = runCli(["run", "--root", f.repo, "--out", f.out, "--max-usd", "5"], env);
    assert.equal(again.code, 0);
    assert.equal(readLines(log).length, calls.length, "a finished run makes no new calls");
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("a JavaScript repository without tsconfig or jsconfig is checked with checkJs on a generated config, and results say so", { skip: !typescriptDir() && NO_TS }, () => {
  const f = makeFixture("basic-js");
  const env = { DRY_CHECK_CLAUDE_BIN: FAKE_CLAUDE, FAKE_PLANTED: "src/cart.js:1-8|src/checkout.js:1-8", FAKE_SAME: "none-such" };
  try {
    const before = contentSnapshot(f.repo);
    const check = runCli(["check", "--root", f.repo, "--out", f.out]);
    assert.equal(check.code, 0, check.stdout);
    assert.equal(check.json.typecheck.kind, "generated");
    assert.equal(check.json.source_files.js, 4);
    assert.equal(runCli(["scan", "--root", f.repo, "--out", f.out]).code, 0);
    const fam = JSON.parse(readFileSync(join(f.out, "families", "families.json"), "utf8")).pairs;
    assert.ok(fam.some((p) => p.a === "src/badge.jsx:1-5" && p.b === "src/summary.jsx:1-5" && p.kinds.includes("lit")), "duplicated .jsx components in the lit family");
    const run = runCli(["run", "--root", f.repo, "--out", f.out, "--max-usd", "5"], env);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    assert.equal(run.json.stages.merge.real, 1);
    assert.match(run.json.stages.merge.check, /checkJs/);
    const report = JSON.parse(readFileSync(join(f.out, "report.json"), "utf8"));
    assert.equal(report.findings.length, 1);
    assert.match(report.findings[0].evidence_text, /checkJs/);
    assert.deepEqual(contentSnapshot(f.repo), before);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});
