// EV-78: the long-part pass merges runs of short plain parts into fewer longer ones, staggered against the courses
// above and below, and leaves colours, kept patterns and non-plain parts alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { longParts, mergedItems, catalogueOf, plainOf } from "../scripts/lib/ldraw-long-parts.mjs";
import { boxDat } from "./ldraw-fixture.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "scripts", "ldraw-long-parts.mjs");
const I = (x, y, z) => [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z];
const RZ = (x, y, z) => [0, 0, 1, x, 0, 1, 0, y, -1, 0, 0, z]; // long side along world Z

// LDraw -Y is up; a brick's origin is its top, its body 24 down. 1 x N bricks run along local X.
function makeLib() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sva-long-"));
  for (const d of ["parts", "p"]) fs.mkdirSync(path.join(root, d), { recursive: true });
  const put = (rel, text) => fs.writeFileSync(path.join(root, rel), text);
  for (const n of [1, 2, 4, 6]) put(`parts/b1x${n}.dat`, boxDat(`Brick  1 x  ${n}`, [-10 * n, 10 * n, 0, 24, -10, 10]));
  put("parts/slope.dat", boxDat("Slope Brick 45  2 x  1", [-20, 20, 0, 24, -10, 10]));
  put("parts/b1x2tube.dat", boxDat("Brick  1 x  2 with Bottom Tube", [-20, 20, 0, 24, -10, 10]));
  return root;
}
/** The same library plus plates (top y=0, body 8): 1 x 2 has a matching brick, 2 x 2 has none. */
function makePlateLib() {
  const root = makeLib();
  fs.writeFileSync(path.join(root, "parts", "p1x2.dat"), boxDat("Plate  1 x  2", [-20, 20, 0, 8, -10, 10]));
  fs.writeFileSync(path.join(root, "parts", "p2x2.dat"), boxDat("Plate  2 x  2", [-20, 20, 0, 8, -20, 20]));
  return root;
}
const row = (part, xs, y, col = 4, extra = {}) => xs.map((x) => ({ part, m: I(x, y, 0), color: col, src: { part, col, m: I(x, y, 0), ...extra } }));

test("titles: only plain bricks, plates and tiles take part", () => {
  assert.deepEqual(plainOf("Brick  1 x  4"), { kind: "brick", w: 1, l: 4 });
  assert.deepEqual(plainOf("Plate  6 x  2"), { kind: "plate", w: 2, l: 6 });
  assert.equal(plainOf("Brick  1 x  2 with Bottom Tube"), null);
  assert.equal(plainOf("Slope Brick 45  2 x  1"), null);
  assert.deepEqual(catalogueOf(makeLib()).map((c) => c.l).sort(), [1, 2, 4, 6]);
});

test("four 1 x 2 in a row become two longer bricks, and the new seam avoids the seam of the course below", () => {
  const lib = makeLib();
  // top course y=-24: 1x2 at x 0..160; course below y=0: two 1x4 with a seam at x=80
  const placements = [...row("b1x4", [40, 120], 0), ...row("b1x2", [20, 60, 100, 140], -24)];
  const r = longParts({ libraryDir: lib, placements });
  assert.equal(r.runs.length, 1, JSON.stringify(r.runs));
  assert.deepEqual(r.runs[0].before, ["b1x2", "b1x2", "b1x2", "b1x2"]);
  assert.equal(r.runs[0].after.length, 2);
  assert.equal(r.runs[0].seamsLinedUp.after, 0);
  assert.equal(r.after, 4);
  const items = mergedItems(placements, r.merged);
  assert.equal(items.length, 4);
  const top = items.filter((it) => it.merged);
  const ends = top.flatMap((it) => {
    const n = Number(it.part.slice(3));
    return [it.m[3] - 10 * n, it.m[3] + 10 * n];
  });
  assert.ok(!ends.some((e) => Math.abs(e - 80) < 1e-6), `no new seam over the seam at 80: ${ends}`);
  assert.equal(Math.min(...ends), 0);
  assert.equal(Math.max(...ends), 160);
});

