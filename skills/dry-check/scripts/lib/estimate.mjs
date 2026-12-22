import { join } from "node:path";
import { Spend } from "./claude.mjs";
import { readJson, round, splitLoc } from "./io.mjs";
import { judgeState } from "./judge.mjs";
import { mergeState } from "./merge.mjs";
import { ROT_MATCH, rotState } from "./rot.mjs";
import { CLUSTER_STAGE, rulesFindings, projectedClusterCalls, rulesState, VERIFY_MATCH } from "./rules.mjs";

export const USD_PER_CALL = { judge: 0.0015, merge: 0.05, rot: 0.015, rules: 0.133, [CLUSTER_STAGE]: 0.069 };
export const PRICE_BASIS = {
  judge: "measured: 0.0013-0.0015 USD a pair on earlier runs (haiku, one pair a call)",
  merge: "measured: 0.04-0.053 USD a pair, fix rounds included, on two mid-size open-source TS repositories (sonnet, medium)",
  rot: "measured: 0.015 USD a question on one open-source TS repository (sonnet, medium); since 0.4.0 the reply also says whether the places differ today, which is not measured",
  rules: "measured with version 0.3.0: 0.133 USD a rule, on 106 rules of one open-source TS repository (sonnet, medium); since 0.4.0 the reply also lists trial edits, which is not measured",
  [CLUSTER_STAGE]: "measured: 0.069 USD a call, on 4 calls for one open-source TS repository (sonnet, medium)",
};
export const PROJECTION = { sameShare: 0.31, relatedFamilyShare: 0.49, realShareOfMerged: 0.29, pairsPerGroup: 1.1, keptShareOfRot: 251 / 449, rulesPerFinding: 106 / 251 };
export const PROJECTION_BASIS = "shares measured on two mid-size open-source TS repositories: judged same 28-34% of pairs, family pairs judged related 44-54%, merged pairs real 29%; 1.1 real pairs per question measured on one repository";
const RULES_PROJECTION_BASIS = "shares measured on one open-source TS repository: 449 rot questions, 251 kept findings, 106 distinct rules; dropped groups whose copies differ today are checked too and are not in these shares";
export const STAGES = ["judge", "merge", "rot", "rules"];

const ofStage = (row, stage) => row.stage === stage || row.stage.startsWith(`${stage}:`);

export function spentByStage(out) {
  const spend = new Spend(join(out, "ai-calls.jsonl"), Infinity);
  return Object.fromEntries(STAGES.map((s) => [s, round(spend.rows.filter((r) => ofStage(r, s)).reduce((a, r) => a + r.cost, 0), 2)]));
}

function rulesEstimate({ state, findings, rotOpen, retries, price }) {
  const exact = !rotOpen && Boolean(state?.groups);
  const settled = rotOpen ? 0 : state?.plan.settled ?? 0;
  const grouping = exact ? 0 : Math.max(0, projectedClusterCalls(findings, PROJECTION.rulesPerFinding) - settled);
  const checks = exact ? state.todo.length : Math.round(findings * PROJECTION.rulesPerFinding);
  const group = price(CLUSTER_STAGE), check = price("rules");
  return {
    calls: grouping + checks, grouping_calls: grouping, check_calls: checks,
    count_basis: exact ? (retries ? RETRY_BASIS : "exact") : `projected: calls that group ${findings} findings${rotOpen ? " (projected)" : ""}, then one call per distinct rule; ${RULES_PROJECTION_BASIS}`,
    ...check, grouping_usd_per_call: group.usd_per_call, grouping_price_basis: group.price_basis,
    usd: round(grouping * group.usd_per_call + checks * check.usd_per_call, 2),
  };
}

const RETRY_BASIS = "exact for the answers so far; items that gave no answer before are asked again and can add calls in later stages";

