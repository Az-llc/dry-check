import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readJson, readJsonl, writeJson } from "./io.mjs";
import { PROVABLE_VERDICTS } from "./rules.mjs";

export const CAUGHT_BY_RUNNING = "caught-by-running";
export const EXIT_CODE_CHECK = "exit code of the test command";
export const TIME_LIMIT_CHECK = "time limit";

const allPassed = (x) => Boolean(x) && x.passed === x.count;

export function baselineOf(a, b) {
  const unloaded = [...new Set([a, b].flatMap((r) => r.unloaded ?? []))];
  if (unloaded.length) return { problem: "unloaded", names: unloaded };
  const exitZero = a.code === 0 && b.code === 0;
  if (!a.results || !b.results) return exitZero ? { mode: "exit-code", exitZero } : { problem: "unreadable" };
  const tests = new Map(), names = new Set([...a.results.keys(), ...b.results.keys()]);
  for (const [name, x] of a.results) {
    const y = b.results.get(name);
    if (allPassed(x) && allPassed(y) && x.count === y.count) tests.set(name, x.count);
  }
  const isFile = (name) => Boolean((a.results.get(name) ?? b.results.get(name)).file);
  const failing = [...names].filter((name) => a.results.get(name)?.failed || b.results.get(name)?.failed);
  const stable = [...tests.keys()].filter((name) => !isFile(name)).length;
  return stable ? { mode: "tests", tests, exitZero, failing, stable, unstable: [...names].filter((name) => !isFile(name)).length - stable } : { problem: "no-stable-tests" };
}

export function runProblems(baseline, run) {
  if (run.timedOut) return [TIME_LIMIT_CHECK];
  const named = [];
  if (baseline.mode === "tests") {
    const known = new Set(baseline.failing);
    for (const [name, count] of baseline.tests) {
      const x = run.results?.get(name);
      if (!allPassed(x) || x.count < count) named.push(name);
    }
    for (const [name, x] of run.results ?? []) if (x.failed && !known.has(name) && !baseline.tests.has(name)) named.push(name);
  }
  return !named.length && baseline.exitZero && run.code !== 0 ? [EXIT_CODE_CHECK] : named;
}

export function driftOf(baseline, caughtBy, unchanged) {
  if (unchanged.timedOut) return [TIME_LIMIT_CHECK];
  if (caughtBy.includes(EXIT_CODE_CHECK)) return unchanged.code === 0 ? [] : [EXIT_CODE_CHECK];
  const failing = new Set(runProblems(baseline, unchanged));
  return caughtBy.filter((name) => failing.has(name));
}

export async function tryRuns(baseline, run, runUnchanged) {
  const first = runProblems(baseline, await run());
  if (!first.length) return baseline.mode === "tests" ? { outcome: "survived" } : { outcome: "inconclusive", reason: "the test command passed, but its output does not show which tests ran" };
  const again = new Set(runProblems(baseline, await run()));
  const both = first.filter((name) => again.has(name));
  if (!both.length) return { outcome: "inconclusive", reason: first.concat([...again]).includes(TIME_LIMIT_CHECK) ? "one of two runs timed out" : "a second run did not confirm the failure" };
  const drift = driftOf(baseline, both, await runUnchanged());
  if (drift.length) return { drift };
  return both[0] === TIME_LIMIT_CHECK ? { outcome: "caught", by: "timeout", timed_out: true } : { outcome: "caught", by: "tests", tests: both };
}

export const REALLY_TRIED = ["caught", "survived", "inconclusive"];

export function ruleProof(edits, rowOf) {
  const tried = [];
  for (const e of edits) {
    const row = rowOf(e);
    if (!row) return { state: "not-tried", tried };
    tried.push({ ...e, ...row });
    if (row.outcome === "survived") return { state: "slips-through", tried };
  }
  const outcomes = tried.map((x) => x.outcome).filter((x) => REALLY_TRIED.includes(x));
  return { state: !outcomes.length ? "no-usable-edit" : outcomes.every((x) => x === "caught") ? "caught" : "unproven", tried };
}

export const stillOpen = (row, timeoutMs) => !row || row.outcome === "inconclusive" || (Boolean(row.timed_out) && (timeoutMs === null || timeoutMs > row.timeout_seconds * 1000));

export function finalVerdict(read, state) {
  if (state === "slips-through") return "hazard";
  return read === "hazard" && state === "caught" ? CAUGHT_BY_RUNNING : read;
}

const hash = (...parts) => createHash("sha1").update(parts.join("\0")).digest("hex").slice(0, 16);
export const commandKey = (command) => hash(command);
export const editKey = (e) => hash(e.file, e.old, e.new);

const PROOF_SHAPE = "clean-run-and-unchanged-check";
export const proofRow = (row) => ({ ...row, shape: PROOF_SHAPE });

export function proofState(ctx, out, rules, command = null) {
  const d = join(out, "prove"), statusPath = join(d, "status.json");
  const saved = existsSync(statusPath) ? readJson(statusPath) : null;
  const key = command === null ? saved?.last : commandKey(command);
  const found = saved?.commands?.[key];
  const status = found?.check_key === ctx.checkKey ? found : null;
  const rows = new Map(readJsonl(join(d, "results.jsonl")).filter((r) => r.shape === PROOF_SHAPE && r.command === key && r.check === ctx.checkKey).map((r) => [`${r.key}#${r.edit}`, r]));
  const rowOf = (g, e) => rows.get(`${g.key}#${editKey(e)}`);
  const targets = (rules.groups ?? []).map((g) => ({ g, r: rules.results.get(g.key) })).filter(({ r }) => PROVABLE_VERDICTS.includes(r?.verdict));
  const proofs = new Map(targets.map(({ g, r }) => [g.key, ruleProof(r.edits, (e) => rowOf(g, e))]));
  const save = (next) => writeJson(statusPath, { last: key, commands: { ...saved?.commands, [key]: next } }, 1);
  return { d, save, status, targets, rowOf, proofs, ran: status !== null };
}

export function proofCounts({ targets, proofs }) {
  const count = (list, x) => list.filter((y) => y === x).length;
  const states = [...proofs.values()].map((p) => p.state);
  const outcomes = [...proofs.values()].flatMap((p) => p.tried.map((x) => x.outcome));
  const tried = [...proofs.values()].filter((p) => p.tried.some((x) => REALLY_TRIED.includes(x.outcome))).length;
  return {
    rules: { total: targets.length, tried, slips_through: count(states, "slips-through"), caught: count(states, "caught"), unproven: count(states, "unproven"), no_usable_edit: count(states, "no-usable-edit"), not_tried: count(states, "not-tried") },
    edits: {
      caught: count(outcomes, "caught"), slipped: count(outcomes, "survived"), inconclusive: count(outcomes, "inconclusive"), not_applicable: count(outcomes, "not-applicable"),
      rejected: targets.reduce((n, { r }) => n + r.edits_rejected.length, 0),
    },
  };
}