test("a 1 x 1 run of three becomes 1 x 2 + 1 x 1; along Z the part is turned", () => {
  const lib = makeLib();
  const zs = [10, 30, 50].map((z) => ({ part: "b1x1", m: I(0, 0, z), color: 1, src: null }));
  const r = longParts({ libraryDir: lib, placements: zs });
  assert.equal(r.runs.length, 1);
  assert.equal(r.runs[0].axis, "z");
  assert.equal(r.after, 2);
  const items = mergedItems(zs, r.merged);
  const two = items.find((it) => it.part === "b1x2");
  assert.ok(two, JSON.stringify(items));
  assert.deepEqual([two.m[0], two.m[2], two.m[8], two.m[10]], [0, 1, -1, 0]);
});

test("colours, kept groups, other kinds and turned parts are never merged", () => {
  const lib = makeLib();
  const mixed = [...row("b1x2", [20], -24, 4), ...row("b1x2", [60], -24, 1)];
  assert.equal(longParts({ libraryDir: lib, placements: mixed }).runs.length, 0);
  const stone = row("b1x2", [20, 60, 100], -24, 4, { g: "stone-pattern" });
  assert.equal(longParts({ libraryDir: lib, placements: stone, keep: /stone/ }).runs.length, 0);
  assert.equal(longParts({ libraryDir: lib, placements: stone }).runs.length, 1);
  const slopes = row("slope", [20, 60, 100], -24);
  assert.equal(longParts({ libraryDir: lib, placements: slopes }).runs.length, 0);
  const tubes = row("b1x2tube", [20, 60, 100], -24);
  assert.equal(longParts({ libraryDir: lib, placements: tubes }).runs.length, 0);
  const tilted = [20, 60].map((x) => ({ part: "b1x2", m: [1, 0, 0, x, 0, 0.8, -0.6, -24, 0, 0.6, 0.8, 0], color: 4 }));
  assert.equal(longParts({ libraryDir: lib, placements: tilted }).runs.length, 0);
});

test("--max-length caps the replacement; a cover with no interior seam is taken", () => {
  const lib = makeLib();
  // a 1x2 + 1x2 run (seam at 40) over a course with seams at 20 and 60: with lengths up to 4 the run becomes one 1x4
  const placements = [...row("b1x2", [20, 60], -24), ...row("b1x1", [10], 0), ...row("b1x2", [40], 0), ...row("b1x1", [70], 0)];
  const r = longParts({ libraryDir: lib, placements, maxLength: 4 });
  const top = r.runs.find((x) => x.top === -24);
  assert.ok(top);
  assert.deepEqual(top.after, ["b1x4"]);
  assert.ok(r.runs.every((x) => x.after.every((id) => id !== "b1x6")));
});

test("a run whose every cover would stack more seams than it had stays as it is", () => {
  const lib = makeLib();
  // run 1x2 + 1x1 + 1x2 over x 0..100 (seams 40, 60: none lined up). A 1x6 above ends at 80, a 1x6 below starts at 20.
  // The two-part covers 1x4 + 1x1 (seam 80) and 1x1 + 1x4 (seam 20) each stack a joint, so the run stays.
  const above = [{ part: "b1x6", m: I(20, -48, 0), color: 4 }];
  const below = [{ part: "b1x6", m: I(80, 0, 0), color: 4 }];
  const run = [{ part: "b1x2", m: I(20, -24, 0), color: 4 }, { part: "b1x1", m: I(50, -24, 0), color: 4 }, { part: "b1x2", m: I(80, -24, 0), color: 4 }];
  const r = longParts({ libraryDir: lib, placements: [...above, ...run, ...below] });
  assert.equal(r.runs.length, 0, JSON.stringify(r.runs));
  // without the neighbours the same run is merged
  assert.equal(longParts({ libraryDir: lib, placements: run }).runs.length, 1);
});

test("CLI: report only by default; --out writes the merged items", () => {
  const lib = makeLib();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sva-long-cli-"));
  const items = [20, 60, 100, 140].map((x) => ({ part: "b1x2", col: 4, m: I(x, -24, 0), g: "wall" }));
  fs.writeFileSync(path.join(dir, "items.json"), JSON.stringify(items));
  const r1 = spawnSync(process.execPath, [CLI, path.join(dir, "items.json"), "--lib", lib], { encoding: "utf8" });
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /4 pieces -> 2 thicker or longer pieces in all; parts 4 -> 2/);
  assert.match(r1.stdout, /^thick first items\.json: 0 stack/m);
  assert.deepEqual(fs.readdirSync(dir), ["items.json"]);
  const r2 = spawnSync(process.execPath, [CLI, path.join(dir, "items.json"), "--lib", lib, "--out", path.join(dir, "merged.json")], { encoding: "utf8" });
  assert.equal(r2.status, 0, r2.stderr);
  const out = JSON.parse(fs.readFileSync(path.join(dir, "merged.json"), "utf8"));
  assert.equal(out.length, 2);
  assert.ok(out.every((it) => it.g === "wall" && it.col === 4));
});

