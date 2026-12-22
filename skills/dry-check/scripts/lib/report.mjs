import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { MAX_ATTEMPTS } from "./ask.mjs";
import { comparePaths } from "./files.mjs";
import { countLines, round, splitLoc, writeJson, writeText } from "./io.mjs";
import { judgeState } from "./judge.mjs";
import { mergeState } from "./merge.mjs";
import { CAUGHT_BY_RUNNING, finalVerdict, proofCounts, proofState } from "./proof.mjs";
import { fenceFor, goesToRules, riskOrder, rotState } from "./rot.mjs";
import { rulePlaces, rulesState } from "./rules.mjs";

const DIVERGED_NOTE = "reported by the model, not reproduced";

const countBy = (keys) => {
  const out = {};
  for (const k of keys) out[k] = (out[k] ?? 0) + 1;
  return out;
};
const listCounts = (o) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(", ");
const placeObject = (p) => { const [file, start, end] = splitLoc(p); return { file, start, end }; };
const placeText = (p) => `\`${p.file}:${p.start}\` (lines ${p.start}-${p.end})`;

const divergenceOrder = (r) => (r.diverged.length ? 0 : 1);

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
  return `**The rules stage ${why}.** The findings below are not grouped: several can describe one rule, so their number is not the number of rules, and some may be caught by the tests or the type checker, cause no harm users can see, differ on purpose, or be the two ends of one thing.`;
}

const checksRun = (run) => [run.type_check && "the type check", run.stable_tests === null ? "the exit code of the test command, which cannot show that an edit slips through" : `the tests that pass on unchanged code (${run.stable_tests} names; ${run.unstable_tests} others failed, were skipped or changed between two runs and are ignored)`].filter(Boolean).join(" and ");

const failingLines = (run) => {
  const n = run?.failing_on_unchanged_count;
  return n ? [`Failing on the unchanged copy already, so not used as a check: ${run.failing_on_unchanged.join("; ")}${n > run.failing_on_unchanged.length ? ` (+${n - run.failing_on_unchanged.length} more)` : ""}. A test file that does not load can show up here as one name.`] : [];
};

function proveLines(p) {
  if (p.state === "not-run") return ["The verdicts come from reading the tests, not from running them, and such a reading can be wrong in both directions. The `prove` command tries the edits for real."];
  const { rules: n, edits: e, run } = p;
  return [
    `Tried by running, on a copy: at least one edit for ${n.tried} of the ${n.total} rules judged a hazard or caught by the tests. ${n.slips_through} slip through, ${n.caught} are caught, ${n.unproven} stay unproven, ${n.no_usable_edit} have no edit that could be applied.${p.state === "partial" ? ` **prove has not finished**${p.aborted ? `: ${p.aborted}` : ""}.` : ""}`,
    `Edits tried: ${listCounts({ caught: e.caught, slipped: e.slipped, inconclusive: e.inconclusive })}. Not tried: ${e.not_applicable} not applicable, ${e.rejected} unreadable.${run ? ` Checks: ${checksRun(run)}; test command: ${codeText(p.test_command)}.` : ""}`,
    ...failingLines(run),
    "Running proves only that a change slips past these checks. That users would be harmed by it is still the model's judgment.",
  ];
}

const codeText = (text) => {
  const fence = fenceFor(text, 1);
  return fence.length > 1 ? `${fence} ${text} ${fence}` : `\`${text}\``;
};
const codeBlock = (text, indent) => {
  const fence = fenceFor(text);
  return [fence, ...text.split("\n"), fence].map((l) => `${indent}${l}`);
};

const catcher = (x) => (x.by === "tests" ? `tests: ${x.tests.join("; ")}${x.tests_count > x.tests.length ? ` (+${x.tests_count - x.tests.length} more)` : ""}` : x.by === "types" ? `type check: ${x.errors.split("\n")[0]}` : x.by);
const catchersOf = (tried) => [...new Set(tried.filter((x) => x.outcome === "caught").map(catcher))];

function proofLines({ proof: p, read_verdict: read }) {
  if (p.state === "slips-through") {
    const x = p.tried.at(-1);
    return [`- Slips past the checks when tried: this edit of \`${x.file}\` passed all of them${x.why ? ` (${x.why})` : ""}${read === "hazard" ? "" : `, although the verdict from reading the tests was ${read}`}:`, ...codeBlock(x.old, "  "), "  becomes", ...codeBlock(x.new, "  ")];
  }
  if (p.state === "not-run") return [];
  const why = p.tried.map((x) => (x.outcome === "caught" ? `caught by ${catcher(x)}` : x.reason)).concat(p.rejected.map((x) => x.reason));
  return [`- Not proven by running, only read: ${p.state === "not-tried" ? "not tried yet" : [...new Set(why)].join("; ") || "the model proposed no edit"}`];
}

const hazardHead = (x) => [`## ${x.rank}. ${x.rule || "(no rule named)"}`, ""];
const hazardBody = (x) => [`- Risk: ${x.risk}`, `- What breaks if only one place changes: ${x.breaks}`, `- Reason: ${x.reason}`, `- Evidence: ${x.evidence_text}`];
const hazardEnd = (x) => [...(x.patches.length ? [`- Example merge patch: \`merge/${x.patches[0]}\``] : []), ""];

