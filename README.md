# dry-check

A Claude Code plugin that finds duplicated logic in a TypeScript or JavaScript repository and keeps the duplicates that can rot: places where changing one copy without the others would leave a bug or a half-done fix.

[日本語版 README](README.ja.md)

## What it does

Static analysis finds the candidates for free; Claude decides which are real and which matter.

| Stage | Cost | What it does |
|---|---|---|
| scripts | free | Splits the code into units and ranks unit pairs by shared syntax clues, shared rare words and identical text; keeps the top 2,000 pairs. |
| families | free | Exact families: functions equal up to literals or names, equal statement windows, constants with the same value, string lists with the same members, equality chains over the same enum members, repeated property rewrites, quoting, readers of the same data file, helpers bypassed by direct package calls. |
| judge | AI | One small-model call per pair: do the two places hold the same rule, are they only related, or unrelated? |
| merge | AI | For family pairs judged related (and, with `--merge-groups same,related`, pairs judged the same), an agent merges the two places into one shared function, constant or type in a copy of the repository. A pair is real when the change reaches both places and the type check reports no new errors. |
| rot | AI | One call per group of real duplicates (pairs judged the same and pairs the merge confirmed, joined where places overlap; a group too large for one question is asked pair by pair, so one rule can appear in several findings until the next stage): keep it only if a one-sided change would leave a bug or a half-done fix; drop values fixed by an external specification or protocol, tiny generic helpers and test fixtures. A dropped group whose copies already differ today in a way users can see still goes to the next stage, unless it is a test fixture. |
| rules | AI | Groups the findings that state the same rule, then one call per rule, with read-only tools in a copy of the repository, tests included, and the commits that touched the places. It asks whether a plausible change to one copy would pass the type check and the tests, and whether users would then see wrong behaviour. A rule with two yes answers is a hazard; the rest are dropped as caught by tests, without visible harm, intended, or the two ends of one thing. A separate question, asked whatever the verdict, is whether the copies already differ today in a way users can see. For hazards and rules caught by tests it also proposes up to three one-sided edits to try. |
| prove | free, on request | Tries those edits for real. It applies them one at a time in a copy of the repository and runs the type check and your test command there. A rule is a proven hazard when an edit slips past both, and stops being one when every edit that could be applied is caught. Nothing can be proven to slip through when the output does not show which tests ran. It runs the repository's own code, so it is a command of its own that needs `--test-command`. |

The result is a ranked report (`report.md` and `report.json`) with `file:line` for every place, the shared rule, why it is a hazard and what would break. Each rule is described once. Rules whose copies already differ in a way users can see come first, whatever their verdict, each with that verdict; the other hazards follow by risk. These differences are reported by the model, not reproduced. Each rule says how it was confirmed: merged in a copy and type-checked, or judged the same by the model only. The summary gives the hazards per 10,000 lines of scanned source. The rules stage only reads the tests, and such a reading can be wrong in both directions: on two repositories, 20 of 31 hazards read this way turned out to be caught when the edit was made and the tests were run. The report therefore says whether each hazard was tried with `prove`. Running proves only that a change slips past the checks; that users would be harmed by it stays the model's judgment.

If the rules stage has not finished, the report says so and lists the findings before grouping.

## Requirements

- Node.js 18 or later.
- The repository's own `typescript` package, installed with its dependencies. dry-check never installs anything; if dependencies listed in `package.json` are missing, it stops before any paid call and asks you to install them. Installing without running the packages' install scripts is enough: `npm ci --ignore-scripts` (or `pnpm install --frozen-lockfile --ignore-scripts`, or `yarn install --frozen-lockfile --ignore-scripts`). If the repository does not depend on TypeScript, install it without changing `package.json`: `npm install --no-save --ignore-scripts typescript`.
- The scan stages parse the code with the classic TypeScript compiler API. If the repository uses TypeScript 7 (no classic API), dry-check stops and prints a command that installs TypeScript 5 into a folder outside the repository; pass that folder with `--typescript`. The repository's own tsc still runs the type check.
- The Claude Code CLI (`claude`), logged in. The AI stages run `claude -p` with your login and are billed to it.

## Install

```text
/plugin marketplace add Az-llc/dry-check
/plugin install dry-check@az-llc-dry-check
```

## Usage

