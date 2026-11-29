// Static strength of an LDraw model (EV-77, references/assembly.md "Static strength"): an ADVISORY check, never a proof
// that a real build holds. Step 1 (here): every seated stud and non-stud joint with its geometry, every part's weight and
// centre of mass. Step 2 (scripts/ldraw-strength.py): a lower-bound linear programme (scipy HiGHS) that looks for a load
// distribution keeping every stud's pull-out tension under the clutch value T. Ported from a mega-build project tool
// (Gwanghwamun model-v2 tools/strength, 2026-11-28/29) with the film paths taken out.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createModel, createBuild, studInto } from "./ldraw-order-check.mjs";
import { apply, mul, parseMpd, stepsOf, isSubModel, findBuildModel, norm } from "./ldraw.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SOLVER = path.join(HERE, "..", "ldraw-strength.py");
export const LDU_MM = 0.4; // LDraw spec: one stud pitch = 20 LDU = 8 mm
export const DEFAULT_T = 0.98; // N per stud (StableLego, Liu et al. 2024, Sec. IV)

/** Printed with every result: what the number means and what it does not. */
export const ASSUMPTIONS = [
  "ADVISORY ONLY: this never shows that a real build will hold.",
  "Clutch T = 0.98 N per stud by default, taken from StableLego (Liu et al. 2024); the paper does not publish how it was measured, so the value is UNVERIFIED. Treat it as an upper limit and keep margin below it.",
  "Static self-weight only: no impact, vibration, creep over time, handling, transport or people leaning on it.",
  "Rigid parts; studs carry pull-out tension up to T, lateral force without limit (form-locked); contact faces carry compression without limit.",
  "Clips, hinges, axles and minifig joints are ball joints, each force component up to Tj (default = T, an assumption).",
  "Masses come from the caller's mass table (e.g. a catalogue weight per part); the centre of mass is the part's surface centroid.",
  "U is the largest stud or joint utilisation in the best distribution found (lower-bound theorem: U <= 1 with no slack means an admissible distribution exists under these assumptions). U scales exactly with 1/T.",
];

/**
 * Placements from a model file: a JSON array of {part, m, col|color} (m = 3x4 row-major, LDU), or an LDR/MPD whose
 * build model is flattened (sub-models expanded, their parts in world matrices).
 * @returns {{uid:string, part:string, m:number[], color:string|number|null, src:object|null}[]}
 */
export function readPlacements(file) {
  const text = fs.readFileSync(file, "utf8");
  if (/\.json$/i.test(file)) {
    const arr = JSON.parse(text);
    const items = Array.isArray(arr) ? arr : Array.isArray(arr.items) ? arr.items : null;
    if (!items) throw new Error(`${file}: expected a JSON array of {part, m}`);
    return items.map((it, k) => {
      if (!it || typeof it.part !== "string" || !Array.isArray(it.m) || it.m.length !== 12) throw new Error(`${file}: item ${k} needs part and a 12-number m`);
      return { uid: "p" + k, part: it.part.replace(/\.dat$/i, ""), m: it.m, color: it.col ?? it.color ?? null, src: it };
    });
  }
  const mpd = parseMpd(text, path.basename(file));
  const top = findBuildModel(mpd);
  const out = [];
  const walk = (key, M, depth) => {
    if (depth > 32) throw new Error(`sub-model nesting too deep at ${key}`);
    for (const s of stepsOf(mpd, key))
      for (const ref of s.refs) {
        const m = mul(M, ref.m);
        if (isSubModel(mpd, ref.file)) walk(norm(ref.file), m, depth + 1);
        else out.push({ uid: "p" + out.length, part: norm(ref.file).replace(/\.dat$/, ""), m, color: ref.color, src: null });
      }
  };
  walk(top.key, top.matrix, 0);
  return out;
}

/** Mass table: {parts: {id: {g}}} or {id: grams}. */
export function readMasses(file) {
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  const src = j && typeof j.parts === "object" ? j.parts : j;
  const out = {};
  for (const [id, v] of Object.entries(src)) {
    const g = typeof v === "number" ? v : v && Number(v.g);
    if (g > 0) out[id.replace(/\.dat$/i, "")] = { g, kind: (v && v.kind) || "given" };
  }
  return out;
}

/** Area-weighted centroid of a part's own triangles (ABS parts are thin-walled shells), in its frame. */
function shellCentroid(part) {
  const t = part.tris;
  let A = 0;
  const c = [0, 0, 0];
  for (let o = 0; o + 8 < t.length; o += 9) {
    const ax = t[o + 3] - t[o], ay = t[o + 4] - t[o + 1], az = t[o + 5] - t[o + 2];
    const bx = t[o + 6] - t[o], by = t[o + 7] - t[o + 1], bz = t[o + 8] - t[o + 2];
    const ar = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx) / 2;
    A += ar;
    for (let d = 0; d < 3; d++) c[d] += (ar * (t[o + d] + t[o + 3 + d] + t[o + 6 + d])) / 3;
  }
  const b = part.bounds;
  return A ? c.map((x) => x / A) : [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
}

/**
 * Step 1: the contact data the solver reads. Units mm and grams, LDraw frame (+Y is down, gravity +Y).
 * Studs are seated by the order gate's own test (`studInto`), so the same studs count as joined as in the gate.
 * @param {{libraryDir:string, placements:object[], masses:object, ground?:number|null}} a
 *   ground: LDraw y of the table (default: the lowest part bottom); parts whose box reaches it are fixed.
 */