const divergedLines = (r) => (r.diverged.length ? ["- Differences today:", ...r.diverged.flatMap((d) => [`  - ${d.difference}`, `    - When: ${d.scenario}`, `    - At: ${d.places.map(placeText).join(", ")}`])] : []);

const ruleLines = (r) => [
  ...hazardHead(r), ...(r.diverged.length ? ["- Verdict: hazard"] : []), ...divergedLines(r), ...hazardBody(r), ...proofLines(r),
  "- Places that must change together:", ...r.places.map((p) => `  - ${placeText(p)}`), ...hazardEnd(r),
];

const differingLines = (r) => [
  `## ${r.rule || "(no rule named)"}`, "", `- Verdict: ${r.verdict}, not a hazard${r.caught_by.length ? ` (caught by ${r.caught_by.join("; ")})` : ""}`, ...divergedLines(r), `- Reason for the verdict: ${r.reason}`,
  "- Places:", ...r.places.map((p) => `  - ${placeText(p)}`), "",
];

const findingLines = (f) => [
  ...hazardHead(f), ...(f.differs ? [`- Difference today (${DIVERGED_NOTE}): ${f.differs}`] : []), ...(f.kept ? hazardBody(f) : [`- Dropped as a hazard (${f.drop_reason}): ${f.reason}`]),
  "- Places:", ...f.places.map((p) => `  - ${placeText(p)}${p.must_change ? " - must change together" : ""}`), ...hazardEnd(f),
];

