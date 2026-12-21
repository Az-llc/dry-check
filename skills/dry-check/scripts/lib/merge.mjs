import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { attemptCounts, callOutcome, enterStage, MAX_ATTEMPTS, recordStage, neverGaveUp } from "./ask.mjs";
import { callFailed, claudeArgs, failureText, inRounds, paidCall, pool, writeAgentSettings } from "./claude.mjs";
import { splitLinesPy, SequenceMatcher, unifiedDiff } from "./difflib.mjs";
import { comparePaths, isAgentConfig, isCodeFile, isTsFile, walkTree } from "./files.mjs";
import { appendJsonl, lastJsonWhere, pairKey, readJson, readJsonl, splitLoc, UserError, writeJson, writeText } from "./io.mjs";
import { judgeState } from "./judge.mjs";
import { formatErrors, GENERATED_CONFIG, missingDependencies, missingDependenciesMessage, newErrors, runTsc, writeGeneratedConfig } from "./typescript.mjs";
import { copyable, copyFiles, copyNodeModules, DISK_SHARE, freeBytes, measureNodeModules, RM_OPTIONS, stampTree, treeFingerprint, withWorkDir, WORK_BASE } from "./workspace.mjs";

const AGENT_TIMEOUT_MS = 20 * 60 * 1000;
const AGENT_CALL_MAX_USD = 1;
const FIX_ERROR_CHARS = 6000;
const STOP_AFTER_FAILED_IN_A_ROW = 5;
export const AGENT_TOOLS = "Read,Edit,Write,Grep,Glob";
export const DEFAULT_MERGE_GROUPS = ["related"];

export function mergeTask({ lang, srcRoot, a, b }) {
  const where = srcRoot === "." ? "an existing module or a new one" : `an existing module or a new one under ${srcRoot}/`;
  return `You work in a copy of a ${lang} program (current directory). Two places, A and B, may repeat the same logic, constant, wording or type.
Task: if a repeated part of A and B can be replaced by ONE shared function, constant or type (parameters for the parts that differ are fine), make that change: put the shared thing in one place (${where}), and change both A and B to use it. A and B may reach the same result in different ways (different checks, error handling or helpers); that counts. Merge them the way a maintainer would, by choosing one way for both: small changes in edge cases (error messages, case sensitivity, redirects, logging) are acceptable, the result that callers rely on must stay. Do not change anything else.
Answer no, without editing, when:
- the only common part is language idiom, a single call, or an import (two places that load, parse or compute the same piece of data, such as the same file, setting or value, are not idiom even when the code differs: one loader for both counts);
- one place only calls or imports the other;
- the only way to merge is a function with a flag or mode parameter that picks one of the two original bodies.
A: ${a}
B: ${b}
Line numbers are those of the files as they are now. When you are done, end your reply with one JSON line: {"merged": true|false, "shared": "<file and name of the shared thing, or empty>", "why": "<at most 15 words>"}`;
}

export const fixTask = (task, err) => `Earlier you were given this task in this copy of the program (current directory):
-----
${task}
-----
You made changes for it, and the files now hold them. The type checker reports these errors after your change. Fix them without dropping the merge; if the merge cannot type-check, undo your changes and answer merged false.
${err}
End your reply with one JSON line: {"merged": true|false, "shared": "<file and name>", "why": "<at most 15 words>"}`;

export const lastJson = (text) => lastJsonWhere(text, (x) => typeof x?.merged === "boolean");

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function isReal({ merged, typeOk, hit, answer, diff, keptText }) {
  if (!(merged && typeOk)) return false;
  if (hit.a && hit.b) return true;
  if (hit.a === hit.b) return false;
  const name = String(answer?.shared ?? "").trim().split(/[.\s:/]/).at(-1);
  if (!/^[A-Za-z_$][\w$]*$/.test(name || "")) return false;
  const added = diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1)).join("\n");
  const re = new RegExp(`\\b${escapeRe(name)}\\b`);
  return re.test(keptText(hit.a ? "b" : "a")) && re.test(added);
}

export function touched(before, after) {
  return new SequenceMatcher(splitLinesPy(before), splitLinesPy(after), false).opcodes()
    .filter(([t]) => t !== "equal").map(([, i1, i2]) => [i1 + 1, Math.max(i2, i1 + 1)]);
}

