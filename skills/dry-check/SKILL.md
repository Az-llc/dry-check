---
name: dry-check
description: Finds duplicated logic (DRY violations) in a TypeScript or JavaScript repository and reports the copies that would leave a bug or a half-done fix if only one of them were changed, with file:line for every place. Use when the user asks to find duplicated or copy-pasted logic, repeated rules, constants or wording, or DRY violations in a TS/JS codebase. Free static stages run first; paid Claude calls start only after the user approves a USD cap.
license: Complete terms in LICENSE (MIT)
---

## What this skill does

The script `scripts/dry-check.mjs` finds candidate pairs of places with static analysis (free), then makes `claude -p` calls in three stages:

1. judge: one small-model call per candidate pair decides whether the two places hold the same rule ("same"), only touch the same topic or data ("related"), or are unrelated.
2. merge: for the pairs of the merge groups (by default the family pairs judged "related"; `--merge-groups same,related` adds the pairs judged "same"), an agent tries to merge the two places into one shared function, constant or type in a copy of the repository. The pair counts as real when the change reaches both places and the type check finds no new errors.
3. rot: one call per group of real duplicates (pairs judged "same" that were not merged, plus pairs the merge confirmed, joined where places overlap; a group too large for one question is asked pair by pair) keeps only the groups where changing one copy without the others would leave a bug or a half-done fix, and drops values fixed by an external specification, tiny generic helpers and test fixtures.

It writes a ranked report (Markdown and JSON) into an output folder outside the repository. Every stage caches its results there, so running a command again resumes.

It never edits the repository. The merge stage works in a temporary folder outside the repository and outside any git work tree (`dry-check-work/merge-*` in the system temporary folder): each merge worker gets one copy of the repository's files (without `.claude/`, `CLAUDE*.md`, `.mcp.json` and `.env*`) with a copy of node_modules inside, restored after each pair; everything is removed when the stage ends, and the stage stops if any file of the repository changes while it runs. `check` reports the size of node_modules (`node_modules.bytes`); the run stops before any paid call if the copies would not fit on the disk.

## Procedure

1. Run `node --version`. If Node.js is missing or older than 18, tell the user and stop. Run `claude --version`; if it fails, tell the user that the Claude Code CLI must be installed and logged in, and stop.
2. Decide the target root: the folder the user named, or else the top of the current git repository (`git rev-parse --show-toplevel`), or else the current folder. Tell the user which folder you will scan.
3. Run in the foreground of the Bash tool with timeout 600000:
   `node "${CLAUDE_SKILL_DIR}/scripts/dry-check.mjs" check --root "<target root>"`
   It prints one JSON object. If it has `"error"`, tell the user the text and stop; exit code 2 means the user has to act. Do not install anything yourself: installing changes the user's `node_modules` and can run the packages' install scripts. The cases:
   - The repository's `typescript` package is missing: give the user the install command from the message.
   - The repository's TypeScript has no classic compiler API (TypeScript 7): give the user the install command from the message (it installs TypeScript 5 outside the repository, without install scripts). After the user ran it, add the `--typescript` option from the message to the next command; it is stored in the output folder for later commands.
   - The config includes no source files, or reads a file outside the root: ask the user which tsconfig covers the code, or which folder to use as root, and add `--tsconfig <path>` or `--root`/`--src` to the next command.
4. Tell the user: the number of TypeScript and JavaScript files, the TypeScript versions (`typescript.parser` parses, `typescript.checker` type-checks), and the check the merge stage will use (`typecheck.label`). When `typecheck.kind` is `generated`, say that the repository has no tsconfig.json or jsconfig.json, so merges are checked with checkJs on a generated config, which is weaker than the repository's own type check. If the JSON has a `warning`, tell the user its text: it names dependencies that are not installed (the user installs them, for example with `npm ci --ignore-scripts`) or source files the config does not cover (the user picks `--tsconfig` or `--src`). The merge stage will not start while either is open.
5. Run the free stages in the foreground with timeout 600000:
   `node "${CLAUDE_SKILL_DIR}/scripts/dry-check.mjs" scan --root "<target root>"`
   From its JSON, tell the user the number of candidate pairs (`stages.scripts.top` and `stages.families.unique_pairs`) and, for each AI stage in `estimate.stages`, the number of calls, the price per call, its basis and the estimated USD, and `estimate.total_usd`. Say that the merge and rot counts are projections until the stage before them has finished, and that the calls use the user's own Claude login and are billed to it. Ask the user to approve the AI stages and to give a cap in USD. Stop and wait for the answer. Do not choose a cap yourself.
6. After the user gives a cap, start the run with the Bash tool in the background (run_in_background true, timeout 7200000; that is the background limit, the foreground limit is 600000):
   `node "${CLAUDE_SKILL_DIR}/scripts/dry-check.mjs" run --root "<target root>" --max-usd <cap>`
   Wait for the completion notification; do not poll it with sleep. If the notification says the time limit stopped it, run the same command again in the background: it resumes from the cache. When it finishes, read its JSON:
   - `"stopped": null`: every stage finished. Items that gave no answer after three tries in this run are listed in `gave_up` and `gave_up_items` of each stage; tell the user their count. Running the same command again asks them again (calls that hit their own budget are not asked again).
   - `"stopped": "cap reached"`: no new call was started because the recorded spend and the budgets of running calls reached the cap. Tell the user `spent_usd` and `estimate_left.total_usd`, and ask whether to raise the cap. The same command with a higher `--max-usd` continues; the cap counts everything already spent in this output folder.
   - `"stopped": "incomplete"`: some items are still open after three rounds in this run. Run the same command again once; if it stays incomplete, report the stage status to the user.
   - `"stopped"` starting with `aborted:`: many calls in a row failed or the repository changed during the merge stage. Tell the user the text (it ends with the last reply, often a login or usage-limit message) and stop.
   - `"stopped"` starting with `interrupted`: the run was stopped by a signal; running calls were counted at their full budget. Ask the user whether to run again.
   - `"error"`: tell the user the text and stop.
7. Read `report.md` from the output folder named in `report.report_md`. Present the kept groups in their order: the rule, the risk, what breaks, and every place as `file:line`. For each group, say how it was confirmed: groups whose evidence is `judge` were judged the same by a model but not merged or type-checked; groups whose evidence is `merge` were merged in a copy and passed the check named in the report. Give the counts of dropped groups by reason. Several findings can describe one rule: combine those before you present them, and do not give the number of findings as the number of rules.
8. Do not change the repository's files unless the user asks for a fix after seeing the report. When the user is done, offer to delete the output folder (the `out` path in the JSON); delete only that path.
