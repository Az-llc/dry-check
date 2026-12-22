#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { lastRuns } from "./lib/ask.mjs";
import { command, NO_EFFORT, Spend } from "./lib/claude.mjs";
import { isInside, isTsFile, targetContext } from "./lib/files.mjs";
import { readJson, round, UserError, writeJson } from "./lib/io.mjs";
import { judgeState, runJudge } from "./lib/judge.mjs";
import { checkLabel, DEFAULT_MERGE_GROUPS, mergeDiskCheck, runMerge } from "./lib/merge.mjs";
import { runProve } from "./lib/prove.mjs";
import { buildReport } from "./lib/report.mjs";
import { rotState, runRot } from "./lib/rot.mjs";
import { CLUSTER_STAGE, rulesState, runRules } from "./lib/rules.mjs";
import { estimate, spentByStage, STAGES, USD_PER_CALL } from "./lib/estimate.mjs";
import { runFamiliesStage, runScriptsStage, sourceFingerprint } from "./lib/stages.mjs";
import { missingDependencies, missingDependenciesMessage, planTypeCheck, publicPlan, resolveTypeScript, uncoveredMessage } from "./lib/typescript.mjs";
import { killAllChildren } from "./lib/procs.mjs";
import { measureNodeModules, removeLiveWorkDirs } from "./lib/workspace.mjs";

const HELP = `dry-check: find duplicated logic in a TypeScript/JavaScript repository.

  node dry-check.mjs check    --root <repo> [--out <dir>] [--src <dir>] [--tests <list>] [--tsconfig <file>] [--typescript <dir>]
  node dry-check.mjs scan     --root <repo> [same options as check] [--stages <list>]
  node dry-check.mjs estimate --root <repo> [--out <dir>] [--stages <list>]
  node dry-check.mjs run      --root <repo> --max-usd <n> [--out <dir>] [--stages judge,merge,rot,rules]
  node dry-check.mjs prove    --root <repo> --test-command "<command>" [--out <dir>] [--prove-timeout <seconds>]
  node dry-check.mjs report   --root <repo> [--out <dir>]

scan runs the free stages and prints the AI cost estimate. run makes the AI calls (judge, merge, rot,
rules) and stops starting new calls once the AI spend recorded in the output folder reaches --max-usd.
prove makes no AI calls. It applies the one-sided edits the rules stage proposed, one at a time, in a temporary copy of
the repository, and runs the repository's type check and the test command there, to see which edits slip past them. The
command runs through the shell with the repository's own code and whatever that does (network, services), so prove
never runs without --test-command. A command that prints TAP or Jest-style JSON on stdout is read test by test
(npx ava --tap, node --test --test-reporter=tap, npx jest --json, npx vitest run --reporter=json); any other
command can only show that an edit is caught, through its exit code, not that it slips through. The shell is cmd.exe on
Windows and /bin/sh elsewhere, so a package binary needs npx or a package script.
--prove-timeout is the limit of one test run (default: three times the unchanged copy's run, at least 60 seconds).
Every stage caches its results in the output folder, so running a command again resumes.
--stages picks the AI stages; they always run in the order judge, merge, rot, rules. judge,rot,rules skips the
merge: nothing is type-checked then, and the pairs judged only related are left out.
--src, --tests, --tsconfig and --typescript are stored in the output folder and apply to later commands;
passing one again changes it. --tsconfig is relative to the repository root or absolute (inside the root).
--typescript <dir> is a TypeScript 5 package used to parse the code when the repository's own TypeScript has
no classic compiler API (TypeScript 7), or the type checker when the repository has no TypeScript.

Options of run: --merge-groups related|same,related, --judge-model, --judge-effort, --merge-model,
--merge-effort, --rot-model, --rot-effort, --rules-model, --rules-effort, --judge-workers, --merge-workers, --rot-workers,
--rules-workers.
--judge-effort none leaves the effort flag out. Without --rules-model, the model of the last rules run in the output
folder is used, else sonnet.`;

