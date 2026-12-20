import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { MAX_ATTEMPTS } from "./ask.mjs";
import { comparePaths } from "./files.mjs";
import { countLines, round, splitLoc, writeJson, writeText } from "./io.mjs";
import { judgeState } from "./judge.mjs";
import { mergeState } from "./merge.mjs";
import { riskOrder, rotState } from "./rot.mjs";
import { rulesState } from "./rules.mjs";

const DIVERGED_NOTE = "reported by the model, not reproduced";

const countBy = (keys) => {
  const out = {};
  for (const k of keys) out[k] = (out[k] ?? 0) + 1;
  return out;
};
const listCounts = (o) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(", ");
const placeObject = (p) => { const [file, start, end] = splitLoc(p); return { file, start, end }; };
const placeText = (p) => `\`${p.file}:${p.start}\` (lines ${p.start}-${p.end})`;

const isVisible = (r) => r.diverged.some((d) => d.visible);
const divergenceOrder = (r) => (isVisible(r) ? 0 : r.diverged.length ? 1 : 2);

export function compareRules(x, y) {
  const [p, q] = [x.places[0], y.places[0]];
  return divergenceOrder(x) - divergenceOrder(y) || riskOrder(x.risk) - riskOrder(y.risk) || y.places.length - x.places.length || comparePaths(p.file, q.file) || p.start - q.start;
}

const sourceLines = (ctx) => ctx.sources({ declarations: false, tests: false }).reduce((n, f) => n + countLines(readFileSync(join(ctx.root, f), "utf8")), 0);

function mergeCoverage(ctx, out, mergeGroups) {
  const ms = mergeState(ctx, out, mergeGroups);
  const missing = ms.items.filter((x) => !ms.rowOf(x)).length;
  const open = missing > 0 || judgeState(ctx, out).todo.length > 0;
  return { state: !ms.ran ? "not-run" : open ? "partial" : "complete", pairs: ms.items.length, without_result: missing };
}

function mergeLines(merge, checkLabel) {
  if (merge.state === "not-run") return [`**The merge stage was skipped or has not run**: the ${merge.pairs} pairs it would try have no merge result. No duplicate in this report was merged or type-checked; the evidence is a model's judgment only.`];
  const check = `Check used for merges: ${checkLabel}.`;
  return merge.state === "partial" ? [`**The merge stage has not finished**: ${merge.without_result} of the ${merge.pairs} pairs found so far have no merge result.`, check] : [check];
}

function rulesNotice(s, st) {
  if (s.state === "complete") return null;
  const why = s.state === "not-run" ? "has not run"
    : st.judgeOpen || st.rotOpen ? `has not finished: ${st.judgeOpen} pairs of the judge stage and ${st.rotOpen} groups of the rot stage have no answer yet`
    : s.rules === null ? "has not finished: the findings are not grouped yet"
      : `has not finished: ${s.answered} of ${s.rules} rules are checked`;
  return `**The rules stage ${why}.** The findings below are not grouped: several can describe one rule, so their number is not the number of rules, and some may be names the type checker already protects or the two ends of one thing.`;
}

const hazardHead = (x) => [`## ${x.rank}. ${x.rule || "(no rule named)"}`, ""];
const hazardBody = (x) => [`- Risk: ${x.risk}`, `- What breaks if only one place changes: ${x.breaks}`, `- Reason: ${x.reason}`, `- Evidence: ${x.evidence_text}`];
const hazardEnd = (x) => [...(x.patches.length ? [`- Example merge patch: \`merge/${x.patches[0]}\``] : []), ""];

function ruleLines(r) {
  const diverged = r.diverged.flatMap((d) => [`  - ${d.visible ? "Visible to users" : "Internal"}: ${d.difference}`, `    - When: ${d.scenario}`, `    - At: ${d.places.map(placeText).join(", ")}`]);
  return [
    ...hazardHead(r), ...(diverged.length ? [`- Copies that already differ (${DIVERGED_NOTE}):`, ...diverged] : []), ...hazardBody(r),
    "- Places that must change together:", ...r.places.map((p) => `  - ${placeText(p)}`), ...hazardEnd(r),
  ];
}

const findingLines = (f) => [...hazardHead(f), ...hazardBody(f), "- Places:", ...f.places.map((p) => `  - ${placeText(p)}${p.must_change ? " - must change together" : ""}`), ...hazardEnd(f)];