export function mergeItems(ctx, out, groups) {
  const js = judgeState(ctx, out);
  const verdict = new Map(js.items.map((x) => [x.key, { v: js.verdictOf(x)?.verdict, hash: x.hash }]));
  const fam = readJson(join(out, "families", "families.json")).pairs.map((r) => [r, r.kinds.join("+")]);
  const top = readJson(join(out, "scripts", "top.json")).map((r) => [r, "top"]);
  const items = [], at = new Map();
  for (const g of groups) for (const [r, src] of g === "related" ? fam : [...top, ...fam]) {
    const key = pairKey(r.a, r.b);
    const v = verdict.get(key);
    if (v?.v !== g) continue;
    if (at.has(key)) {
      const x = at.get(key);
      if (!x.source.split("+").includes(src)) x.source += `+${src}`;
      continue;
    }
    const [a, b] = key.split("|");
    const x = { key, hash: v.hash, group: g, source: src, a, b };
    at.set(key, x);
    items.push(x);
  }
  return items;
}

export function mergeState(ctx, out, groups) {
  const d = join(out, "merge");
  const items = mergeItems(ctx, out, groups);
  const idOf = (r) => `${r.key}#${r.hash}#${r.check}`;
  const rows = readJsonl(join(d, "results.jsonl")).filter((r) => r.check === ctx.checkKey);
  const attempts = attemptCounts(ctx, "merge", rows.filter((r) => r.answer == null), idOf);
  const settled = new Map();
  for (const r of rows) if (r.answer != null || r.final) settled.set(idOf(r), r);
  const itemId = (x) => idOf({ ...x, check: ctx.checkKey });
  const rowOf = (x) => settled.get(itemId(x));
  const todo = items.filter((x) => !rowOf(x) && (attempts.get(itemId(x)) ?? 0) < MAX_ATTEMPTS);
  const statusPath = join(d, "status.json");
  const recorded = new Set(rows.map(idOf));
  const ran = (existsSync(statusPath) && readJson(statusPath).check_key === ctx.checkKey) || items.some((x) => recorded.has(itemId(x)));
  return { d, items, rowOf, todo, open: neverGaveUp(todo, rows, itemId, idOf), ran };
}

async function baseline(ctx, plan, checker, slot, runDir, d) {
  const path = join(d, "baseline.json");
  if (existsSync(path)) {
    const b = readJson(path);
    if (b.check === ctx.checkKey) return b;
  }
  const r = await runTsc(checker.tsc, plan, slot.dir, runDir);
  if (r.crashed) throw new UserError(`the type check could not run on an unchanged copy (exit ${r.status}):\n${r.out.slice(-2000)}`, 2);
  const global = r.errors.filter((e) => !e.file);
  if (global.length) throw new UserError(`the type check fails on an unchanged copy with configuration errors, so it cannot tell a working merge from a broken one:\n${formatErrors(global).slice(0, 2000)}\nPass --tsconfig with a config that works from a copy of the repository.`, 2);
  const b = { check: ctx.checkKey, config: plan.config, typescript: checker.version, errors: r.errors, status: r.status };
  writeJson(path, b);
  return b;
}

export function checkLabel(plan, checker, errorCount) {
  const label = `${plan.label} (TypeScript ${checker.version}${checker.source === "repository" ? "" : `, from ${checker.source}`})`;
  return errorCount ? `${label}; ${errorCount} errors already present before the change are ignored` : label;
}

function changedFiles(root, copied, work) {
  const inCopy = new Set(walkTree(work, (name) => name === "node_modules").filter((f) => f !== GENERATED_CONFIG));
  const out = [];
  for (const f of inCopy) {
    if (!copied.has(f) && !isCodeFile(f)) continue;
    if (!copied.has(f) || !readFileSync(join(root, f)).equals(readFileSync(join(work, f)))) out.push(f);
  }
  for (const f of copied) if (!inCopy.has(f)) out.push(f);
  return out.sort(comparePaths);
}

function strayFiles(copied, work) {
  return walkTree(work, (name) => name === "node_modules").filter((f) => f !== GENERATED_CONFIG && !copied.has(f));
}

export function mergeDiskCheck(ctx, workers) {
  const nm = measureNodeModules(ctx.root);
  const need = nm.bytes * Math.max(1, workers);
  const free = freeBytes(WORK_BASE) ?? freeBytes(dirname(WORK_BASE));
  if (free != null && need > DISK_SHARE * free) {
    throw new UserError(`the merge stage copies node_modules (${(nm.bytes / 1e9).toFixed(2)} GB) once per worker into ${WORK_BASE}, ${(need / 1e9).toFixed(2)} GB in all, but only ${(free / 1e9).toFixed(2)} GB are free there. Pass a smaller --merge-workers, or set TMPDIR (TEMP on Windows) to a disk with more room.`, 2);
  }
  return { node_modules_files: nm.files, node_modules_bytes: nm.bytes, copies: Math.max(1, workers) };
}