export function strengthContacts({ libraryDir, placements, masses, ground = null }) {
  const missing = [...new Set(placements.map((p) => p.part).filter((id) => !masses[id]))];
  if (missing.length) throw new Error(`no mass for ${missing.length} part(s): ${missing.slice(0, 20).join(" ")}${missing.length > 20 ? " ..." : ""}`);
  const model = createModel({ libraryDir, placements: placements.map((p) => ({ uid: p.uid, part: p.part, m: p.m })) });
  const groundY = ground == null ? model.groundY : ground;
  const r3 = (v) => v.map((x) => +(x * LDU_MM).toFixed(3));
  const parts = model.P.map((p, k) => ({
    k,
    part: placements[k].part,
    mass: masses[placements[k].part].g,
    massKind: masses[placements[k].part].kind,
    com: r3(apply(p.m, ...shellCentroid(p.part))),
    ground: p.box[4] >= groundY - 0.5,
  }));
  // spatial hash of part boxes
  const CELL = 40;
  const H = new Map();
  const key = (x, y, z) => x + "," + y + "," + z;
  for (const p of model.P) {
    const b = p.box;
    for (let x = Math.floor(b[0] / CELL); x <= Math.floor(b[3] / CELL); x++)
      for (let y = Math.floor(b[1] / CELL); y <= Math.floor(b[4] / CELL); y++)
        for (let z = Math.floor(b[2] / CELL); z <= Math.floor(b[5] / CELL); z++) {
          const kk = key(x, y, z);
          let a = H.get(kk);
          if (!a) H.set(kk, (a = []));
          a.push(p.idx);
        }
  }
  const inBox = (q, b, e) => q[0] >= b[0] - e && q[0] <= b[3] + e && q[1] >= b[1] - e && q[1] <= b[4] + e && q[2] >= b[2] - e && q[2] <= b[5] + e;
  const studs = [];
  for (const p of model.P)
    for (const s of model.studsW(p)) {
      const cx = Math.floor(s.p[0] / CELL), cy = Math.floor(s.p[1] / CELL), cz = Math.floor(s.p[2] / CELL);
      const cand = new Set();
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) for (const q of H.get(key(cx + dx, cy + dy, cz + dz)) || []) cand.add(q);
      for (const q of cand) {
        if (q === p.idx || !inBox(s.p, model.P[q].box, 1)) continue;
        if (studInto(model, s, model.P[q])) {
          studs.push({ a: p.idx, b: q, p: r3(s.p), n: s.a.map((x) => +x.toFixed(5)) });
          break;
        }
      }
    }
  // non-stud joints (clip, hinge, minifig, axle, ...) from the gate's jointsOf with every part placed
  const build = createBuild(model, { ground: null });
  build.place(model.P.map((p) => p.idx));
  const joints = [];
  const seen = new Set();
  for (const p of model.P) {
    if (!p.part.tags.size) continue;
    for (const j of build.jointsOf([p.idx])) {
      if (j.kind === "stud" || j.kind === "anti-stud" || j.kind === "ground" || j.with == null) continue;
      const q = model.byUid.get(j.with);
      const kk = Math.min(p.idx, q) + "|" + Math.max(p.idx, q);
      if (seen.has(kk)) continue;
      seen.add(kk);
      const A = p.box, B = model.P[q].box;
      const pt = j.point || [0, 1, 2].map((d) => (Math.max(A[d], B[d]) + Math.min(A[d + 3], B[d + 3])) / 2);
      joints.push({ a: p.idx, b: q, kind: j.kind, p: r3(pt) });
    }
  }
  return { units: "mm, g; LDraw frame, +Y down", groundY, parts, studs, joints };
}

/** Step 2: run the LP solver on a contacts file. Python with numpy and scipy (>= 1.9, HiGHS) is needed. */
export function solveStrength(contactsFile, outFile, { T = DEFAULT_T, Tj = null, python = process.env.SVA_PYTHON || "python" } = {}) {
  const args = [SOLVER, contactsFile, outFile, "--T", String(T)];
  if (Tj != null) args.push("--Tj", String(Tj));
  const r = spawnSync(python, args, { encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" }, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`${python} failed to start: ${r.error.message} (set SVA_PYTHON or --python)`);
  const res = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, "utf8")) : null;
  if (r.status !== 0 || !res || res.error) throw new Error(`strength solver failed (exit ${r.status}): ${(res && res.error) || r.stderr.trim().split("\n").slice(-3).join(" | ")}`);
  return res;
}

/** The worst parts by utilisation (and every part no distribution can hold) for a report. */
export function summarise(contacts, result, top = 10) {
  const rows = result.partU.map((u, k) => ({ k, part: contacts.parts[k].part, u, slack: result.partSlack[k] }));
  return {
    U: result.U,
    holdsUnderAssumptions: result.holds,
    Tneeded: result.Tneeded,
    unheld: rows.filter((r) => r.slack > 1e-6).map((r) => ({ k: r.k, part: r.part, slack: r.slack })),
    worst: rows.sort((a, b) => b.u - a.u).slice(0, top),
  };
}
