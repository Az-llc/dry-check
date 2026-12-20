import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { command, pool } from "../skills/dry-check/scripts/lib/claude.mjs";
import { runProcess } from "../skills/dry-check/scripts/lib/procs.mjs";
import { isAgentConfig, isInside, targetContext } from "../skills/dry-check/scripts/lib/files.mjs";
import { classicApi, isNativeBinary, normalizePaths, parseTscOutput, planTypeCheck, tscFailed } from "../skills/dry-check/scripts/lib/typescript.mjs";
import { copyable, copyNodeModules, createWorkDir, removeWorkDir } from "../skills/dry-check/scripts/lib/workspace.mjs";
import { FAKE_CLAUDE, makeFixture, NO_TS, readLines, runCli, typescriptDir } from "./helpers.mjs";

const tempDir = (name) => mkdtempSync(join(tmpdir(), `dry-check-${name}-`));
const dirLink = (target, path) => symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");

test("agent configuration is recognised at any depth and in any case", () => {
  for (const f of [".claude/settings.json", "pkg/.Claude/settings.local.json", "CLAUDE.md", "src/Claude.local.md", "a/.MCP.json", "x/.claude"]) assert.equal(isAgentConfig(f), true, f);
  for (const f of ["src/claude.ts", "docs/claude-notes.txt", "src/mcp.json"]) assert.equal(isAgentConfig(f), false, f);
  for (const f of [".env", "app/.env.local", ".envrc", "app/.env_local", ".env-prod", "app/.npmrc"]) assert.equal(copyable(f), false, f);
  assert.equal(copyable("src/env.ts"), true);
});

test("isInside treats a sibling named ..x as inside and a parent as outside", () => {
  const root = join(tmpdir(), "r");
  assert.equal(isInside(root, join(root, "..x")), true);
  assert.equal(isInside(root, join(root, "..", "x")), false);
  assert.equal(isInside(root, root), true);
});

test("type check output: copy paths are made relative, and a failing exit without parsed errors is a failure", () => {
  const work = join(tmpdir(), "run-1", "w0"), run = join(tmpdir(), "run-1");
  const text = `${work}/src/a.ts(1,1): error TS2304: Cannot find name 'x'.\nsrc/b.ts(2,2): error TS2307: Cannot find module '${run.replace(/\\/g, "/")}/node_modules/y'.\n`;
  const errors = parseTscOutput(normalizePaths(text, [[work, ""], [run, "<run>"]]));
  assert.equal(errors[0].file, "src/a.ts");
  assert.match(errors[1].message, /'<run>\/node_modules\/y'/);
  assert.equal(tscFailed({ status: 2 }, []), true);
  assert.equal(tscFailed({ status: 2 }, errors), false);
  assert.equal(tscFailed({ status: 0 }, []), false);
});