const DEFAULTS = {
  "judge-model": "haiku", "judge-effort": NO_EFFORT, "merge-model": "sonnet", "merge-effort": "medium", "rot-model": "sonnet", "rot-effort": "medium",
  "rules-model": "sonnet", "rules-effort": "medium",
  "judge-workers": "12", "merge-workers": "4", "rot-workers": "4", "rules-workers": "4",
};

const STORED = ["src", "tests", "tsconfig", "typescript"];
const OPTIONS = new Set(["root", "out", "max-usd", "stages", "merge-groups", "test-command", "prove-timeout", ...STORED, ...Object.keys(DEFAULTS)]);

function parseCommandLine(argv) {
  const values = {}, positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") values.help = true;
    else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const k = eq < 0 ? a.slice(2) : a.slice(2, eq);
      if (!OPTIONS.has(k)) throw new UserError(`unknown option --${k}\n${HELP}`);
      values[k] = eq < 0 ? argv[++i] : a.slice(eq + 1);
      if (values[k] === undefined) throw new UserError(`--${k} needs a value`);
    } else positionals.push(a);
  }
  return { values, positionals };
}

const defaultOut = (root) => join(tmpdir(), "dry-check", `${basename(root)}-${createHash("sha1").update(root).digest("hex").slice(0, 8)}`);

const rootRelative = (root, p, flag) => {
  const abs = resolve(root, p);
  if (!isInside(root, abs)) throw new UserError(`--${flag} ${p} is outside ${root}`, 2);
  return relative(root, abs).split(sep).join("/") || ".";
};

function storedOptions(v, root, cfg) {
  const given = {
    src: v.src === undefined ? undefined : rootRelative(root, v.src, "src"),
    tests: v.tests,
    tsconfig: v.tsconfig === undefined ? undefined : rootRelative(root, v.tsconfig, "tsconfig"),
    typescript: v.typescript === undefined ? undefined : resolve(v.typescript),
  };
  return Object.fromEntries(STORED.map((k) => [k, given[k] ?? cfg?.[k] ?? null]));
}

function setup(v, { needScan }) {
  if (!v.root) throw new UserError("--root is required");
  const root = resolve(v.root);
  const out = resolve(v.out ?? defaultOut(root));
  if (isInside(root, out)) throw new UserError(`the output folder must be outside the repository: ${out}`);
  const cfgPath = join(out, "config.json");
  const prev = existsSync(cfgPath) ? readJson(cfgPath) : null;
  if (prev && resolve(prev.root) !== root) throw new UserError(`${out} holds results for ${prev.root}; pass another --out`);
  if (needScan && !existsSync(join(out, "scripts", "meta.json"))) throw new UserError(`no scan in ${out}; run scan first`);
  const cfg = { ...prev, root, ...storedOptions(v, root, prev), merge_groups: v["merge-groups"] ?? prev?.merge_groups ?? DEFAULT_MERGE_GROUPS.join(",") };
  const ctx = targetContext({ root, src: cfg.src ?? undefined, tests: cfg.tests ?? undefined });
  const persist = () => {
    if (!prev || JSON.stringify({ ...prev, created: null }) !== JSON.stringify({ ...cfg, created: null })) writeJson(cfgPath, { ...cfg, created: cfg.created ?? new Date().toISOString() }, 1);
  };
  return { root, out, cfg, ctx, persist };
}

