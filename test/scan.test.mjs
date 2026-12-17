import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contentSnapshot, FAKE_CLAUDE, makeFixture, NO_TS, runCli, typescriptDir } from "./helpers.mjs";

const PLANTED = ["src/invoices.ts:5-13", "src/orders.ts:8-16"];

test("scan finds the planted duplicate in the top list and the families, and leaves the repository unchanged", { skip: !typescriptDir() && NO_TS }, () => {
  const f = makeFixture();
  try {
    const before = contentSnapshot(f.repo);
    const r = runCli(["scan", "--root", f.repo, "--out", f.out]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.typecheck.kind, "tsconfig");
    assert.equal(r.json.source_files.ts, 5);
    const top = JSON.parse(readFileSync(join(f.out, "scripts", "top.json"), "utf8"));
    assert.ok(top.some((p) => p.a === PLANTED[0] && p.b === PLANTED[1]), "planted pair in top list");
    const fam = JSON.parse(readFileSync(join(f.out, "families", "families.json"), "utf8")).pairs;
    const hit = fam.find((p) => p.a === PLANTED[0] && p.b === PLANTED[1]);
    assert.ok(hit && hit.kinds.includes("lit"), "planted pair in the lit family");
    assert.ok(!fam.some((p) => p.a.includes("__tests__") || p.b.includes("__tests__")), "test files stay out of the families");
    const tsx = fam.find((p) => p.a === "src/panels.tsx:1-5" && p.b === "src/widgets.tsx:1-5");
    assert.ok(tsx && tsx.kinds.includes("lit"), "duplicated .tsx components in the lit family");
    assert.ok(top.some((p) => p.a === "src/panels.tsx:1-5" && p.b === "src/widgets.tsx:1-5"), "duplicated .tsx components in the top list");
    assert.ok(r.json.estimate.stages.judge.calls > 0);
    assert.deepEqual(contentSnapshot(f.repo), before);
    const again = runCli(["scan", "--root", f.repo, "--out", f.out]);
    assert.equal(again.json.stages.scripts.cached, true);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("scan lists files through git when the target is a git work tree", { skip: (!typescriptDir() && NO_TS) || (spawnSync("git", ["--version"]).status !== 0 && "git is not installed") }, () => {
  const f = makeFixture();
  try {
    spawnSync("git", ["init", "-q"], { cwd: f.repo });
    require0(spawnSync("git", ["-c", "core.autocrlf=false", "add", "-A"], { cwd: f.repo }));
    const r = runCli(["scan", "--root", f.repo, "--out", f.out]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.listing, "git");
    assert.equal(r.json.source_files.ts, 5);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

test("check stops with exit 2 and an install hint when the target has no TypeScript", () => {
  const tmp = mkdtempSync(join(tmpdir(), "dry-check-nots-"));
  try {
    mkdirSync(join(tmp, "repo", "src"), { recursive: true });
    writeFileSync(join(tmp, "repo", "src", "a.js"), "module.exports = 1;\n");
    const r = runCli(["check", "--root", join(tmp, "repo"), "--out", join(tmp, "out")]);
    assert.equal(r.code, 2);
    assert.match(r.json.error, /--ignore-scripts/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("missing dependencies are reported by check and stop run before any AI call, without installing anything", { skip: !typescriptDir() && NO_TS }, () => {
  const f = makeFixture();
  try {
    writeFileSync(join(f.repo, "package.json"), JSON.stringify({ name: "x", private: true, devDependencies: { "dry-check-absent-package": "1.0.0" } }));
    const check = runCli(["check", "--root", f.repo, "--out", f.out]);
    assert.equal(check.code, 0);
    assert.deepEqual(check.json.missing_dependencies, ["dry-check-absent-package"]);
    assert.equal(runCli(["scan", "--root", f.repo, "--out", f.out]).code, 0);
    const log = join(f.tmp, "calls.jsonl");
    const run = runCli(["run", "--root", f.repo, "--out", f.out, "--max-usd", "1"], { DRY_CHECK_CLAUDE_BIN: FAKE_CLAUDE, FAKE_CLAUDE_LOG: log });
    assert.equal(run.code, 2);
    assert.match(run.json.error, /npm ci --ignore-scripts/);
    assert.equal(existsSync(log), false);
    assert.equal(existsSync(join(f.repo, "node_modules", "dry-check-absent-package")), false);
  } finally {
    rmSync(f.tmp, { recursive: true, force: true });
  }
});

function require0(p) {
  assert.equal(p.status, 0, String(p.stderr));
}