export function buildReport({ ctx, out, mergeGroups, checkLabel, spentByStage, rulesModel }) {
  const { groups, results, todo } = rotState(ctx, out, mergeGroups);
  const rows = groups.filter((g) => results.has(g.id)).map((g) => ({ g, r: results.get(g.id) }));
  const kept = rows.filter(({ r }) => r.keep).sort((x, y) => riskOrder(x.r.risk) - riskOrder(y.r.risk) || y.g.places.length - x.g.places.length || y.g.pairs - x.g.pairs || (x.g.places[0] < y.g.places[0] ? -1 : 1));
  const evidenceText = (e) => (e === "merge" ? `merged in a copy and passed the check (${checkLabel})` : "judged the same rule by the judge model; not merged or type-checked");
  const differingDropped = rows.filter(({ r }) => !r.keep && goesToRules(r));
  const findings = [...kept, ...differingDropped].map(({ g, r }, i) => ({
    rank: i + 1, kept: r.keep, drop_reason: r.drop_reason, differs: r.differs, rule: r.rule, risk: r.risk, reason: r.reason, breaks: r.breaks, evidence: g.evidence, evidence_text: evidenceText(g.evidence),
    places: g.places.map((p) => ({ ...placeObject(p), must_change: r.must_change.includes(p) })),
    pairs: g.pairs, patches: g.patches, group_id: g.id,
  }));

  const st = rulesState(ctx, out, mergeGroups, rulesModel);
  const proofs = proofState(ctx, out, st);
  const answered = (st.groups ?? []).filter((g) => st.results.has(g.key)).map((g) => {
    const r = st.results.get(g.key);
    const p = proofs.ran ? proofs.proofs.get(g.key) : null;
    const proof = { state: p?.state ?? "not-run", tried: p?.tried ?? [], rejected: r.edits_rejected };
    return { g, r, proof, verdict: finalVerdict(r.verdict, proof.state) };
  });
  const divergedOf = (r) => r.diverged.map((d) => ({ ...d, places: d.places.map(placeObject), basis: DIVERGED_NOTE }));
  const placesOf = (g, r) => rulePlaces(g, r).map(placeObject);
  const rules = answered.filter((x) => x.verdict === "hazard").map(({ g, r, proof }) => {
    const merged = g.findings.filter((f) => f.evidence === "merge").length;
    const evidence = merged ? "merge" : "judge";
    return {
      rule: r.rule, risk: r.risk, reason: r.reason, breaks: r.breaks, read_verdict: r.verdict, proof, diverged: divergedOf(r), evidence,
      evidence_text: merged && merged < g.findings.length ? `${merged} of its ${g.findings.length} findings: ${evidenceText("merge")}; the others: ${evidenceText("judge")}` : evidenceText(evidence),
      places: placesOf(g, r), patches: [...new Set(g.findings.flatMap((f) => f.patches))], finding_ids: g.findings.map((f) => f.id),
    };
  }).sort(compareRules).map((r, i) => ({ rank: i + 1, ...r }));
  const others = ({ g, r, proof, verdict }) => ({ rule: r.rule, verdict, read_verdict: r.verdict, reason: r.reason, places: placesOf(g, r), caught_by: catchersOf(proof.tried), finding_ids: g.findings.map((f) => f.id) });
  const differing = answered.filter((x) => x.verdict !== "hazard" && x.r.diverged.length).map((x) => ({ ...others(x), diverged: divergedOf(x.r) }));
  const caught = answered.filter((x) => x.verdict === CAUGHT_BY_RUNNING);
  const differingHazards = rules.filter((r) => r.diverged.length);
  const lines = sourceLines(ctx);
  const rulesRan = existsSync(join(st.d, "status.json"));
  const ruleSummary = {
    state: !rulesRan ? "not-run" : st.complete ? "complete" : "partial",
    findings: st.findings.length, rules: st.groups?.length ?? null, answered: answered.length, hazards: rules.length,
    diverged: differingHazards.length + differing.length, diverged_hazards: differingHazards.length,
    dropped: countBy(answered.map((x) => x.verdict).filter((v) => v !== "hazard")), diverged_rejected: answered.reduce((n, { r }) => n + r.diverged_rejected, 0),
    unsettled: st.groups ? st.todo.length : null, gave_up: st.groups ? st.groups.length - answered.length - st.todo.length : 0, findings_not_grouped: st.plan.gaveUp.reduce((n, q) => n + q.items.length, 0),
    source_lines: lines, hazards_per_10k_lines: rulesRan && st.complete && lines ? round((rules.length * 10000) / lines, 1) : null,
  };
  const tried = proofCounts(proofs);
  const prove = proofs.ran ? { state: proofs.status.complete && !tried.rules.not_tried ? "complete" : "partial", aborted: proofs.status.aborted, test_command: proofs.status.test_command, run: proofs.status.run, ...tried } : { state: "not-run" };
  const merge = mergeCoverage(ctx, out, mergeGroups);
  const dropped = countBy(rows.filter(({ r }) => !r.keep).map(({ r }) => r.drop_reason));
  const summary = {
    repository: basename(ctx.root), groups: groups.length, judged: rows.length, kept: kept.length, dropped, unsettled: todo.length, gave_up: groups.length - rows.length - todo.length,
    merge, merge_check: merge.state === "not-run" ? null : checkLabel, rules: ruleSummary, prove, ai_cost_usd: spentByStage,
  };
  writeJson(join(out, "report.json"), { summary, differing: [...differingHazards.map((r) => ({ rule: r.rule, verdict: "hazard", rank: r.rank })), ...differing], rules, caught_by_running: caught.map(others), findings }, 1);

  const s = ruleSummary, notice = rulesNotice(s, st);
  const md = [`# Duplicated logic that can rot: ${summary.repository}`, ""];
  if (notice) md.push(notice, "");
  else {
    md.push(
      `Of ${s.rules} distinct rules, ${s.hazards} are hazards. Copies of ${s.diverged} rules, ${s.diverged_hazards} of them hazards, already differ in a way users can see (${DIVERGED_NOTE}).`,
      `Dropped rules: ${listCounts(s.dropped) || "none"}.${s.gave_up ? ` No answer after ${MAX_ATTEMPTS} tries: ${s.gave_up}.` : ""}`,
      `Findings before grouping: ${s.findings}.${s.findings_not_grouped ? ` The call that groups them gave no answer for ${s.findings_not_grouped}, so one rule can appear more than once.` : ""}`,
      `Hazards per 10,000 lines of scanned source: ${s.hazards_per_10k_lines ?? "not available"} (${lines} lines, without tests and declaration files).`,
    );
  }
  md.push(
    `${notice ? "Kept" : "Rot stage: kept"} ${kept.length} of ${rows.length} judged groups of real duplicates${todo.length ? ` (${todo.length} groups not judged yet)` : ""}${summary.gave_up ? ` (${summary.gave_up} groups gave no answer after ${MAX_ATTEMPTS} tries)` : ""}; dropped: ${listCounts(dropped) || "none"}.`,
    ...(answered.length ? proveLines(prove) : []), ...mergeLines(merge, checkLabel),
    `AI cost so far (USD): ${listCounts(spentByStage)}.`, "",
  );
  const soFar = notice ? " (rules checked so far)" : "";
  if (s.diverged) {
    md.push(`# Copies that already differ${soFar}`, "", `Rules of any verdict whose copies differ today in a way users can see: possible bugs, ${DIVERGED_NOTE}.`, "");
    md.push(...differingHazards.flatMap(ruleLines), ...differing.flatMap(differingLines));
  }
  const agreeing = rules.filter((r) => !r.diverged.length);
  if (agreeing.length) {
    md.push(`# ${differingHazards.length ? "Other hazards" : "Hazards"}${soFar}`, "", ...agreeing.flatMap(ruleLines));
  }
  const caughtOnly = caught.filter((x) => !x.r.diverged.length).map(others);
  if (caughtOnly.length) md.push(`# Read as hazards, but caught when tried${soFar}`, "", ...caughtOnly.map((r) => `- ${r.rule || "(no rule named)"} (${r.places.map((p) => `\`${p.file}:${p.start}\``).join(", ")}): ${r.caught_by.join("; ")}`), "");
  if (notice && findings.length) md.push("# Findings before grouping", "", ...findings.flatMap(findingLines));
  writeText(join(out, "report.md"), md.join("\n"));
  return { summary, report_md: join(out, "report.md"), report_json: join(out, "report.json") };
}