function describe(ctx, out, cfg) {
  const sources = ctx.sources({ declarations: false, tests: false });
  const base = {
    root: ctx.root, out, listing: ctx.listing, src: ctx.srcRoot, tests: ctx.tests,
    source_files: { ts: sources.filter(isTsFile).length, js: sources.filter((f) => !isTsFile(f)).length },
  };
  const ts = resolveTypeScript(ctx.root, cfg.typescript);
  const plan = planTypeCheck(ts.parser.ts, ctx, cfg.tsconfig);
  const warnings = [];
  const missing = missingDependencies(ctx.root);
  if (missing.length) warnings.push(missingDependenciesMessage(ctx.root, missing));
  if (plan.uncovered.length) warnings.push(uncoveredMessage(plan));
  const nm = measureNodeModules(ctx.root);
  ctx.fingerprint = sourceFingerprint(ctx, ts.parser.version);
  ctx.checkKey = createHash("sha1").update(JSON.stringify([plan.config, plan.args, plan.extra_files, ts.checker.version, ctx.fingerprint])).digest("hex").slice(0, 16);
  return {
    ...base,
    typescript: { parser: { version: ts.parser.version, dir: ts.parser.dir }, checker: { version: ts.checker.version, dir: ts.checker.dir, source: ts.checker.source } },
    typecheck: { ...publicPlan(plan), label: checkLabel(plan, ts.checker, 0) },
    node_modules: { files: nm.files, bytes: nm.bytes, note: "the merge stage copies it once per merge worker, prove copies it once" },
    ...(missing.length ? { missing_dependencies: missing } : {}),
    ...(warnings.length ? { warning: warnings.join("\n") } : {}),
    ts, plan,
  };
}

function scanStages(ctx, out, d) {
  const scripts = runScriptsStage(ctx, d.ts.parser.ts, out, ctx.fingerprint);
  const families = runFamiliesStage(ctx, d.ts.parser.ts, out, ctx.fingerprint);
  return { scripts: { cached: !!scripts.cached, units: scripts.units, merged_pairs: scripts.merged_pairs, top: scripts.top }, families: { cached: !!families.cached, unique_pairs: families.unique_pairs, by_kind: families.pairs_by_kind } };
}

const publicDescribe = ({ ts, plan, ...rest }) => rest;
const groupsOf = (cfg) => {
  const g = (cfg.merge_groups ?? DEFAULT_MERGE_GROUPS.join(",")).split(",").filter(Boolean);
  if (!g.length || g.some((x) => !["same", "related"].includes(x))) throw new UserError(`--merge-groups takes related, same or same,related, not ${cfg.merge_groups}`);
  return g;
};

const stagesOf = (v) => {
  const wanted = (v.stages ?? STAGES.join(",")).split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = wanted.filter((s) => !STAGES.includes(s));
  if (!wanted.length || unknown.length) throw new UserError(`--stages takes a list of ${STAGES.join(", ")}, not ${v.stages}`);
  return wanted;
};

function proveOptions(v) {
  const command = (v["test-command"] ?? "").trim();
  if (!command) throw new UserError("prove runs the repository's own code, so it needs --test-command <command>, the command the user agreed to run in a copy of the repository");
  const timeoutSeconds = v["prove-timeout"] === undefined ? null : Number(v["prove-timeout"]);
  if (timeoutSeconds !== null && !(timeoutSeconds > 0 && timeoutSeconds * 1000 < 2 ** 31)) throw new UserError(`--prove-timeout takes a number of seconds, not ${v["prove-timeout"]}`);
  return { command, timeoutSeconds };
}

const notRemoved = (dirs) => (dirs.length ? { not_removed: dirs } : {});