export function buildReport({ ctx, out, mergeGroups, checkLabel, spentByStage, rulesModel }) {
  const { groups, results, todo } = rotState(ctx, out, mergeGroups);
  const rows = groups.filter((g) => results.has(g.id)).map((g) => ({ g, r: results.get(g.id) }));
  const kept = rows.filter(({ r }) => r.keep).sort((x, y) => riskOrder(x.r.risk) - riskOrder(y.r.risk) || y.g.places.length - x.g.places.length || y.g.pairs - x.g.pairs || (x.g.places[0] < y.g.places[0] ? -1 : 1));
  const evidenceText = (e) => (e === "merge" ? `merged in a copy and passed the check (${checkLabel})` : "judged the same rule by the judge model; not merged or type-checked");
  const findings = kept.map(({ g, r }, i) => ({
    rank: i + 1, rule: r.rule, risk: r.risk, reason: r.reason, breaks: r.breaks, evidence: g.evidence, evidence_text: evidenceText(g.evidence),
    places: g.places.map((p) => ({ ...placeObject(p), must_change: r.must_change.includes(p) })),
    pairs: g.pairs, patches: g.patches, group_id: g.id,
  }));

  const st = rulesState(ctx, out, mergeGroups, rulesModel);
  const answered = (st.groups ?? []).filter((g) => st.results.has(g.key)).map((g) => ({ g, r: st.results.get(g.key) }));
  const rules = answered.filter(({ r }) => r.verdict === "hazard").map(({ g, r }) => {
    const merged = g.findings.filter((f) => f.evidence === "merge").length;
    const evidence = merged ? "merge" : "judge";
    return {
      rule: r.rule, risk: r.risk, reason: r.reason, breaks: r.breaks, diverged: r.diverged.map((d) => ({ ...d, places: d.places.map(placeObject), basis: DIVERGED_NOTE })), evidence,
      evidence_text: merged && merged < g.findings.length ? `${merged} of its ${g.findings.length} findings: ${evidenceText("merge")}; the others: ${evidenceText("judge")}` : evidenceText(evidence),
      places: r.places.map(placeObject), patches: [...new Set(g.findings.flatMap((f) => f.patches))], finding_ids: g.findings.map((f) => f.id),
    };
  }).sort(compareRules).map((r, i) => ({ rank: i + 1, ...r }));
  const lines = sourceLines(ctx);
  const rulesRan = existsSync(join(st.d, "status.json"));
  const ruleSummary = {
    state: !rulesRan ? "not-run" : st.complete ? "complete" : "partial",
    findings: st.findings.length, rules: st.groups?.length ?? null, answered: answered.length, hazards: rules.length,
    diverged: rules.filter((r) => r.diverged.length).length, diverged_visible: rules.filter(isVisible).length,
    dropped: countBy(answered.map(({ r }) => r.verdict).filter((v) => v !== "hazard")), diverged_rejected: answered.reduce((n, { r }) => n + r.diverged_rejected, 0),
    unsettled: st.groups ? st.todo.length : null, gave_up: st.groups ? st.groups.length - answered.length - st.todo.length : 0, findings_not_grouped: st.plan.gaveUp.reduce((n, q) => n + q.items.length, 0),
    source_lines: lines, hazards_per_10k_lines: rulesRan && st.complete && lines ? round((rules.length * 10000) / lines, 1) : null,
  };
  const merge = mergeCoverage(ctx, out, mergeGroups);
  const dropped = countBy(rows.filter(({ r }) => !r.keep).map(({ r }) => r.drop_reason));
  const summary = {
    repository: basename(ctx.root), groups: groups.length, judged: rows.length, kept: kept.length, dropped, unsettled: todo.length, gave_up: groups.length - rows.length - todo.length,
    merge, merge_check: merge.state === "not-run" ? null : checkLabel, rules: ruleSummary, ai_cost_usd: spentByStage,
  };
  writeJson(join(out, "report.json"), { summary, rules, findings }, 1);

  const s = ruleSummary, notice = rulesNotice(s, st);
  const md = [`# Duplicated logic that can rot: ${summary.repository}`, ""];
  if (notice) md.push(notice, "");
  else {
    md.push(
      `Of ${s.rules} distinct rules, ${s.hazards} are hazards. Copies of ${s.diverged} hazards already differ, ${s.diverged_visible} of them in a way users can see (${DIVERGED_NOTE}).`,
      `Dropped rules: ${listCounts(s.dropped) || "none"}.${s.gave_up ? ` No answer after ${MAX_ATTEMPTS} tries: ${s.gave_up}.` : ""}`,
      `Findings before grouping: ${s.findings}.${s.findings_not_grouped ? ` The call that groups them gave no answer for ${s.findings_not_grouped}, so one rule can appear more than once.` : ""}`,
      `Hazards per 10,000 lines of scanned source: ${s.hazards_per_10k_lines ?? "not available"} (${lines} lines, without tests and declaration files).`,
    );
  }
  md.push(
    `${notice ? "Kept" : "Rot stage: kept"} ${kept.length} of ${rows.length} judged groups of real duplicates${todo.length ? ` (${todo.length} groups not judged yet)` : ""}${summary.gave_up ? ` (${summary.gave_up} groups gave no answer after ${MAX_ATTEMPTS} tries)` : ""}; dropped: ${listCounts(dropped) || "none"}.`,
    ...mergeLines(merge, checkLabel),
    `AI cost so far (USD): ${listCounts(spentByStage)}.`, "",
  );
  const partial = notice && rules.length;
  if (partial) md.push("# Rules checked so far", "");
  md.push(...rules.flatMap(ruleLines));
  if (partial) md.push("# Findings before grouping", "");
  if (notice) md.push(...findings.flatMap(findingLines));
  writeText(join(out, "report.md"), md.join("\n"));
  return { summary, report_md: join(out, "report.md"), report_json: join(out, "report.json") };
}