export function estimate(target, out, mergeGroups, { wanted, rulesModel }) {
  const ctx = { ...target, runs: Object.fromEntries(STAGES.map((s) => [s, "next"])) };
  const spend = new Spend(join(out, "ai-calls.jsonl"), Infinity);
  const price = (stage) => {
    const match = { rules: VERIFY_MATCH, rot: ROT_MATCH }[stage] ?? {};
    const n = spend.answered(stage, match).length;
    return n ? { usd_per_call: round(spend.typical(stage, 0, match), 4), price_basis: `average of ${n} answered calls so far` } : { usd_per_call: USD_PER_CALL[stage], price_basis: PRICE_BASIS[stage] };
  };
  const wants = (s) => wanted.includes(s);
  const js = judgeState(ctx, out);
  const judgeDone = !wants("judge") || js.open.length === 0;
  const familyPairs = readJson(join(out, "families", "families.json")).pairs.filter((r) => !ctx.isTest(splitLoc(r.a)[0]) && !ctx.isTest(splitLoc(r.b)[0])).length;
  const all = { judge: { calls: js.todo.length, count_basis: "exact", ...price("judge") } };

  let retries = wants("judge") && js.todo.length > 0;
  let mergePairs, sameCount, mergeDone = !wants("merge");
  if (judgeDone) {
    const ms = mergeState(ctx, out, mergeGroups);
    mergePairs = ms.items.length;
    if (ms.open.length === 0) mergeDone = true;
    if (wants("merge") && ms.todo.length) retries = true;
    all.merge = { calls: ms.todo.length, count_basis: "exact pairs (one agent call per pair, a second when the first change fails the type check)", ...price("merge") };
    sameCount = js.items.filter((x) => js.verdictOf(x)?.verdict === "same").length;
  } else {
    sameCount = Math.round(js.items.length * PROJECTION.sameShare);
    mergePairs = Math.round((mergeGroups.includes("related") ? familyPairs * PROJECTION.relatedFamilyShare : 0) + (mergeGroups.includes("same") ? sameCount : 0));
    all.merge = { calls: mergePairs, count_basis: `projected pairs; ${PROJECTION_BASIS}`, ...price("merge") };
  }
  let findings, rotOpen, state = null;
  if (judgeDone && mergeDone) {
    const rot = rotState(ctx, out, mergeGroups);
    all.rot = { calls: rot.todo.length, count_basis: retries ? RETRY_BASIS : "exact", ...price("rot") };
    findings = rulesFindings(rot).length + (wants("rot") ? Math.round(rot.todo.length * PROJECTION.keptShareOfRot) : 0);
    rotOpen = wants("rot") && rot.open.length > 0;
    if (wants("rot") && rot.todo.length) retries = true;
    state = rulesState(ctx, out, mergeGroups, rulesModel);
  } else {
    const merges = wants("merge"), sameMerged = merges && mergeGroups.includes("same");
    const groups = Math.round(((sameMerged ? 0 : sameCount) + (merges ? mergePairs * PROJECTION.realShareOfMerged : 0)) / PROJECTION.pairsPerGroup);
    all.rot = {
      calls: groups,
      count_basis: `projected groups: pairs judged same${sameMerged ? " that the merge confirms" : " (they go to rot without a merge)"}${merges ? " plus pairs the merge confirms" : ""}, joined where places overlap; ${PROJECTION_BASIS}`,
      ...price("rot"),
    };
    findings = Math.round(groups * PROJECTION.keptShareOfRot);
    rotOpen = wants("rot") && groups > 0;
  }
  all.rules = rulesEstimate({ state, findings, rotOpen, retries, price });
  for (const s of STAGES) all[s].usd ??= round(all[s].calls * all[s].usd_per_call, 2);
  const stages = Object.fromEntries(STAGES.filter(wants).map((s) => [s, all[s]]));
  return { stages, total_usd: round(Object.values(stages).reduce((a, s) => a + s.usd, 0), 2), spent_usd: spentByStage(out) };
}
