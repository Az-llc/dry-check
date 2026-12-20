import { join } from "node:path";
import { Spend } from "./claude.mjs";
import { readJson, round, splitLoc } from "./io.mjs";
import { judgeState } from "./judge.mjs";
import { mergeState } from "./merge.mjs";
import { rotState } from "./rot.mjs";

export const USD_PER_CALL = { judge: 0.0015, merge: 0.05, rot: 0.015 };
export const PRICE_BASIS = {
  judge: "measured: 0.0013-0.0015 USD a pair on earlier runs (haiku, one pair a call)",
  merge: "measured: 0.04-0.053 USD a pair, fix rounds included, on two mid-size open-source TS repositories (sonnet, medium)",
  rot: "measured: 0.015 USD a question on one open-source TS repository (sonnet, medium)",
};
export const PROJECTION = { sameShare: 0.31, relatedFamilyShare: 0.49, realShareOfMerged: 0.29, pairsPerGroup: 1.1 };
export const PROJECTION_BASIS = "shares measured on two mid-size open-source TS repositories: judged same 28-34% of pairs, family pairs judged related 44-54%, merged pairs real 29%; 1.1 real pairs per question measured on one repository";
export const STAGES = ["judge", "merge", "rot"];

export function spentByStage(out) {
  const spend = new Spend(join(out, "ai-calls.jsonl"), Infinity);
  return Object.fromEntries(STAGES.map((s) => [s, round(spend.rows.filter((r) => r.stage === s).reduce((a, r) => a + r.cost, 0), 2)]));
}

export function estimate(ctx, out, mergeGroups) {
  const spend = new Spend(join(out, "ai-calls.jsonl"), Infinity);
  const price = (stage) => {
    const n = spend.rows.filter((r) => r.stage === stage && !r.failed && !r.estimated && r.cost > 0).length;
    return n ? { usd_per_call: round(spend.typical(stage, 0), 4), price_basis: `average of ${n} answered calls so far` } : { usd_per_call: USD_PER_CALL[stage], price_basis: PRICE_BASIS[stage] };
  };
  const js = judgeState(ctx, out);
  const judgeDone = js.todo.length === 0;
  const familyPairs = readJson(join(out, "families", "families.json")).pairs.filter((r) => !ctx.isTest(splitLoc(r.a)[0]) && !ctx.isTest(splitLoc(r.b)[0])).length;
  const stages = { judge: { calls: js.todo.length, count_basis: "exact", ...price("judge") } };

  let mergePairs, sameCount, mergeDone = false;
  if (judgeDone) {
    const ms = mergeState(ctx, out, mergeGroups);
    mergePairs = ms.items.length;
    mergeDone = ms.todo.length === 0;
    stages.merge = { calls: ms.todo.length, count_basis: "exact pairs (one agent call per pair, a second when the first change fails the type check)", ...price("merge") };
    sameCount = js.items.filter((x) => js.verdictOf(x)?.verdict === "same").length;
  } else {
    sameCount = Math.round(js.items.length * PROJECTION.sameShare);
    mergePairs = Math.round((mergeGroups.includes("related") ? familyPairs * PROJECTION.relatedFamilyShare : 0) + (mergeGroups.includes("same") ? sameCount : 0));
    stages.merge = { calls: mergePairs, count_basis: `projected pairs; ${PROJECTION_BASIS}`, ...price("merge") };
  }
  if (mergeDone) {
    stages.rot = { calls: rotState(ctx, out, mergeGroups).todo.length, count_basis: "exact", ...price("rot") };
  } else {
    const judgeOnly = mergeGroups.includes("same") ? 0 : sameCount;
    const groups = Math.round((judgeOnly + mergePairs * PROJECTION.realShareOfMerged) / PROJECTION.pairsPerGroup);
    stages.rot = {
      calls: groups,
      count_basis: `projected groups: pairs judged same${mergeGroups.includes("same") ? " that the merge confirms" : " (they go to rot without a merge)"} plus pairs the merge confirms, joined where places overlap; ${PROJECTION_BASIS}`,
      ...price("rot"),
    };
  }
  for (const s of STAGES) stages[s].usd = round(stages[s].calls * stages[s].usd_per_call, 2);
  return { stages, total_usd: round(STAGES.reduce((a, s) => a + stages[s].usd, 0), 2), spent_usd: spentByStage(out) };
}
