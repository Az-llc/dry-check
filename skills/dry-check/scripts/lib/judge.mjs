import { createHash } from "node:crypto";
import { join } from "node:path";
import { askAll, attemptCounts, enterStage, MAX_ATTEMPTS, recordStage, neverGaveUp } from "./ask.mjs";
import { claudeArgs, writeAgentSettings } from "./claude.mjs";
import { appendJsonl, pairKey, placeReader, readJson, readJsonl, splitLoc, writeJson } from "./io.mjs";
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
  const idOf = (x) => `${x.key}#${x.hash}`;
  const failures = readJsonl(join(d, "failures.jsonl"));
  const fails = attemptCounts(ctx, "judge", failures, idOf);
  const verdictOf = (x) => verdicts.get(idOf(x));
  const todo = items.filter((x) => !verdictOf(x) && (fails.get(idOf(x)) ?? 0) < MAX_ATTEMPTS);
  return { d, text, items, verdictOf, todo, open: neverGaveUp(todo, failures, idOf, idOf) };
}

export async function runJudge({ ctx, out, spend, model, effort, workers, estimate }) {
  enterStage(ctx, "judge");
  const { d, text, items } = judgeState(ctx, out);
  const aborted = await withWorkDir(ctx.root, "judge-", async (cwd) => {
    recordStage(out, "judge");
    const settings = writeAgentSettings(cwd);
    return askAll({
      spend, label: "judge", todoOf: () => judgeState(ctx, out).todo, workers, failuresPath: join(d, "failures.jsonl"), failureId: (x) => ({ key: x.key, hash: x.hash }),
      callOf: (x) => ({
        stage: "judge", maxUsd: JUDGE_CALL_MAX_USD, typical: estimate, item: x.key, model, effort, cwd, timeoutMs: JUDGE_TIMEOUT_MS,
        args: claudeArgs(model, effort, settings, ["--system-prompt", JUDGE_SYSTEM, "--tools", ""]), prompt: judgePrompt(x.a, x.b, text),
      }),
      accept: (x, reply) => {
        const v = parseVerdicts(reply).get(1);
        if (v) appendJsonl(join(d, "verdicts.jsonl"), { key: x.key, hash: x.hash, a: x.a, b: x.b, verdict: v.verdict, what: v.what ?? null, model, effort });
        return Boolean(v);
      },
    });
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
