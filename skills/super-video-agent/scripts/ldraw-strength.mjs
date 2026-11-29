#!/usr/bin/env node
// Advisory static-strength check of an LDraw model (references/assembly.md "Static strength", EV-77).
import fs from "node:fs";
import path from "node:path";
import { parseArgs, printHelpAndExit, fail, abs } from "./lib/cli.mjs";
import { readPlacements, readMasses, strengthContacts, solveStrength, summarise, ASSUMPTIONS, DEFAULT_T } from "./lib/ldraw-strength.mjs";
import { isMain } from "./lib/is-main.mjs";

const HELP = `usage: ldraw-strength.mjs <items.json|model.ldr|model.mpd> --lib <parts-folder> --masses <masses.json> --out <dir>
                         [--T 0.98] [--Tj <N>] [--ground <ldraw y>] [--python <exe>] [--contacts-only]

ADVISORY. Looks for a load distribution under the model's own weight that keeps every stud's pull-out tension under
T (N per stud) and every clip/hinge/axle joint component under Tj. Writes <out>/contacts.json, <out>/result.json and
prints U (the largest utilisation in the best distribution found), parts no distribution can hold, and the worst parts.
It never shows that a real build will hold. Assumptions (printed with every run):
${ASSUMPTIONS.map((a) => "  - " + a).join("\n")}

items.json        a JSON array of {part, m (3x4 row-major, LDU), col}; an LDR/MPD is flattened (sub-models expanded)
--masses <file>   grams per part id: {"parts": {"3001": {"g": 2.32}}} or {"3001": 2.32}; every part must have one
--ground <y>      LDraw y of the table (default: the lowest part bottom); parts reaching it are fixed
--python <exe>    Python with numpy + scipy (default: $SVA_PYTHON, else python)
Exit 0 when U <= 1 and every part is held under the assumptions, 1 otherwise, 2 on an error.
`;

export function main(argv) {
  const { positional, flags } = parseArgs(argv);
  if (flags.help || flags.h) return printHelpAndExit(HELP, 0);
  if (positional.length !== 1 || typeof flags.lib !== "string" || typeof flags.masses !== "string" || typeof flags.out !== "string") return printHelpAndExit(HELP, 2);
  try {
    const out = abs(flags.out);
    fs.mkdirSync(out, { recursive: true });
    const placements = readPlacements(abs(positional[0]));
    const contacts = strengthContacts({ libraryDir: abs(flags.lib), placements, masses: readMasses(abs(flags.masses)), ground: typeof flags.ground === "string" ? Number(flags.ground) : null });
    const cf = path.join(out, "contacts.json");
    fs.writeFileSync(cf, JSON.stringify({ source: abs(positional[0]), ...contacts }));
    process.stdout.write(`strength ${path.basename(positional[0])}: ${contacts.parts.length} parts, ${contacts.studs.length} seated studs, ${contacts.joints.length} other joints\n`);
    if (flags["contacts-only"]) return;
    const T = typeof flags.T === "string" ? Number(flags.T) : DEFAULT_T;
    const res = solveStrength(cf, path.join(out, "result.json"), { T, Tj: typeof flags.Tj === "string" ? Number(flags.Tj) : null, python: typeof flags.python === "string" ? flags.python : undefined });
    const s = summarise(contacts, res);
    fs.writeFileSync(path.join(out, "summary.json"), JSON.stringify({ assumptions: ASSUMPTIONS, T, ...s }, null, 1));
    const lines = [
      `ADVISORY: U ${s.U.toFixed(4)} at T ${T} N/stud (needs T >= ${s.Tneeded.toFixed(3)} N under these assumptions); ${s.unheld.length} part(s) no distribution can hold`,
      ...s.unheld.slice(0, 20).map((r) => `- UNHELD #${r.k} ${r.part} (residual ${r.slack})`),
      ...s.worst.map((r) => `- #${r.k} ${r.part} u ${r.u.toFixed(3)}`),
      "Assumptions:",
      ...ASSUMPTIONS.map((a) => "  - " + a),
    ];
    process.stdout.write(lines.join("\n") + "\n");
    process.exitCode = s.holdsUnderAssumptions ? 0 : 1;
  } catch (e) {
    return fail(e.message, 2);
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2));
}