function writeStatus(ctx, out, groups, plan, checker, aborted = null) {
  const after = mergeState(ctx, out, groups);
  const settled = after.items.filter((x) => after.rowOf(x));
  const open = new Set(after.todo);
  const failed = after.items.filter((x) => !after.rowOf(x) && !open.has(x));
  const basePath = join(after.d, "baseline.json");
  const base = existsSync(basePath) ? readJson(basePath) : null;
  const errorCount = base?.check === ctx.checkKey ? base.errors.length : 0;
  const status = {
    groups, pairs: after.items.length, settled: settled.length, real: settled.filter((x) => after.rowOf(x).real).length,
    unsettled: after.todo.length, gave_up: failed.length, gave_up_items: failed.slice(0, 20).map((x) => x.key), complete: after.todo.length === 0,
    check: checkLabel(plan, checker, errorCount), baseline_errors: errorCount, check_key: ctx.checkKey, aborted,
  };
  writeJson(join(after.d, "status.json"), status, 1);
  return status;
}

export async function runMerge({ ctx, out, spend, checker, plan, groups, model, effort, workers, estimate }) {
  enterStage(ctx, "merge");
  const { d, todo } = mergeState(ctx, out, groups);
  if (!todo.length) {
    recordStage(out, "merge");
    return writeStatus(ctx, out, groups, plan, checker);
  }
  const missing = missingDependencies(ctx.root);
  if (missing.length) throw new UserError(missingDependenciesMessage(ctx.root, missing), 2);
  const lang = ctx.sources({ declarations: false, tests: false }).some(isTsFile) ? "TypeScript" : "JavaScript";
  const copied = new Set([...ctx.files, ...plan.extra_files].filter(copyable));
  const files = [...copied];
  const guarded = plan.kind === "generated" ? [] : [plan.config, ...plan.extra_files].filter((f) => copied.has(f));
  const readText = (p) => (existsSync(p) ? readFileSync(p, "utf8").replace(/\r\n?/g, "\n") : "");
  const readOrig = (f) => (copied.has(f) ? readText(join(ctx.root, f)) : "");
  let aborted = null, failedInARow = 0;
  await withWorkDir(ctx.root, "merge-", async (runDir) => {
    const settings = writeAgentSettings(runDir);
    const slots = new Map();
    const prepare = async (slot) => {
      const dir = join(runDir, `w${slot}`);
      await copyFiles(ctx.root, files, dir);
      const nm = await copyNodeModules(ctx.root, dir);
      if (plan.kind === "generated") writeGeneratedConfig(dir, ctx, checker.version);
      return { dir, nm, stamp: stampTree(join(dir, "node_modules")) };
    };
    const slotOf = (slot) => {
      if (!slots.has(slot)) slots.set(slot, prepare(slot));
      return slots.get(slot);
    };
    const first = await slotOf(0);
    writeJson(join(d, "work.json"), { node_modules: first.nm }, 1);
    const base = await baseline(ctx, plan, checker, first, runDir, d);
    recordStage(out, "merge");
    first.stamp = stampTree(join(first.dir, "node_modules"));
    const before = treeFingerprint(ctx.root);
    const stopping = () => Boolean(aborted) || spend.capped || spend.stopped;
    const restoreGuarded = async (s) => {
      for (const f of guarded) await copyFile(join(ctx.root, f), join(s.dir, f));
      if (plan.kind === "generated") writeGeneratedConfig(s.dir, ctx, checker.version);
    };
    const check = async (s) => {
      if (stampTree(join(s.dir, "node_modules")) !== s.stamp) return { ok: false, text: "the change edited files under node_modules", tampered: true };
      await restoreGuarded(s);
      const r = await runTsc(checker.tsc, plan, s.dir, runDir);
      const fresh = r.crashed ? [] : newErrors(base.errors, r.errors);
      return { ok: !r.crashed && fresh.length === 0, text: r.crashed ? `the type check failed to run (exit ${r.status}):\n${r.out}` : formatErrors(fresh) };
    };
    const reset = async (s) => {
      for (const f of changedFiles(ctx.root, copied, s.dir)) {
        if (copied.has(f)) {
          mkdirSync(dirname(join(s.dir, f)), { recursive: true });
          await copyFile(join(ctx.root, f), join(s.dir, f));
        }
      }
      for (const f of strayFiles(copied, s.dir)) rmSync(join(s.dir, f), { force: true });
      if (stampTree(join(s.dir, "node_modules")) !== s.stamp) {
        rmSync(join(s.dir, "node_modules"), RM_OPTIONS);
        s.nm = await copyNodeModules(ctx.root, s.dir);
        s.stamp = stampTree(join(s.dir, "node_modules"));
      }
      await restoreGuarded(s);
    };
    const record = (x, row) => appendJsonl(join(d, "results.jsonl"), { key: x.key, hash: x.hash, check: ctx.checkKey, group: x.group, source: x.source, a: x.a, b: x.b, ...row });
    const settleOne = async (x, slot) => {
      if (stopping()) return;
      const s = await slotOf(slot);
      if (stopping()) return;
      let used = false;
      try {
        const call = (prompt) => paidCall(spend, {
          stage: "merge", maxUsd: AGENT_CALL_MAX_USD, typical: estimate, item: x.key, model, effort, cwd: s.dir, timeoutMs: AGENT_TIMEOUT_MS, prompt,
          args: claudeArgs(model, effort, settings, ["--tools", AGENT_TOOLS, "--permission-mode", "acceptEdits"]),
        }, stopping);
        const calls = [];
        const callNotes = () => calls.map((c) => ({ failed: callFailed(c), budget_hit: c.budgetHit, reply_tail: lastJson(c.result) ? "" : failureText(c) }));
        const answered = (r) => {
          calls.push(r);
          if (r.budgetHit) return callFailed(r) ? null : lastJson(r.result);
          if (callFailed(r)) {
            if (++failedInARow >= STOP_AFTER_FAILED_IN_A_ROW) aborted = `${STOP_AFTER_FAILED_IN_A_ROW} merge calls in a row failed; last reply: ${failureText(r)}`;
            return null;
          }
          failedInARow = 0;
          return lastJson(r.result);
        };
        const unanswered = (r) => record(x, { answer: null, real: false, calls: callNotes(), ...callOutcome(r) });
        const task = mergeTask({ lang, srcRoot: ctx.srcRoot, a: x.a, b: x.b });
        const r1 = await call(task);
        if (!r1) return;
        used = true;
        if (spend.stopped) return;
        let answer = answered(r1);
        if (!answer) return unanswered(r1);
        let tc = await check(s);
        if (answer.merged && !tc.ok && !tc.tampered) {
          for (const f of strayFiles(copied, s.dir)) if (isAgentConfig(f)) rmSync(join(s.dir, f), { force: true });
          const r2 = await call(fixTask(task, tc.text.slice(-FIX_ERROR_CHARS)));
          if (!r2 || spend.stopped) return;
          answer = answered(r2);
          if (!answer) return unanswered(r2);
          tc = await check(s);
        }
        if (spend.stopped) return;
        const changed = changedFiles(ctx.root, copied, s.dir);
        const readWork = (f) => readText(join(s.dir, f));
        const hit = {};
        for (const side of ["a", "b"]) {
          const [f, lo, hi] = splitLoc(x[side]);
          hit[side] = changed.includes(f) && touched(readOrig(f), readWork(f)).some(([i1, i2]) => i1 <= hi && lo <= i2);
        }
        const diff = changed.map((f) => unifiedDiff(splitLinesPy(readOrig(f), true), splitLinesPy(readWork(f), true), f, f)).join("");
        const merged = Boolean(answer.merged);
        const real = isReal({ merged, typeOk: tc.ok, hit, answer, diff, keptText: (side) => readOrig(splitLoc(x[side])[0]) });
        const patch = `patches/${x.key.replace(/[^\w.-]+/g, "_").slice(0, 150)}-${x.hash.slice(0, 8)}.patch`;
        if (diff) writeText(join(d, patch), diff);
        record(x, {
          real, agent_merged: merged, type_ok: tc.ok, hit, fix_round: calls.length > 1, files: changed, answer, patch: diff ? patch : null,
          type_errors_tail: tc.ok ? "" : tc.text.slice(-1500), calls: callNotes(),
        });
      } finally {
        if (used) await reset(s);
      }
      if (!aborted && treeFingerprint(ctx.root) !== before) aborted = "files of the target repository changed while the merge stage ran (no copy writes there, so another process or the user changed them)";
    };
    await inRounds(MAX_ATTEMPTS, () => mergeState(ctx, out, groups).todo, (items) => pool(items, workers, settleOne, spend, () => Boolean(aborted)).then(() => !stopping()));
  });
  return writeStatus(ctx, out, groups, plan, checker, aborted);
}
