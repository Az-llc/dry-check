import { createHash } from "node:crypto";
import { join } from "node:path";
import { askAll, attemptCounts, enterStage, MAX_ATTEMPTS, recordStage, neverGaveUp } from "./ask.mjs";
import { claudeArgs, writeAgentSettings } from "./claude.mjs";
import { appendJsonl, lastJsonWhere, placeReader, readJsonl, splitLines, splitLoc, writeJson } from "./io.mjs";
import { judgeState } from "./judge.mjs";
import { mergeState } from "./merge.mjs";
import { withWorkDir } from "./workspace.mjs";

const ROT_TIMEOUT_MS = 10 * 60 * 1000;
const ROT_CALL_MAX_USD = 0.5;
export const MAX_PLACES_SHOWN = 12;
export const MAX_LINES_PER_PLACE = 150;
const TEST_FIXTURE = "test-fixture";
export const DROP_REASONS = ["external-spec", "tiny-helper", TEST_FIXTURE, "not-duplicate"];
export const RISKS = ["high", "medium", "low"];

export function realPairs(ctx, out, mergeGroups) {
  const js = judgeState(ctx, out);
  const pairs = [];
  const ms = mergeState(ctx, out, mergeGroups);
  const tried = new Set(ms.items.filter((x) => ms.rowOf(x)).map((x) => x.key));
  for (const x of js.items) {
    const v = js.verdictOf(x);
    if (v?.verdict === "same" && !tried.has(x.key)) pairs.push({ a: x.a, b: x.b, evidence: "judge", note: v.what ?? "" });
  }
  for (const x of ms.items) {
    const r = ms.rowOf(x);
    if (r?.real) pairs.push({ a: x.a, b: x.b, evidence: "merge", note: [r.answer?.shared, r.answer?.why].filter(Boolean).join(": "), patch: r.patch });
  }
  return pairs;
}

const overlap = (p, q) => p[0] === q[0] && p[1] <= q[2] && q[1] <= p[2];

export function groupsOf(pairs) {
  const places = [], idx = new Map();
  for (const r of pairs) for (const s of [r.a, r.b]) if (!idx.has(s)) { idx.set(s, places.length); places.push(splitLoc(s)); }
  const parent = places.map((_, i) => i);
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (const r of pairs) parent[find(idx.get(r.a))] = find(idx.get(r.b));
  for (let i = 0; i < places.length; i++) for (let j = i + 1; j < places.length; j++) if (overlap(places[i], places[j])) parent[find(i)] = find(j);
  const groups = new Map();
  for (const r of pairs) {
    const g = find(idx.get(r.a));
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(r);
  }
  return [...groups.values()];
}

const span = (p) => p[2] - p[1] + 1;
const samePlace = (p, q) => overlap(p, q) && (Math.min(p[2], q[2]) - Math.max(p[1], q[1]) + 1) * 2 >= Math.max(p[2], q[2]) - Math.min(p[1], q[1]) + 1;

export function rotUnits(pairs) {
  return groupsOf(pairs).flatMap((g) => {
    if (new Set(g.flatMap((r) => [r.a, r.b])).size <= MAX_PLACES_SHOWN) return [{ shown: g, pairs: g.length }];
    const units = [];
    const sized = g.map((r) => ({ r, a: splitLoc(r.a), b: splitLoc(r.b) }));
    sized.sort((x, y) => (y.r.evidence === "merge") - (x.r.evidence === "merge") || span(y.a) + span(y.b) - span(x.a) - span(x.b));
    for (const x of sized) {
      const u = units.find((v) => (samePlace(x.a, v.a) && samePlace(x.b, v.b)) || (samePlace(x.a, v.b) && samePlace(x.b, v.a)));
      if (u) u.pairs++;
      else units.push({ a: x.a, b: x.b, shown: [x.r], pairs: 1 });
    }
    return units.map(({ shown, pairs: n }) => ({ shown, pairs: n }));
  });
}

export const fenceFor = (text, shortest = 3) => "`".repeat(Math.max(shortest, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));

export function rotGroups(ctx, out, mergeGroups) {
  const read = placeReader(ctx.root);
  return rotUnits(realPairs(ctx, out, mergeGroups)).map(({ shown: pairs, pairs: count }) => {
    const places = [...new Set(pairs.flatMap((r) => [r.a, r.b]))].sort();
    const texts = places.map(read);
    const id = createHash("sha1").update(places.map((p, i) => `${p}\0${texts[i]}`).join("\n")).digest("hex").slice(0, 16);
    const evidence = pairs.some((r) => r.evidence === "merge") ? "merge" : "judge";
    const notes = [...new Set(pairs.map((r) => r.note).filter(Boolean))].slice(0, 8);
    return { id, places, texts, pairs: count, evidence, notes, patches: pairs.map((r) => r.patch).filter(Boolean) };
  });
}

export function showPlaces(places, texts) {
  return places.map((p, i) => {
    const body = splitLines(texts[i]);
    const text = body.length > MAX_LINES_PER_PLACE ? `${body.slice(0, MAX_LINES_PER_PLACE).join("\n")}\n(... ${body.length - MAX_LINES_PER_PLACE} more lines)` : texts[i];
    const fence = fenceFor(text);
    return `### P${i + 1} ${p}\n${fence}\n${text}\n${fence}`;
  }).join("\n\n");
}