// EV-80: thick first. Three plates on one footprint are one brick's height (8 + 8 + 8 = 24 LDU).
const plates = (x, tops, col = 4, part = "p1x2", m = I) => tops.map((y) => ({ part, m: m(x, y, 0), color: col, src: { part, col, m: m(x, y, 0) } }));

test("thick first: three stacked 1 x 2 plates become one 1 x 2 brick at the top plate's height", () => {
  const lib = makePlateLib();
  const placements = [...plates(0, [-8, -16, -24]), ...plates(100, [-8], 1)];
  const r = longParts({ libraryDir: lib, placements });
  assert.equal(r.stacks.length, 1);
  assert.equal(r.platesToBricks, 3);
  assert.equal(r.after, 2);
  const items = mergedItems(placements, r.merged);
  assert.equal(items.length, 2);
  const brick = items.find((it) => it.part === "b1x2");
  assert.ok(brick, JSON.stringify(items));
  assert.deepEqual([brick.m[3], brick.m[7], brick.m[11]], [0, -24, 0]);
  assert.equal(brick.col, 4);
  // a six-plate stack gives two bricks
  assert.equal(longParts({ libraryDir: lib, placements: plates(0, [0, -8, -16, -24, -32, -40]) }).stacks.length, 2);
});

test("thick first leaves plates that are not a full stack, mixed, turned, kept or without a real brick", () => {
  const lib = makePlateLib();
  assert.equal(longParts({ libraryDir: lib, placements: plates(0, [-8, -16]) }).stacks.length, 0);
  assert.equal(longParts({ libraryDir: lib, placements: plates(0, [-8, -24, -32]) }).stacks.length, 0, "a gap between plates");
  assert.equal(longParts({ libraryDir: lib, placements: [...plates(0, [-8, -16]), ...plates(0, [-24], 1)] }).stacks.length, 0, "a colour stripe");
  assert.equal(longParts({ libraryDir: lib, placements: [...plates(0, [-8, -16]), ...plates(0, [-24], 4, "p1x2", RZ)] }).stacks.length, 0, "turned plate");
  const kept = plates(0, [-8, -16, -24]).map((p) => ({ ...p, src: { ...p.src, g: "roof-finish" } }));
  assert.equal(longParts({ libraryDir: lib, placements: kept, keep: /finish/ }).stacks.length, 0);
  assert.equal(longParts({ libraryDir: lib, placements: plates(0, [-8, -16, -24], 4, "p2x2") }).stacks.length, 0, "no 2 x 2 brick in this library");
  assert.equal(longParts({ libraryDir: lib, placements: plates(0, [-8, -16, -24]), only: new Set(["b1x4"]) }).stacks.length, 0, "--only without the brick");
});

test("a brick made from a plate stack joins a longer run: 3 plates + 1 brick -> one 1 x 4", () => {
  const lib = makePlateLib();
  const placements = [...plates(20, [-8, -16, -24]), ...row("b1x2", [60], -24)];
  const r = longParts({ libraryDir: lib, placements });
  assert.equal(r.stacks.length, 1);
  assert.equal(r.stacks[0].thenInRun, true);
  assert.deepEqual(r.runs[0].after, ["b1x4"]);
  assert.equal(r.after, 1);
  const items = mergedItems(placements, r.merged);
  assert.deepEqual(items.map((it) => it.part), ["b1x4"]);
});

test("CLI --out writes the brick for a plate stack", () => {
  const lib = makePlateLib();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sva-long-stack-"));
  fs.writeFileSync(path.join(dir, "items.json"), JSON.stringify([-8, -16, -24].map((y) => ({ part: "p1x2", col: 4, m: I(0, y, 0) }))));
  const r = spawnSync(process.execPath, [CLI, path.join(dir, "items.json"), "--lib", lib, "--out", path.join(dir, "merged.json")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 stack\(s\) of 3 plates -> 1 brick \(3 plates/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "merged.json"), "utf8")).map((it) => it.part), ["b1x2"]);
});