Ask Claude Code to find duplicated logic or DRY violations in a TS/JS repository, or run `/dry-check:dry-check`. The skill:

1. checks Node.js, the `claude` CLI and the repository's TypeScript;
2. runs the free stages and shows the number of AI calls each later stage would make, with an estimate in USD;
3. asks you to approve and to give a cap in USD;
4. runs the AI stages and stops starting new calls once the recorded spend reaches the cap;
5. presents the report;
6. offers to try the proposed edits with `prove`, shows the test command it would run, and runs it only after you agree.

Every stage caches its results in the output folder (by default under the system temporary folder), so running again resumes and skips finished items. Raising the cap and running again continues where the cap stopped it.

The script can also be run by hand:

```text
node skills/dry-check/scripts/dry-check.mjs scan --root <repo>
node skills/dry-check/scripts/dry-check.mjs run --root <repo> --max-usd 20
node skills/dry-check/scripts/dry-check.mjs run --root <repo> --max-usd 20 --stages judge,rot,rules
node skills/dry-check/scripts/dry-check.mjs prove --root <repo> --test-command "npx ava --tap"
node skills/dry-check/scripts/dry-check.mjs --help
```

`--stages judge,rot,rules` skips the merge: it needs no copy of `node_modules`, but the pairs judged only related are left out and nothing is type-checked. The report says so.

## Trying the edits: prove

- `--test-command` is required and never guessed from `package.json`. It runs in the copy through the system shell (`cmd.exe` on Windows, `/bin/sh` elsewhere), so a package binary needs `npx` or a package script. It runs once for every edit that passes the type check; after a failure it runs a second time to confirm it, and once more on the unchanged copy. The command is recorded in the output folder for the report, but never reused by itself.
- Results are read test by test when the command prints TAP or Jest-style JSON on stdout: `npx ava --tap`, `node --test --test-reporter=tap`, `npx jest --json`, `npx vitest run --reporter=json`. All reports in the output are read, so a command may run several packages. For any other output only the exit code counts, and it has to be 0 on the unchanged copy. The exit code does not show that any test ran, so such a command can show that an edit is caught but not that it slips through: a run that passes is counted as inconclusive.
- The command first runs twice on the unchanged copy. Tests that already fail or are flaky there are ignored; the report lists the failing names. If a test file does not load on the unchanged copy, prove stops and names it (Jest-style JSON); in TAP output such a file shows up as one failing name.
- An edit is caught by a new type error, by two runs that both show the same new failure, or by two timeouts in a row. A failure is a test that passed before and now fails or is missing, a name that fails for the first time, or an exit code other than 0 when it was 0 before. After a second failure or timeout the unchanged copy runs again; if it times out or shows the same failure, the environment has changed (a service stopped, a port is taken) and prove stops without recording that edit. Running the same command again continues, and tries inconclusive edits once more. `--prove-timeout <seconds>` sets the limit of one run; the default is three times the slower unchanged run, and at least 60 seconds.
- An edit is tried only when its text occurs exactly once in a source file outside the tests, the changed text lies inside exactly one of the rule's places, the file is UTF-8 and listed by the repository's type check config, and the emitted JavaScript really changes (an edit of comments, formatting or types is no change). Other edits are counted as not applicable.
- Only the repository's own `tsconfig.json` or `jsconfig.json` counts as its type check, without the `checkJs` that the merge stage adds.
- Files that git ignores are not in the copy. If the tests need a build, put it into the command.

## Cost and accuracy

- Measured on the pipeline this plugin is ported from: about 12-16 USD on two mid-size open-source TS repos (the merge stage). The rot stage cost about 0.015 USD a question on one open-source TS repository (before 0.4.0, which also asks whether the places differ today; not measured again since); the estimate printed before any AI call is the figure to go by. The rules stage cost about 0.133 USD a rule (measured on 106 rules with version 0.3.0, before the reply also listed edits to try; not measured again since) and 0.069 USD a grouping call (4 calls) on one open-source TS repository, where 251 findings gave 106 rules. `prove` makes no AI calls; it costs the time of your test runs.
- Recall on those two repos: 23 of 23 known duplicates on each, with the caveat that steps were added after looking at those answers.

## Safety

