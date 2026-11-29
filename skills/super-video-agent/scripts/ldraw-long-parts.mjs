#!/usr/bin/env node
// Long parts first (references/assembly.md "Long parts first", EV-78): lists runs of short plain parts that fewer longer
// real parts could replace. Read-only unless --out is given.
import fs from "node:fs";
import path from "node:path";
import { parseArgs, printHelpAndExit, fail, abs } from "./lib/cli.mjs";
import { readPlacements } from "./lib/ldraw-strength.mjs";
import { longParts, mergedItems } from "./lib/ldraw-long-parts.mjs";
import { isMain } from "./lib/is-main.mjs";

const HELP = `usage: ldraw-long-parts.mjs <items.json|model.ldr|model.mpd> --lib <parts-folder> [--keep <regex>] [--only <id,id,...>]
                           [--max-length <studs>] [--json <report.json>] [--out <merged.json>]

Finds runs of plain parts ("Brick 1 x 2", "Plate 2 x 4", "Tile 1 x 6"; titles with "with", slopes, curves, arches,
round and modified parts never take part) of the same kind, width, colour and course, upright, on the stud grid, lying
end to end on one line, and covers each run with the fewest longer plain parts the library has. New seams never line up
with more seams of the course above or below than the run had (stacked vertical joints weaken a wall): among the
choices it takes the fewest lined-up seams first, then the fewest parts, and merges only when that is fewer parts.
Seams are read from the plain parts of the neighbouring courses only.

--keep <regex>     never merge placements whose part id or group field "g" matches (a deliberate stone, brick or colour
                   pattern of the same colour)
--only <ids>       use only these part ids as replacements (e.g. the lengths that exist in the colours used)
--max-length <n>   longest replacement in studs
--out <file>       write the merged placements (JSON items, input order; a run's new parts stand where its first piece
                   stood). Then run ldraw-order-check.mjs and ldraw-strength.mjs again on the result.
Exit 0 always on a successful read (it is a report); 2 on an error.
`;

export function main(argv) {
  const { positional, flags } = parseArgs(argv);
  if (flags.help || flags.h) return printHelpAndExit(HELP, 0);
  if (positional.length !== 1 || typeof flags.lib !== "string") return printHelpAndExit(HELP, 2);
  try {
    const placements = readPlacements(abs(positional[0]));
    const r = longParts({
      libraryDir: abs(flags.lib),
      placements,
      keep: typeof flags.keep === "string" ? new RegExp(flags.keep) : null,
      only: typeof flags.only === "string" ? new Set(flags.only.split(",").map((s) => s.trim()).filter(Boolean)) : null,
      maxLength: typeof flags["max-length"] === "string" ? Number(flags["max-length"]) : Infinity,
    });
    const top = Object.entries(r.byNew).sort((a, b) => b[1] - a[1]).slice(0, 15);
    const lines = [
      `long parts ${path.basename(positional[0])}: ${r.runs.length} run(s) to merge; ${r.replaced} pieces -> ${r.added} longer pieces; parts ${r.before} -> ${r.after} (${r.before - r.after} fewer); ${r.candidates} plain pieces looked at`,
      ...top.map(([k, n]) => `- new ${k}: ${n}`),
      r.runs.length ? "Rerun the order gate and the strength check on the merged model before using it." : "Nothing to merge.",
    ];
    process.stdout.write(lines.join("\n") + "\n");
    if (typeof flags.json === "string") fs.writeFileSync(abs(flags.json), JSON.stringify({ ...r, merged: undefined }, null, 1));
    if (typeof flags.out === "string") fs.writeFileSync(abs(flags.out), JSON.stringify(mergedItems(placements, r.merged)));
  } catch (e) {
    return fail(e.message, 2);
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2));
}
