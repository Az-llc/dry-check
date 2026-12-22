import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withoutAgentEnv } from "./claude.mjs";
import { diskCheck, replaceFile, repositoryCopies, typeBaseline } from "./copies.mjs";
import { planEdit } from "./edits.mjs";
import { isCodeFile, isDeclaration } from "./files.mjs";
import { appendJsonl, round, UserError, writeJson } from "./io.mjs";
import { checkLabel } from "./merge.mjs";
import { runProcess } from "./procs.mjs";
import { baselineOf, commandKey, editKey, proofCounts, proofRow, proofState, stillOpen, tryRuns } from "./proof.mjs";
import { riskOrder } from "./rot.mjs";
import { rulePlaces } from "./rules.mjs";
import { parseTestOutput } from "./testresults.mjs";
import { formatErrors, missingDependencies, missingDependenciesMessage, newErrors, normalizePaths, runTsc } from "./typescript.mjs";
import { treeFingerprint, withWorkDir } from "./workspace.mjs";

const BASELINE_TIMEOUT_MS = 30 * 60 * 1000;
const MIN_TIMEOUT_MS = 60 * 1000;
const TIMEOUT_FACTOR = 3;
const MAX_NAMES_KEPT = 10;
const MAX_FAILING_LISTED = 20;
const TAIL_CHARS = 1500;

// Only a check the repository itself has can catch a change there, so the generated config and the added --checkJs of the merge stage are not used here.
export const ownTypeCheck = (plan) => ({ ...plan, args: [], ...(plan.kind === "generated" ? { kind: "none" } : { label: `tsc --noEmit -p ${plan.config}` }) });

export const testEnv = (base = process.env) => ({ ...withoutAgentEnv(base), CI: "1" });

export const defaultTimeoutMs = (runMs) => Math.max(MIN_TIMEOUT_MS, TIMEOUT_FACTOR * Math.max(...runMs));

const names = (list) => `${list.slice(0, MAX_NAMES_KEPT).join("; ")}${list.length > MAX_NAMES_KEPT ? ` (+${list.length - MAX_NAMES_KEPT} more)` : ""}`;

const baselineHelp = {
  unreadable: () => "The output is neither TAP nor Jest-style JSON on stdout, so dry-check cannot tell which tests pass, and the exit code is no help when it is not 0 on unchanged code. Add a reporter to --test-command: npx ava --tap, node --test --test-reporter=tap, npx jest --json, or npx vitest run --reporter=json (through a package script: npm test -- <flags>).",
  "no-stable-tests": () => "No test passed in both runs, so nothing could catch a change.",
  unloaded: (b) => `These test files did not load, so their tests cannot catch anything: ${names(b.names)}. When they need a build, put it into the command; otherwise exclude them in the command.`,
};
const COPY_HELP = "The copy has no files that git ignores (build output, for example), no .env* and .npmrc files and no .git folder; when the tests need a build, put it into the command.";

const tail = (run) => `${run.stdout}\n${run.stderr}`.trim().slice(-TAIL_CHARS);

class Stop extends Error {}

