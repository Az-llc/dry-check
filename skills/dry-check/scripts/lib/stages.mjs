import { existsSync } from "node:fs";
import { join } from "node:path";
import { astGroups, isTextClueFile } from "./astgroups.mjs";
import { comboLists } from "./combos.mjs";
import { exactFamilies } from "./exact.mjs";
import { statHash } from "./files.mjs";
import { readJson, writeJson } from "./io.mjs";
import { loadRanks, SCRIPT_LISTS, TOP_PAIRS, topPairs } from "./lists.mjs";
import { memberSets } from "./memberset.mjs";
import { SHAPE_TEXT, shapePairs } from "./shapes.mjs";
import { mapUnits } from "./units.mjs";
import { wordPairs } from "./wordpairs.mjs";

export const sourceFingerprint = (ctx, tsVersion) => statHash(ctx.root, ctx.files, `${tsVersion}\0${ctx.srcRoot}\0${ctx.tests}`);

export function runScriptsStage(ctx, ts, out, fingerprint) {
  const d = join(out, "scripts");
  const metaPath = join(d, "meta.json");
  if (existsSync(metaPath) && existsSync(join(d, "top.json")) && readJson(metaPath).fingerprint === fingerprint) return { ...readJson(metaPath), cached: true };
  const files = ctx.sources({ declarations: true, tests: true });
  const units = mapUnits(ts, ctx.root, files);
  const ast = astGroups(ts, ctx.root, files, ctx.files.filter(isTextClueFile));
  const words = wordPairs(units);
  const lists = comboLists(units, ast.groups, words.pairs);
  const ranks = loadRanks(lists);
  const top = topPairs(ranks, TOP_PAIRS);
  writeJson(join(d, "units.json"), units);
  writeJson(join(d, "top.json"), top);
  const meta = {
    stage: "scripts", fingerprint, files: files.length, units: units.length, ast_functions: ast.functions, ast_sim_pairs: ast.simPairs,
    words: words.summary, lists: Object.fromEntries(SCRIPT_LISTS.map((n) => [n, lists[n].length])), merged_pairs: ranks.size, top: top.length,
  };
  writeJson(metaPath, meta, 1);
  return meta;
}

export function runFamiliesStage(ctx, ts, out, fingerprint) {
  const d = join(out, "families");
  const metaPath = join(d, "meta.json");
  if (existsSync(metaPath) && existsSync(join(d, "families.json")) && readJson(metaPath).fingerprint === fingerprint) return { ...readJson(metaPath), cached: true };
  const withDts = ctx.sources({ declarations: true, tests: false });
  const noDts = ctx.sources({ declarations: false, tests: false });
  const fam = exactFamilies(ts, ctx.root, withDts);
  const ms = memberSets(ts, ctx.root, noDts);
  const wa = exactFamilies(ts, ctx.root, withDts, { kinds: ["win"], winAbs: true });
  const sp = shapePairs(ts, ctx.root, noDts);
  const by = new Map(fam.pairs.map((r) => [`${r.a}\0${r.b}`, r]));
  const extra = [...ms.pairs.map((p) => ["memberset", p]), ...wa.pairs.map((p) => ["winabs", p]), ...sp.pairs.flatMap((p) => p.kinds.map((k) => [k, p]))];
  for (const [kind, p] of extra) {
    const k = `${p.a}\0${p.b}`;
    if (!by.has(k)) by.set(k, { a: p.a, b: p.b, a_name: "", b_name: "", kinds: [], group_size: {} });
    const r = by.get(k);
    r.kinds.push(kind);
    if (kind === "winabs") r.group_size.winabs = p.group_size.win;
  }
  const pairs = [...by.values()].sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : 0));
  const kinds = { ...fam.kinds };
  kinds.memberset = { what: "equality chains and tested arrays over the same enum-like members, smaller set inside the larger", max_group: ms.params.max_group, pairs: ms.pairs.length };
  kinds.winabs = { ...wa.kinds.win, what: "win with identifiers and binary operators abstracted" };
  for (const [k, what] of Object.entries(SHAPE_TEXT)) kinds[k] = { what, max_group: sp.params.max_group, pairs: sp.kinds[k].pairs };
  writeJson(join(d, "families.json"), { kinds, unique_pairs: pairs.length, pairs });
  const meta = { stage: "families", fingerprint, files: withDts.length, unique_pairs: pairs.length, pairs_by_kind: Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k, v.pairs])) };
  writeJson(metaPath, meta, 1);
  return meta;
}