- dry-check itself never modifies the repository's files or its `.git`. The merge stage works in a new folder under the system temporary folder (`dry-check-work/merge-*`), outside the repository and outside any git work tree. Each merge worker gets one copy of the repository's files with its own copy of `node_modules` inside, so `./node_modules` paths in the config resolve as in the repository; the disk needed (the size of `node_modules` times `--merge-workers`) is checked before any paid call. Links in `node_modules` that point into `node_modules` or into the repository (pnpm, workspaces) are recreated to point at the same place inside the copy; links that point elsewhere are skipped. After each pair, the files the agent changed are restored from the repository, and a copy whose `node_modules` was changed is copied again and that pair does not count. The folder is removed when the stage ends or is interrupted, and the stage stops if any file of the repository changes while it runs.
- `prove` runs the repository's own code; no other stage does. It executes your `--test-command` with your user rights and environment (without `CLAUDE*` and `ANTHROPIC*` variables, with `CI=1`), so the tests can do whatever they do anywhere else: use the network, start services, write to databases or to absolute paths. It works in one copy with its own `node_modules`, made with the same exclusions and restored before every run, except that files the tests write under `node_modules` stay until the end. It notices when a file of the repository changes while it runs, and then stops; it cannot undo such a change. At the time limit it kills the command and its child processes. A process the tests start detached can survive that, and also the end of the run. The copy is removed at the end or on an interrupt; when a process still holds it, the result is kept and the JSON names the folder that is left.
- The copies leave out every `.claude/` folder, `CLAUDE*.md`, `.mcp.json`, `.npmrc` and `.env*` file at any depth. Every call runs with hooks disabled in a folder outside any git work tree; the merge agent has file tools only, and edits outside its copy are refused.
- The rules stage reads one copy of the repository's files, made with the same exclusions and without `node_modules`. Its calls have Read, Grep and Glob only, and the calls that group findings have no tools. In a git repository, dry-check writes the commits that touched each place, with their changes to those lines cut to a fixed size, into that copy. It runs `git ls-tree`, `git cat-file` and `git log` for this, which run no filters, and only with git 2.38 or later; the history is read with external diff tools and textconv filters switched off. Every git command of dry-check runs without a pager, with the fsmonitor off, and with network transports and lazy fetching of missing objects (partial clones) disabled, so it neither runs commands from the repository's configuration for these nor writes into `.git`.
- Linked files and folders in the repository are not scanned or copied.
- Every `claude -p` call passes its model and effort explicitly (judge: haiku with the CLI's default effort; merge, rot and rules: sonnet with effort medium), loads only project and local settings, no MCP servers and no slash commands, keeps no session, and runs without auto memory, CLAUDE.md files or inherited `CLAUDE*`/`ANTHROPIC*` environment variables other than those login needs.
- The cap: every running call reserves its own budget (`--max-budget-usd`, cut to what is left of the cap), and a call that is killed or times out is counted at its full budget. A call can still go past its budget by the cost of its last model turn.
- The code of the candidate places is sent to Claude through your `claude` CLI.

## Type check used by the merge stage

- `tsconfig.json` at the repository root, else `jsconfig.json` (with `--checkJs` added when it does not set it), else a generated config with `allowJs` and `checkJs`, which is a weaker check. Pass `--tsconfig <path>` for another config (for example when the root config only lists project references).
- Before any paid call, dry-check checks that the config covers every scanned source file and reads nothing outside the repository root (an `extends` to a parent folder); otherwise it stops and asks for `--tsconfig`, `--src` or another `--root`.
- Errors that already exist before any change are recorded once and ignored; a merge passes when it adds no new error. The report names the check and the number of ignored errors.

## Limits

- TypeScript and JavaScript only (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`).
- Files are listed with `git ls-files` (tracked and untracked, not ignored) when the repository is a git work tree. By default only `src/` is scanned when it exists; pass `--src .` for the whole repository. Test files (`--tests`, default `.test.,.spec.,/test/,/tests/,__tests__,__mocks__,/fixtures/`) are left out of the families and of the judge, merge and rot stages; the rules stage can read them in its copy, and `prove` runs them.
- Only `node_modules` at the repository root is used. In a monorepo whose packages are installed at the top, run with `--root` at the top and `--src` at the package. Imports that leave the repository root do not resolve from the copy; they show up as errors before any change and are ignored.

## License

MIT. See [LICENSE](LICENSE).