export async function runProve({ ctx, out, rulesOf, ts, checker, plan: mergePlan, command, timeoutSeconds, log, report }) {
  const state = () => proofState(ctx, out, rulesOf(), command);
  const plan = ownTypeCheck(mergePlan);
  const start = state();
  const key = commandKey(command);
  const explicitMs = timeoutSeconds ? timeoutSeconds * 1000 : null;
  let run = start.status?.run ?? null, aborted = null, warning = null;
  const writeStatus = () => {
    const after = state(), counts = proofCounts(after);
    const status = { test_command: command, command_key: key, check_key: ctx.checkKey, run, ...counts, complete: counts.rules.not_tried === 0 && !aborted, aborted };
    after.save(status);
    return status;
  };
  const finish = () => {
    try {
      return { status: writeStatus(), report: report() };
    } catch (e) {
      if (!aborted) throw e;
      return { status: { test_command: command, run, complete: false, aborted }, report: null };
    }
  };
  const record = (g, edit, row) => appendJsonl(join(start.d, "results.jsonl"), proofRow({ key: g.key, edit: editKey(edit), command: key, check: ctx.checkKey, file: edit.file, ...row }));

  const checked = plan.kind === "none" ? null : new Set(plan.files);
  const copies = repositoryCopies(ctx, plan, checker);
  const planned = (edit, places) => {
    if (!copies.copied.has(edit.file)) return { problem: "the file is not in the copy" };
    if (!isCodeFile(edit.file) || isDeclaration(edit.file) || ctx.isTest(edit.file)) return { problem: "the file is not a source file outside the tests" };
    if (checked && !checked.has(edit.file)) return { problem: `the type check (${plan.config}) does not list the file; pass --tsconfig with a config that does` };
    const raw = readFileSync(join(ctx.root, edit.file)), text = raw.toString("utf8");
    return Buffer.from(text, "utf8").equals(raw) ? planEdit(edit, { raw: text, places, ts }) : { problem: "the file is not UTF-8" };
  };
  let todo = [];
  const targets = [...start.targets].sort((x, y) => (x.r.verdict !== "hazard") - (y.r.verdict !== "hazard") || riskOrder(x.r.risk) - riskOrder(y.r.risk));
  for (const { g, r } of targets) {
    if (start.proofs.get(g.key).state === "slips-through") continue;
    const open = [];
    for (const edit of r.edits) {
      const row = start.rowOf(g, edit);
      if (!stillOpen(row, explicitMs)) continue;
      const p = planned(edit, rulePlaces(g, r));
      if (p.problem) record(g, edit, { outcome: "not-applicable", reason: p.problem });
      else open.push({ edit, row, text: p.text });
    }
    if (open.length) todo.push({ g, open });
  }
  if (!todo.length) return finish();

  const missing = missingDependencies(ctx.root);
  if (missing.length) throw new UserError(missingDependenciesMessage(ctx.root, missing), 2);
  diskCheck(ctx, 1, { what: "prove", fix: "Set TMPDIR (TEMP on Windows)" });
  const done = await withWorkDir(ctx.root, "prove-", async (runDir) => {
    const dir = join(runDir, "repo");
    const before = treeFingerprint(ctx.root);
    const checkRepository = () => {
      if (treeFingerprint(ctx.root) !== before) throw new Stop("files of the target repository changed while prove ran (dry-check writes only to the copy, so the test command, another process or the user changed them)");
    };
    // Outside Windows the commands in node_modules/.bin are links to files; without fileLinks the test command does not find its runner.
    await copies.create(dir, { fileLinks: true });
    const typeBase = plan.kind === "none" ? null : await typeBaseline({ ctx, plan, checker, dir, runDir });
    const env = testEnv(), relativeNames = new Map();
    const toRelative = (p) => {
      if (!relativeNames.has(p)) relativeNames.set(p, normalizePaths(p, [[dir, ""]]).replace(/\\/g, "/"));
      return relativeNames.get(p);
    };
    const prepare = async (change) => {
      try {
        await copies.restoreFiles(dir);
        if (change) replaceFile(join(dir, change.edit.file), change.text);
      } catch (e) {
        checkRepository();
        throw new Stop(`the copy could not be restored between two runs (${e.message}); a process the tests left running may hold its files`);
      }
    };
    const runTests = async (change, timeoutMs) => {
      await prepare(change);
      const t0 = Date.now();
      const p = await runProcess(command, [], { cwd: dir, env, timeoutMs, shell: true });
      const ms = Date.now() - t0;
      checkRepository();
      const parsed = parseTestOutput(p.stdout, toRelative);
      return { ...p, ms, results: parsed?.results ?? null, unloaded: parsed?.unloaded ?? [], format: parsed?.format };
    };
    try {
      const baselineMs = explicitMs ?? BASELINE_TIMEOUT_MS;
      const baselineRuns = [];
      for (const n of [1, 2]) {
        const r = await runTests(null, baselineMs);
        if (r.timedOut) throw new UserError(`the test command did not finish in ${baselineMs / 1000} seconds on an unchanged copy; pass a longer --prove-timeout, or a command that runs fewer tests and leaves no process running.\n${tail(r)}`, 2);
        log(`baseline run ${n} of 2: ${round(r.ms / 1000, 1)} s, ${r.results ? `${r.results.size} names` : `exit code ${r.code}`}`);
        baselineRuns.push(r);
      }
      const baseline = baselineOf(...baselineRuns);
      if (baseline.problem) throw new UserError(`the test command cannot be used on an unchanged copy (exit codes ${baselineRuns.map((r) => r.code).join(" and ")}). ${baselineHelp[baseline.problem](baseline)} ${COPY_HELP}\nEnd of the output:\n${tail(baselineRuns[1])}`, 2);
      const timeoutMs = explicitMs ?? defaultTimeoutMs(baselineRuns.map((r) => r.ms));
      const readTests = baseline.mode === "tests";
      run = {
        baseline_seconds: baselineRuns.map((r) => round(r.ms / 1000, 1)), timeout_seconds: round(timeoutMs / 1000, 1),
        results_from: readTests ? baselineRuns[1].format : baseline.mode, stable_tests: readTests ? baseline.stable : null, unstable_tests: readTests ? baseline.unstable : null,
        failing_on_unchanged: readTests ? baseline.failing.slice(0, MAX_FAILING_LISTED) : [], failing_on_unchanged_count: readTests ? baseline.failing.length : 0,
        type_check: typeBase ? checkLabel(plan, checker, typeBase.errors.length) : null,
      };
      writeStatus();
      todo = todo.map(({ g, open }) => ({ g, open: open.filter((x) => stillOpen(x.row, timeoutMs)) })).filter((x) => x.open.length);
      log(`${todo.reduce((n, t) => n + t.open.length, 0)} edits of ${todo.length} rules to try, timeout ${run.timeout_seconds} s a test run`);

      const attempt = async (change) => {
        if (typeBase) {
          await prepare(change);
          const r = await runTsc(checker.tsc, plan, dir, runDir);
          if (r.crashed) return { outcome: "inconclusive", reason: "the type check could not run after the edit" };
          const fresh = newErrors(typeBase.errors, r.errors);
          if (fresh.length) return { outcome: "caught", by: "types", errors: formatErrors(fresh.slice(0, MAX_NAMES_KEPT)).slice(0, TAIL_CHARS) };
        }
        return tryRuns(baseline, () => runTests(change, timeoutMs), () => runTests(null, timeoutMs));
      };
      for (const [i, { g, open }] of todo.entries()) {
        for (const change of open) {
          const t0 = Date.now();
          const { tests, drift, ...result } = await attempt(change);
          if (drift) throw new Stop(`the test command no longer passes on the unchanged copy (${names(drift)}), so its failures say nothing about the edits: a service, a port, the disk or an unstable test may be the cause. The edit tried last was not recorded; the same command continues from there`);
          const caughtBy = tests ? { tests: tests.slice(0, MAX_NAMES_KEPT), tests_count: tests.length } : {};
          record(g, change.edit, { ...result, ...caughtBy, timeout_seconds: run.timeout_seconds, seconds: round((Date.now() - t0) / 1000, 1) });
          if (result.outcome === "survived") break;
        }
        log(`${i + 1} of ${todo.length} rules tried`);
      }
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      aborted = e.message;
    }
    return finish();
  }, { onLeft: (dir, e) => { warning = `the copy ${dir} could not be removed (${e.message}); a process the tests left running may hold it. Delete the folder once that process has ended.`; } });
  return { ...done, warning };
}
