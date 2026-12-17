import { createHash } from "node:crypto";
import { join } from "node:path";
import { callFailed, claudeArgs, failureText, inRounds, paidCall, pool, writeAgentSettings } from "./claude.mjs";
import { appendJsonl, pairKey, placeReader, readJson, readJsonl, RUN_ID, splitLoc, writeJson } from "./io.mjs";
import { withWorkDir } from "./workspace.mjs";

export const JUDGE_SYSTEM = "You compare pieces of source code. You output only JSON lines and nothing else.";
export const JUDGE_INSTRUCTION = `Each item below shows two pieces of code, A and B, from two different places of one program. For each item decide whether the two places hold the same rule: at least one decision, calculation, constant or user-facing wording that is the same in both, so that changing it in one place means the other place has to change too for the program to stay consistent.

verdict:
- "same": they hold the same rule in that sense (name it in "what").
- "related": the same topic or data, but no rule that has to change together.
- "unrelated": nothing in common beyond ordinary language constructs.

One piece calling a function defined in the other is not "same" by itself. Trivial shared idioms (null checks, array pushes) do not count.

Output exactly one JSON line per item, in the order given, and nothing else:
{"id":3,"verdict":"same","what":"maximum number of rows per role is 12"}

`;
export const VERDICTS = ["same", "related", "unrelated"];
export const MAX_ATTEMPTS = 3;
export const STOP_AFTER_FAILED_IN_A_ROW = 20;
const JUDGE_TIMEOUT_MS = 5 * 60 * 1000;
const JUDGE_CALL_MAX_USD = 0.05;

export function placeTexts(root, out) {
  const units = new Map(readJson(join(out, "scripts", "units.json")).map((u) => [`${u.file}:${u.start}-${u.end}`, u.text]));
  const read = placeReader(root);
  return (u) => (units.has(u) ? units.get(u) : read(u));
}

export const textHash = (...texts) => createHash("sha1").update(texts.join("\0")).digest("hex").slice(0, 16);

export function judgeItems(ctx, out) {
  const top = readJson(join(out, "scripts", "top.json"));
  const fam = readJson(join(out, "families", "families.json")).pairs;
  const testSide = (r) => ctx.isTest(splitLoc(r.a)[0]) || ctx.isTest(splitLoc(r.b)[0]);
  const seen = new Set();
  const items = [];
  for (const r of [...top, ...fam]) {
    const key = pairKey(r.a, r.b);
    if (seen.has(key) || testSide(r)) continue;
    seen.add(key);
    const [a, b] = key.split("|");
    items.push({ key, a, b });
  }
  return items;
}

export function attemptCounts(rows, idOf, run = RUN_ID) {
  const n = new Map();
  for (const f of rows) {
    if (f.final) n.set(idOf(f), Infinity);
    else if (f.run === run && !f.clamped) n.set(idOf(f), (n.get(idOf(f)) ?? 0) + 1);
  }
  return n;
}

export const judgePrompt = (a, b, text) => `${JUDGE_INSTRUCTION}##### item 1\n--- A (${a})\n${text(a)}\n--- B (${b})\n${text(b)}`;

export function parseVerdicts(result) {
  const got = new Map();
  for (const raw of (result || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    try {
      const x = JSON.parse(line);
      if (VERDICTS.includes(x.verdict)) got.set(Number.parseInt(x.id, 10), x);
    } catch {
      continue;
    }
  }
  return got;
}

export function judgeState(ctx, out) {
  const d = join(out, "judge");
  const text = placeTexts(ctx.root, out);
  const items = judgeItems(ctx, out).map((x) => ({ ...x, hash: textHash(text(x.a), text(x.b)) }));
  const verdicts = new Map();
  for (const v of readJsonl(join(d, "verdicts.jsonl"))) verdicts.set(`${v.key}#${v.hash}`, v);
  const fails = attemptCounts(readJsonl(join(d, "failures.jsonl")), (f) => `${f.key}#${f.hash}`);
  const verdictOf = (x) => verdicts.get(`${x.key}#${x.hash}`);
  const todo = items.filter((x) => !verdictOf(x) && (fails.get(`${x.key}#${x.hash}`) ?? 0) < MAX_ATTEMPTS);
  return { d, text, items, verdictOf, todo };
}

export const callOutcome = (r) => ({ run: RUN_ID, ...(r.budgetHit ? (r.clamped ? { clamped: true } : { final: true }) : {}) });

export async function runJudge({ ctx, out, spend, model, effort, workers, estimate }) {
  const { d, text, items } = judgeState(ctx, out);
  let failedInARow = 0, aborted = null;
  await withWorkDir(ctx.root, "judge-", async (cwd) => {
    const settings = writeAgentSettings(cwd);
    await inRounds(MAX_ATTEMPTS, () => judgeState(ctx, out).todo, (todo) => pool(todo, workers, async (x) => {
      if (aborted) return;
      const r = await paidCall(spend, {
        stage: "judge", maxUsd: JUDGE_CALL_MAX_USD, typical: estimate, item: x.key, model, effort, cwd, timeoutMs: JUDGE_TIMEOUT_MS,
        args: claudeArgs(model, effort, settings, ["--system-prompt", JUDGE_SYSTEM, "--tools", ""]), prompt: judgePrompt(x.a, x.b, text),
      });
      if (!r) return;
      const v = callFailed(r) ? null : parseVerdicts(r.result).get(1);
      if (v) {
        failedInARow = 0;
        appendJsonl(join(d, "verdicts.jsonl"), { key: x.key, hash: x.hash, a: x.a, b: x.b, verdict: v.verdict, what: v.what ?? null, model, effort });
      } else {
        appendJsonl(join(d, "failures.jsonl"), { key: x.key, hash: x.hash, exit: r.code, reply_tail: failureText(r), ...callOutcome(r) });
        if (!r.budgetHit && ++failedInARow >= STOP_AFTER_FAILED_IN_A_ROW) aborted = `${STOP_AFTER_FAILED_IN_A_ROW} judge calls in a row gave no verdict; last reply: ${failureText(r)}`;
      }
    }, spend, () => aborted).then(() => !aborted && !spend.capped && !spend.stopped));
  });
  const after = judgeState(ctx, out);
  const counts = Object.fromEntries(VERDICTS.map((v) => [v, after.items.filter((x) => after.verdictOf(x)?.verdict === v).length]));
  const open = new Set(after.todo);
  const failed = after.items.filter((x) => !after.verdictOf(x) && !open.has(x));
  const status = {
    pairs: items.length, judged: Object.values(counts).reduce((a, b) => a + b, 0), ...counts, unsettled: after.todo.length,
    gave_up: failed.length, gave_up_items: failed.slice(0, 20).map((x) => x.key), complete: after.todo.length === 0, aborted,
  };
  writeJson(join(d, "status.json"), status, 1);
  return status;
}