export function rotPrompt(g) {
  return `The places below are in one repository. An earlier step found that they repeat the same logic, constant, wording or type. Decide whether this repetition can rot: changing one place without the others would leave a bug or a half-done fix.

Keep the group (keep true) only when both hold:
- the places encode the same rule, calculation, decision, constant or user-facing wording, so a future change to it must reach every place;
- a change that reaches only some places would leave the program wrong or inconsistent (a bug, a mismatch between screens or code paths, a fix applied in one path only).

Drop the group (keep false) when any of these holds, and name the first that applies in "drop_reason":
- "external-spec": the shared value or behaviour is fixed by an external specification, protocol, file format or third-party API, so it is not expected to change;
- "tiny-helper": the shared part is a generic helper of a few lines with no rule of this program in it;
- "test-fixture": the places are tests, test fixtures or sample data;
- "not-duplicate": the places do not hold the same rule, or share only language idiom.

Whatever you decide, also say in "differs_today" whether the places already differ today in a way a user of the program could see and that does not look intended (for example a fix, a check or a wording that only one of them has). If they do, name the exact difference in "differs".

risk: "high" when a one-sided change gives wrong results, lost or corrupted data, or a security gap; "medium" when it gives a visible inconsistency (wording, behaviour that differs between paths); "low" when the inconsistency stays internal.

The places may hold more than one repeated rule; judge the one that would do the most harm, and list in "must_change" only the places that hold it. Base every statement on the code shown here; do not assume comments, callers or documents that are not shown.

Places (line numbers are those of the files as they are now):
${showPlaces(g.places, g.texts)}
${g.notes.length ? `\nNotes from the earlier step on what they share:\n${g.notes.map((n) => `- ${n}`).join("\n")}\n` : ""}
End your reply with one JSON line and nothing after it:
{"keep": true|false, "drop_reason": "<one of the four, or empty when kept>", "rule": "<what the places share, at most 20 words>", "reason": "<why this repetition is or is not a hazard, at most 25 words>", "breaks": "<what goes wrong if only one place changes, at most 30 words; empty when dropped>", "risk": "high|medium|low", "must_change": ["P1", "P2"], "differs_today": true|false, "differs": "<the difference users can see today, at most 40 words>"}`;
}

const ROT_SHAPE = "keep-and-differs-today";
export const ROT_MATCH = { shape: ROT_SHAPE };

export function differenceToday(x) {
  const text = typeof x.differs === "string" ? x.differs.trim() : "";
  const today = typeof x.differs_today === "boolean" ? x.differs_today : Boolean(text);
  return today ? text || "a difference the model did not describe" : "";
}

export const goesToRules = (r) => Boolean(r) && (r.keep || (Boolean(r.differs) && r.drop_reason !== TEST_FIXTURE));

export const parseRot = (text) => lastJsonWhere(text, (x) => typeof x?.keep === "boolean");

export function rotState(ctx, out, mergeGroups) {
  const d = join(out, "rot");
  const groups = rotGroups(ctx, out, mergeGroups);
  const results = new Map(readJsonl(join(d, "results.jsonl")).filter((r) => r.shape === ROT_SHAPE).map((r) => [r.id, { ...r, must_change: [...new Set(r.must_change)] }]));
  const failures = readJsonl(join(d, "failures.jsonl")).filter((f) => f.shape === ROT_SHAPE);
  const fails = attemptCounts(ctx, "rot", failures, (f) => f.id);
  const todo = groups.filter((g) => !results.has(g.id) && (fails.get(g.id) ?? 0) < MAX_ATTEMPTS);
  return { d, groups, results, todo, open: neverGaveUp(todo, failures, (g) => g.id, (f) => f.id) };
}

export async function runRot({ ctx, out, spend, mergeGroups, model, effort, workers, estimate }) {
  enterStage(ctx, "rot");
  const { d } = rotState(ctx, out, mergeGroups);
  const aborted = await withWorkDir(ctx.root, "rot-", async (cwd) => {
    recordStage(out, "rot");
    const settings = writeAgentSettings(cwd);
    return askAll({
      spend, label: "rot", todoOf: () => rotState(ctx, out, mergeGroups).todo, workers, failuresPath: join(d, "failures.jsonl"), failureId: (g) => ({ id: g.id, ...ROT_MATCH }),
      callOf: (g) => ({
        stage: "rot", maxUsd: ROT_CALL_MAX_USD, typical: estimate, match: ROT_MATCH, item: g.id, model, effort, cwd, timeoutMs: ROT_TIMEOUT_MS,
        args: claudeArgs(model, effort, settings, ["--tools", ""]), prompt: rotPrompt(g),
      }),
      accept: (g, reply) => {
        const x = parseRot(reply);
        if (!x) return false;
        const must = (Array.isArray(x.must_change) ? x.must_change : []).map((p) => g.places[Number(String(p).replace(/^P/i, "")) - 1]).filter(Boolean);
        appendJsonl(join(d, "results.jsonl"), {
          id: g.id, keep: x.keep, drop_reason: x.keep ? "" : DROP_REASONS.includes(x.drop_reason) ? x.drop_reason : "other",
          rule: String(x.rule ?? ""), reason: String(x.reason ?? ""), breaks: String(x.breaks ?? ""), risk: RISKS.includes(x.risk) ? x.risk : "low", must_change: must, differs: differenceToday(x), model, effort, ...ROT_MATCH,
        });
        return true;
      },
    });
  });
  const after = rotState(ctx, out, mergeGroups);
  const open = new Set(after.todo.map((g) => g.id));
  const failed = after.groups.filter((g) => !after.results.has(g.id) && !open.has(g.id));
  const status = {
    groups: after.groups.length, answered: after.groups.filter((g) => after.results.has(g.id)).length, unsettled: after.todo.length,
    gave_up: failed.length, gave_up_items: failed.slice(0, 20).map((g) => g.places.join(" ")), complete: after.todo.length === 0, aborted,
  };
  writeJson(join(d, "status.json"), status, 1);
  return status;
}

export const riskOrder = (r) => { const i = RISKS.indexOf(r); return i < 0 ? RISKS.length : i; };
