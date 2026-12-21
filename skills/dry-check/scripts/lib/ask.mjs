import { existsSync } from "node:fs";
import { join } from "node:path";
import { callFailed, failureText, inRounds, paidCall, pool } from "./claude.mjs";
import { appendJsonl, readJson, RUN_ID, writeJson } from "./io.mjs";

export const MAX_ATTEMPTS = 3;
const STOP_AFTER_FAILED_IN_A_ROW = 20;

const runsPath = (out) => join(out, "runs.json");
export const lastRuns = (out) => (existsSync(runsPath(out)) ? readJson(runsPath(out)) : {});

export const enterStage = (ctx, stage) => { ctx.runs = { ...ctx.runs, [stage]: RUN_ID }; };
export const recordStage = (out, stage) => writeJson(runsPath(out), { ...lastRuns(out), [stage]: RUN_ID }, 1);

export function attemptCounts(ctx, stage, rows, idOf) {
  const run = ctx.runs?.[stage] ?? RUN_ID;
  const n = new Map();
  for (const f of rows) {
    if (f.final) n.set(idOf(f), Infinity);
    else if (f.run === run && !f.clamped) n.set(idOf(f), (n.get(idOf(f)) ?? 0) + 1);
  }
  return n;
}

export function neverGaveUp(todo, rows, idOf, rowId) {
  const n = new Map();
  for (const f of rows) if (!f.clamped) n.set(rowId(f), (n.get(rowId(f)) ?? 0) + (f.final ? MAX_ATTEMPTS : 1));
  return todo.filter((x) => (n.get(idOf(x)) ?? 0) < MAX_ATTEMPTS);
}

export const callOutcome = (r) => ({ run: RUN_ID, ...(r.budgetHit ? (r.clamped ? { clamped: true } : { final: true }) : {}) });

export async function askAll({ spend, label, rounds = MAX_ATTEMPTS, todoOf, workers, callOf, accept, failuresPath, failureId }) {
  let failedInARow = 0, aborted = null;
  const halted = () => Boolean(aborted) || spend.capped || spend.stopped;
  await inRounds(rounds, todoOf, (todo) => pool(todo, workers, async (x) => {
    if (aborted) return;
    const r = await paidCall(spend, callOf(x, halted), halted);
    if (!r) return;
    if (!callFailed(r) && accept(x, r.result)) {
      failedInARow = 0;
      return;
    }
    appendJsonl(failuresPath, { ...failureId(x), exit: r.code, reply_tail: failureText(r), ...callOutcome(r) });
    if (!r.budgetHit && ++failedInARow >= STOP_AFTER_FAILED_IN_A_ROW) aborted = `${STOP_AFTER_FAILED_IN_A_ROW} ${label} calls in a row gave no answer; last reply: ${failureText(r)}`;
  }, spend, () => aborted).then(() => !aborted && !spend.capped && !spend.stopped));
  return aborted;
}