test("a .cmd shim is run through node with its script; any other .cmd is refused instead of going through a shell", { skip: process.platform !== "win32" && "Windows only" }, () => {
  const dir = tempDir("shim");
  try {
    mkdirSync(join(dir, "node_modules", "cli"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "cli", "cli.js"), "");
    writeFileSync(join(dir, "claude.cmd"), [
      "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
      'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\cli\\cli.js" %*', "",
    ].join("\r\n"));
    const c = command(["-p", 'a"b&c'], join(dir, "claude.cmd"));
    assert.equal(c.file, process.execPath);
    assert.deepEqual(c.args, [join(dir, "node_modules", "cli", "cli.js"), "-p", 'a"b&c']);
    writeFileSync(join(dir, "other.cmd"), "@echo off\r\nsomething.exe %*\r\n");
    assert.throws(() => command(["-p"], join(dir, "other.cmd")), /DRY_CHECK_CLAUDE_BIN/);
    assert.throws(() => command(["-p"], join(dir, "missing.cmd")), /DRY_CHECK_CLAUDE_BIN/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("node_modules is copied into the copy; links inside node_modules or the repository map into the copy, others are skipped; removal never follows a link", async () => {
  const dir = tempDir("nm");
  try {
    const root = join(dir, "repo"), outside = join(dir, "outside");
    mkdirSync(join(root, "node_modules", ".store", "pkg-a"), { recursive: true });
    mkdirSync(join(root, "packages", "lib"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(root, "node_modules", ".store", "pkg-a", "index.js"), "a");
    writeFileSync(join(root, "packages", "lib", "index.ts"), "export const x = 1;\n");
    writeFileSync(join(outside, "sentinel.js"), "keep");
    dirLink(join(root, "node_modules", ".store", "pkg-a"), join(root, "node_modules", "pkg-a"));
    dirLink(join(root, "packages", "lib"), join(root, "node_modules", "lib"));
    dirLink(root, join(root, "node_modules", "self"));
    dirLink(outside, join(root, "node_modules", "pkg-out"));
    const run = createWorkDir(root, "test-");
    const copy = join(run, "w0");
    const counts = await copyNodeModules(root, copy);
    assert.deepEqual([counts.links, counts.links_skipped], [3, 1]);
    assert.equal(realpathSync(join(copy, "node_modules", "pkg-a")), realpathSync(join(copy, "node_modules", ".store", "pkg-a")));
    assert.equal(realpathSync(join(copy, "node_modules", "lib")), realpathSync(join(copy, "packages", "lib")));
    assert.equal(realpathSync(join(copy, "node_modules", "self")), realpathSync(copy));
    assert.equal(existsSync(join(copy, "node_modules", "pkg-out")), false);
    removeWorkDir(run);
    assert.equal(existsSync(run), false);
    assert.equal(readFileSync(join(outside, "sentinel.js"), "utf8"), "keep");
    assert.equal(readFileSync(join(root, "node_modules", ".store", "pkg-a", "index.js"), "utf8"), "a");
    assert.equal(readFileSync(join(root, "packages", "lib", "index.ts"), "utf8"), "export const x = 1;\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("linked folders and files in the target are not scanned", () => {
  const dir = tempDir("links");
  try {
    const root = join(dir, "repo"), outside = join(dir, "outside");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(outside, "b.ts"), "export const b = 2;\n");
    dirLink(outside, join(root, "src", "linked"));
    assert.deepEqual(targetContext({ root }).sources({ declarations: true, tests: true }), ["src/a.ts"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a jsconfig without checkJs gets --checkJs, and files the config leaves out are listed", { skip: !typescriptDir() && NO_TS }, () => {
  const ts = classicApi(typescriptDir());
  const dir = tempDir("plan");
  try {
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.js"), "export const a = 1;\n");
    writeFileSync(join(dir, "src", "b.js"), "export const b = 1;\n");
    writeFileSync(join(dir, "jsconfig.json"), JSON.stringify({ compilerOptions: { allowJs: true }, files: ["src/a.js"] }));
    const plan = planTypeCheck(ts, targetContext({ root: dir }), null);
    assert.deepEqual(plan.args, ["--checkJs"]);
    assert.deepEqual(plan.uncovered, ["src/b.js"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a config that extends a file outside the root stops before any paid stage", { skip: !typescriptDir() && NO_TS }, () => {
  const f = makeFixture();
  try {
    writeFileSync(join(f.tmp, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { strict: true } }));
    const cfg = JSON.parse(readFileSync(join(f.repo, "tsconfig.json"), "utf8"));
    writeFileSync(join(f.repo, "tsconfig.json"), JSON.stringify({ ...cfg, extends: "../tsconfig.base.json" }));
    const r = runCli(["check", "--root", f.repo, "--out", f.out]);
    assert.equal(r.code, 2);
    assert.match(r.json.error, /outside/);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("uncovered sources stop run before any AI call; an absolute --tsconfig is stored relative and used by later commands", { skip: !typescriptDir() && NO_TS }, () => {
  const f = makeFixture();
  const log = join(f.tmp, "calls.jsonl");
  try {
    writeFileSync(join(f.repo, "narrow.json"), JSON.stringify({ extends: "./tsconfig.json", include: ["src/orders.ts"] }));
    const check = runCli(["check", "--root", f.repo, "--out", f.out, "--tsconfig", join(f.repo, "narrow.json")]);
    assert.equal(check.code, 0, check.stdout);
    assert.equal(check.json.typecheck.config, "narrow.json");
    assert.ok(check.json.typecheck.uncovered > 0);
    assert.equal(runCli(["scan", "--root", f.repo, "--out", f.out, "--tsconfig", join(f.repo, "narrow.json")]).code, 0);
    const run = runCli(["run", "--root", f.repo, "--out", f.out, "--max-usd", "1"], { DRY_CHECK_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_LOG: log });
    assert.equal(run.code, 2);
    assert.match(run.json.error, /not covered by narrow\.json/);
    assert.equal(existsSync(log), false);
    const wide = runCli(["estimate", "--root", f.repo, "--out", f.out, "--tsconfig", "tsconfig.json"]);
    assert.equal(wide.code, 0, wide.stdout);
    assert.equal(JSON.parse(readFileSync(join(f.out, "config.json"), "utf8")).tsconfig, "tsconfig.json");
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

function fakeTypeScript7(dir, realTs) {
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "lib"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "typescript", version: "7.0.0-fake", type: "module", bin: { tsc: "./bin/tsc.js" }, exports: { "./package.json": "./package.json", ".": "./lib/version.cjs" } }));
  writeFileSync(join(dir, "lib", "version.cjs"), "module.exports = { version: '7.0.0-fake' };\n");
  writeFileSync(join(dir, "bin", "tsc.js"), `await import(${JSON.stringify(pathToFileURL(join(realTs, "lib", "tsc.js")).href)});\n`);
}

test("a repository on a TypeScript without the classic API: parse with --typescript, type-check with the repository's tsc", { skip: !typescriptDir() && NO_TS }, () => {
  const f = makeFixture();
  const env = { DRY_CHECK_CLAUDE_BIN: FAKE_CLAUDE };
  try {
    rmSync(join(f.repo, "node_modules", "typescript"), { recursive: true, force: true });
    fakeTypeScript7(join(f.repo, "node_modules", "typescript"), typescriptDir());
    const plain = runCli(["check", "--root", f.repo, "--out", f.out]);
    assert.equal(plain.code, 2);
    assert.match(plain.json.error, /typescript@5/);
    assert.match(plain.json.error, /--ignore-scripts/);
    assert.match(plain.json.error, /--typescript/);
    const scan = runCli(["scan", "--root", f.repo, "--out", f.out, "--typescript", typescriptDir()]);
    assert.equal(scan.code, 0, scan.stdout);
    assert.equal(scan.json.typescript.checker.version, "7.0.0-fake");
    assert.notEqual(scan.json.typescript.parser.version, "7.0.0-fake");
    const run = runCli(["run", "--root", f.repo, "--out", f.out, "--max-usd", "5"], env);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    assert.equal(run.json.stages.merge.real, 1);
    assert.match(run.json.stages.merge.check, /7\.0\.0-fake/);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("a failed call is retried within the same run, and a call that hits its own budget is not retried", { skip: !typescriptDir() && NO_TS }, () => {
  const f = makeFixture();
  const log = join(f.tmp, "calls.jsonl");
  const env = { DRY_CHECK_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_LOG: log, FAKE_COUNTER: join(f.tmp, "n"), FAKE_FAIL_FIRST: "3", FAKE_BUDGET_HIT: "src/orders.ts:6-6|src/invoices.ts:3-3" };
  try {
    assert.equal(runCli(["scan", "--root", f.repo, "--out", f.out]).code, 0);
    const run = runCli(["run", "--root", f.repo, "--out", f.out, "--max-usd", "5", "--stages", "judge", "--judge-workers", "1"], env);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    assert.equal(run.json.stopped, null);
    const s = run.json.stages.judge;
    assert.equal(s.unsettled, 0);
    assert.equal(s.judged + s.gave_up, s.pairs);
    const budgetPairs = s.gave_up_items.filter((k) => k.includes("src/orders.ts:6-6"));
    assert.ok(budgetPairs.length >= 1);
    const failures = readLines(join(f.out, "judge", "failures.jsonl"));
    for (const k of budgetPairs) {
      const rows = failures.filter((x) => x.key === k);
      assert.equal(rows.filter((x) => x.final).length, 1);
      assert.equal(rows.at(-1).final, true, "not asked again after the budget hit");
    }
    assert.equal(failures.filter((x) => /transient/.test(x.reply_tail)).length, 3);
    assert.equal(readLines(log).filter((c) => c.kind === "judge").length, s.pairs + 3);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("a fix round that fails leaves the pair open, and a later run asks again", { skip: !typescriptDir() && NO_TS }, () => {
  const f = makeFixture();
  const log = join(f.tmp, "calls.jsonl");
  const env = { DRY_CHECK_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_LOG: log, FAKE_MERGE_BREAK: "1" };
  try {
    assert.equal(runCli(["scan", "--root", f.repo, "--out", f.out]).code, 0);
    const first = runCli(["run", "--root", f.repo, "--out", f.out, "--max-usd", "20", "--stages", "judge,merge"], { ...env, FAKE_FIX_FAIL: "1" });
    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.deepEqual([first.json.stages.merge.settled, first.json.stages.merge.gave_up], [0, 1]);
    assert.equal(readLines(log).filter((c) => c.kind === "fix").length, 3);
    const second = runCli(["run", "--root", f.repo, "--out", f.out, "--max-usd", "20", "--stages", "merge"], env);
    assert.equal(second.code, 0, second.stdout + second.stderr);
    assert.deepEqual([second.json.stages.merge.settled, second.json.stages.merge.real], [1, 0]);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("an incremental config with its build info under node_modules does not make merges look like node_modules edits", { skip: !typescriptDir() && NO_TS }, () => {
  const f = makeFixture();
  try {
    const cfg = JSON.parse(readFileSync(join(f.repo, "tsconfig.json"), "utf8"));
    writeFileSync(join(f.repo, "tsconfig.json"), JSON.stringify({ ...cfg, compilerOptions: { ...cfg.compilerOptions, incremental: true, tsBuildInfoFile: "./node_modules/.cache/tsbuildinfo" } }));
    assert.equal(runCli(["scan", "--root", f.repo, "--out", f.out]).code, 0);
    const run = runCli(["run", "--root", f.repo, "--out", f.out, "--max-usd", "20", "--stages", "judge,merge", "--merge-workers", "1"], { DRY_CHECK_CLAUDE_BIN: FAKE_CLAUDE });
    assert.equal(run.code, 0, run.stdout + run.stderr);
    assert.deepEqual([run.json.stages.merge.settled, run.json.stages.merge.real], [1, 1]);
    assert.equal(existsSync(join(f.repo, "node_modules", ".cache")), false);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("check stores valid options even before a scan, and options that fail validation are not stored", { skip: !typescriptDir() && NO_TS }, () => {
  const f = makeFixture();
  try {
    writeFileSync(join(f.repo, "base.json"), JSON.stringify({ compilerOptions: { strict: true } }));
    writeFileSync(join(f.repo, "child.json"), JSON.stringify({ extends: "./base", include: ["src"], compilerOptions: { jsx: "preserve" } }));
    const ok = runCli(["check", "--root", f.repo, "--out", f.out, "--tsconfig", "child.json"]);
    assert.equal(ok.code, 0, ok.stdout);
    assert.ok(!ok.json.typecheck.extra_files.includes("base"), "a failed read of the extensionless name is not recorded");
    assert.equal(JSON.parse(readFileSync(join(f.out, "config.json"), "utf8")).tsconfig, "child.json");
    const bad = runCli(["check", "--root", f.repo, "--out", f.out, "--tsconfig", "missing.json"]);
    assert.equal(bad.code, 2);
    assert.equal(JSON.parse(readFileSync(join(f.out, "config.json"), "utf8")).tsconfig, "child.json");
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("an exception in one lane stops the other lanes, kills their processes, and is raised only after every lane has ended", async () => {
  const spend = { capped: false, stopped: false };
  const started = [], ended = [];
  const t0 = Date.now();
  const p = pool([1, 2, 3, 4, 5, 6], 3, async (x) => {
    started.push(x);
    if (x === 1) {
      await new Promise((r) => setTimeout(r, 200));
      throw new Error("boom");
    }
    await runProcess(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { timeoutMs: 120000 });
    ended.push(x);
  }, spend);
  await assert.rejects(p, /boom/);
  assert.ok(Date.now() - t0 < 30000);
  assert.deepEqual(started.sort(), [1, 2, 3]);
  assert.deepEqual(ended.sort(), [2, 3]);
  assert.equal(spend.stopped, true);
});

test("native tsc binaries are recognised so they are not run through node", () => {
  assert.equal(isNativeBinary(process.execPath), true);
  assert.equal(isNativeBinary(FAKE_CLAUDE), false);
});