function onSignal(spend, out) {
  const stop = (signal) => {
    killAllChildren();
    spend?.settleAllAsEstimated(`stopped by ${signal}`);
    const left = removeLiveWorkDirs();
    writeSync(1, `${JSON.stringify({ out, ...notRemoved(left), stopped: `interrupted by ${signal}`, ...(spend ? { spent_usd: round(spend.spent, 2) } : {}) })}\n`);
    process.exit(130);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

function rulesModelOf(v, out) {
  const path = join(out, "rules", "status.json");
  return v["rules-model"] ?? (existsSync(path) ? readJson(path).model : null) ?? DEFAULTS["rules-model"];
}

async function main() {
  const { values: v, positionals } = parseCommandLine(process.argv.slice(2));
  const cmd = positionals[0];
  if (v.help || !cmd) return { help: HELP };
  const wanted = stagesOf(v);
  const prove = cmd === "prove" ? proveOptions(v) : null;
  const estimateOptions = (out) => ({ wanted, rulesModel: rulesModelOf(v, out) });
  if (cmd === "check") {
    const { ctx, out, cfg, persist } = setup(v, { needScan: false });
    const d = describe(ctx, out, cfg);
    groupsOf(cfg);
    persist();
    return publicDescribe(d);
  }
  if (cmd === "scan") {
    const { ctx, out, cfg, persist } = setup(v, { needScan: false });
    const d = describe(ctx, out, cfg);
    const mergeGroups = groupsOf(cfg);
    persist();
    const stages = scanStages(ctx, out, d);
    return { ...publicDescribe(d), stages, estimate: estimate(ctx, out, mergeGroups, estimateOptions(out)) };
  }
  const { ctx, out, cfg, persist } = setup(v, { needScan: true });
  const d = describe(ctx, out, cfg);
  const mergeGroups = groupsOf(cfg);
  persist();
  scanStages(ctx, out, d);
  if (cmd === "estimate") return { out, merge_groups: mergeGroups, ...estimate(ctx, out, mergeGroups, estimateOptions(out)) };
  if (cmd === "report") {
    ctx.runs = lastRuns(out);
    return reportOf(ctx, out, mergeGroups, d, rulesModelOf(v, out));
  }
  if (prove) {
    ctx.runs = lastRuns(out);
    const rulesModel = rulesModelOf(v, out);
    const rulesOf = () => rulesState(ctx, out, mergeGroups, rulesModel);
    const { groups, results } = rulesOf();
    if (!groups?.some((g) => results.has(g.key))) throw new UserError("prove tries the edits of the rules stage, and no rule has an answer yet; finish the run command first");
    onSignal(null, out);
    const r = await runProve({
      ctx, out, rulesOf, ts: d.ts.parser.ts, checker: d.ts.checker, plan: d.plan, ...prove, log: (line) => process.stderr.write(`prove: ${line}\n`), report: () => reportOf(ctx, out, mergeGroups, d, rulesModel),
    });
    return { out, prove: r.status, stopped: r.status.aborted ? `aborted: ${r.status.aborted}` : null, ...(r.warning ? { warning: r.warning } : {}), report: r.report };
  }
  if (cmd !== "run") throw new UserError(`unknown command ${cmd}\n${HELP}`);

  const cap = Number(v["max-usd"]);
  if (!(cap > 0)) throw new UserError("run needs --max-usd <USD>, the cap on the AI spend recorded in the output folder");
  const o = { ...DEFAULTS, ...Object.fromEntries(Object.keys(DEFAULTS).filter((k) => v[k]).map((k) => [k, v[k]])), "rules-model": rulesModelOf(v, out) };
  ctx.runs = lastRuns(out);
  for (const k of Object.keys(DEFAULTS).filter((k) => k.endsWith("-workers"))) {
    if (!/^[1-9]\d*$/.test(o[k])) throw new UserError(`--${k} takes a whole number of 1 or more, not ${o[k]}`);
  }
  if (wanted.includes("merge") && d.missing_dependencies) throw new UserError(missingDependenciesMessage(ctx.root, d.missing_dependencies), 2);
  if (wanted.includes("merge") && d.plan.uncovered.length) throw new UserError(uncoveredMessage(d.plan), 2);
  if (wanted.includes("merge")) mergeDiskCheck(ctx, Number(o["merge-workers"]));
  if (wanted.includes("rules") && !wanted.includes("judge")) {
    const open = judgeState(ctx, out).todo.length;
    if (open) throw new UserError(`the rules stage needs a finished judge stage, and ${open} pairs have no answer yet; run with --stages judge,rot,rules, or with merge as well`);
  }
  if (wanted.includes("rules") && !wanted.includes("rot")) {
    if (wanted.includes("judge") || wanted.includes("merge")) throw new UserError("judge and merge can change the findings that rules groups, so rules needs rot in the same run; add rot to --stages");
    const open = rotState(ctx, out, mergeGroups).todo.length;
    if (open) throw new UserError(`the rules stage groups the findings of the rot stage, and ${open} rot groups have no answer yet; run with --stages rot,rules`);
  }
  try {
    command([]);
  } catch (e) {
    throw new UserError(e.message, 2);
  }
  const spend = new Spend(join(out, "ai-calls.jsonl"), cap);
  onSignal(spend, out);
  const result = { out, cap_usd: cap, merge_groups: mergeGroups, stages: {}, stopped: null };
  const finish = (stopped) => ({ ...result, stopped, spent_usd: round(spend.spent, 2), spent_by_stage: spentByStage(out), estimate_left: estimate(ctx, out, mergeGroups, estimateOptions(out)) });
  const stopReason = (s) => (s.aborted ? `aborted: ${s.aborted}` : spend.capped ? "cap reached" : "incomplete");
  if (wanted.includes("judge")) {
    const s = await runJudge({ ctx, out, spend, model: o["judge-model"], effort: o["judge-effort"], workers: Number(o["judge-workers"]), estimate: USD_PER_CALL.judge });
    result.stages.judge = s;
    if (!s.complete || s.aborted) return finish(stopReason(s));
  }
  if (wanted.includes("merge")) {
    const s = await runMerge({ ctx, out, spend, checker: d.ts.checker, plan: d.plan, groups: mergeGroups, model: o["merge-model"], effort: o["merge-effort"], workers: Number(o["merge-workers"]), estimate: USD_PER_CALL.merge });
    result.stages.merge = s;
    if (!s.complete || s.aborted) return finish(stopReason(s));
  }
  if (wanted.includes("rot")) {
    const s = await runRot({ ctx, out, spend, mergeGroups, model: o["rot-model"], effort: o["rot-effort"], workers: Number(o["rot-workers"]), estimate: USD_PER_CALL.rot });
    result.stages.rot = s;
    result.report = reportOf(ctx, out, mergeGroups, d, o["rules-model"]);
    if (!s.complete || s.aborted) return finish(stopReason(s));
  }
  if (wanted.includes("rules")) {
    const s = await runRules({ ctx, out, spend, mergeGroups, model: o["rules-model"], effort: o["rules-effort"], workers: Number(o["rules-workers"]), estimate: { cluster: USD_PER_CALL[CLUSTER_STAGE], verify: USD_PER_CALL.rules } });
    result.stages.rules = s;
    result.report = reportOf(ctx, out, mergeGroups, d, o["rules-model"]);
    if (!s.complete || s.aborted) return finish(stopReason(s));
  }
  return finish(null);
}

function reportOf(ctx, out, mergeGroups, d, rulesModel) {
  const statusPath = join(out, "merge", "status.json");
  const label = existsSync(statusPath) ? readJson(statusPath).check : checkLabel(d.plan, d.ts.checker, 0);
  return buildReport({ ctx, out, mergeGroups, checkLabel: label, spentByStage: spentByStage(out), rulesModel });
}

main().then((r) => {
  if (r.help) process.stdout.write(`${r.help}\n`);
  else process.stdout.write(`${JSON.stringify(r, null, 1)}\n`);
}, (e) => {
  killAllChildren();
  const left = removeLiveWorkDirs();
  process.stdout.write(`${JSON.stringify({ error: e.message, ...notRemoved(left) })}\n`);
  if (!(e instanceof UserError)) process.stderr.write(`${e.stack}\n`);
  process.exitCode = e instanceof UserError ? e.exitCode : 1;
});
