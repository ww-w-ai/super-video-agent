// EV-77: the advisory static-strength check (contacts + LP solver) against hand calculations.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { strengthContacts, solveStrength, summarise, readPlacements, readMasses, ASSUMPTIONS } from "../scripts/lib/ldraw-strength.mjs";
import { boxDat } from "./ldraw-fixture.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "scripts", "ldraw-strength.mjs");
const I3 = "1 0 0 0 1 0 0 0 1";
const I = (x, y, z) => [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z];
const PY = process.env.SVA_PYTHON || "python";
const hasScipy = spawnSync(PY, ["-c", "import numpy, scipy.optimize"], { encoding: "utf8" }).status === 0;

// LDraw -Y is up. A 2x2 brick (top y=0, bottom 24, studs at +-10) and a 1x8 plate (top 0, bottom 8, studs at x -70..70).
function makeLib() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sva-strength-"));
  for (const d of ["parts", "p"]) fs.mkdirSync(path.join(root, d), { recursive: true });
  const put = (rel, text) => fs.writeFileSync(path.join(root, rel), text);
  put("p/stud.dat", boxDat("Stud", [-6, 6, -4, 0, -6, 6]));
  const s2 = [];
  for (const x of [-10, 10]) for (const z of [-10, 10]) s2.push(`1 16 ${x} 0 ${z} ${I3} stud.dat`);
  put("parts/b22.dat", boxDat("Brick  2 x  2", [-20, 20, 0, 24, -20, 20], s2));
  const s8 = [];
  for (let x = -70; x <= 70; x += 20) s8.push(`1 16 ${x} 0 0 ${I3} stud.dat`);
  put("parts/p18.dat", boxDat("Plate  1 x  8", [-80, 80, 0, 8, -10, 10], s8));
  return root;
}
const G = 9.80665e-3;
const T = 0.98;
const base = { part: "b22", m: I(0, -24, 0), col: 4 };
// the plate's end stud sits on the brick stud at x=10; the brick edge (pivot) is x=20; the plate's centre of mass x=80
const cantilever = { part: "p18", m: I(80, -32, 10), col: 1 };

function run(items, masses) {
  const lib = makeLib();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sva-strength-run-"));
  const placements = items.map((it, k) => ({ uid: "p" + k, part: it.part, m: it.m }));
  const c = strengthContacts({ libraryDir: lib, placements, masses });
  const cf = path.join(dir, "contacts.json");
  fs.writeFileSync(cf, JSON.stringify(c));
  return { c, lib, dir, cf };
}

test("contacts: the cantilever plate is held by exactly one brick stud; the brick on the table is fixed", () => {
  const { c } = run([base, cantilever], { b22: { g: 2 }, p18: { g: 1 } });
  assert.equal(c.parts.length, 2);
  assert.equal(c.parts[0].ground, true);
  assert.equal(c.parts[1].ground, false);
  assert.equal(c.studs.filter((s) => s.a === 0 && s.b === 1).length, 1);
  assert.ok(Math.abs(c.parts[1].com[0] - 80 * 0.4) < 1e-6, "plate centre of mass at x = 80 LDU");
});

test("contacts: a part with no mass in the table is refused by name", () => {
  assert.throws(() => run([base, cantilever], { b22: { g: 2 } }), /no mass.*p18/);
});

test("solver: short cantilever matches the hand value U = 6 W / T and scales with T", { skip: !hasScipy && "python with numpy/scipy not found" }, () => {
  const { c, cf, dir } = run([base, cantilever], { b22: { g: 2 }, p18: { g: 1 } });
  const r = solveStrength(cf, path.join(dir, "r.json"), { T, python: PY });
  const hand = (6 * 1 * G) / T; // t = W (80-20)/(20-10)
  assert.ok(Math.abs(r.U - hand) / hand < 0.02, `U ${r.U} vs hand ${hand}`);
  assert.equal(r.holds, true);
  const r2 = solveStrength(cf, path.join(dir, "r2.json"), { T: T / 2, python: PY });
  assert.ok(Math.abs(r2.U - 2 * r.U) / r.U < 0.02, "U is linear in 1/T");
});

test("solver: the same cantilever 20 times heavier needs more than one stud can give", { skip: !hasScipy && "python with numpy/scipy not found" }, () => {
  const { c, cf, dir } = run([base, cantilever], { b22: { g: 2 }, p18: { g: 20 } });
  const r = solveStrength(cf, path.join(dir, "r.json"), { T, python: PY });
  assert.ok(Math.abs(r.U - (6 * 20 * G) / T) / r.U < 0.02);
  assert.equal(r.holds, false);
  assert.ok(summarise(c, r).worst[0].u > 1, "the overloaded stud's parts head the list");
});

test("solver: a plate floating above the brick is unheld (slack), never reported as holding", { skip: !hasScipy && "python with numpy/scipy not found" }, () => {
  const { c, cf, dir } = run([base, { ...cantilever, m: I(80, -100, 10) }], { b22: { g: 2 }, p18: { g: 1 } });
  assert.equal(c.studs.length, 0);
  const r = solveStrength(cf, path.join(dir, "r.json"), { T, python: PY });
  assert.equal(r.holds, false);
  assert.deepEqual(summarise(c, r).unheld.map((u) => u.k), [1]);
});

test("CLI: items.json + masses file, prints the advisory line and its assumptions", { skip: !hasScipy && "python with numpy/scipy not found" }, () => {
  const lib = makeLib();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sva-strength-cli-"));
  fs.writeFileSync(path.join(dir, "items.json"), JSON.stringify([base, cantilever]));
  fs.writeFileSync(path.join(dir, "masses.json"), JSON.stringify({ parts: { b22: { g: 2 }, p18: { g: 1 } } }));
  assert.equal(readPlacements(path.join(dir, "items.json")).length, 2);
  assert.equal(readMasses(path.join(dir, "masses.json")).p18.g, 1);
  const r = spawnSync(process.execPath, [CLI, path.join(dir, "items.json"), "--lib", lib, "--masses", path.join(dir, "masses.json"), "--out", path.join(dir, "out"), "--python", PY], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ADVISORY: U 0\.06/m);
  assert.match(r.stdout, /never shows that a real build will hold/);
  assert.match(r.stdout, /UNVERIFIED/);
  assert.ok(ASSUMPTIONS.some((a) => /no impact/.test(a)));
  assert.ok(fs.existsSync(path.join(dir, "out", "summary.json")));
});
