// Thick-first pass (EV-80): three stacked plates on one footprint -> one real brick. Then the long-part pass (EV-78,
// references/assembly.md "Arches, overhangs and strength"): finds runs of plain bricks, plates or tiles of the
// same kind, width, colour and course lying end to end on one line, and the fewest longer real parts (from the parts
// library) that cover each run, without lining new seams up with seams in the course above or below. Read-only unless
// the caller writes the merged placements. The order gate and the strength check run again on any merged model.
import fs from "node:fs";
import path from "node:path";
import { openLibrary, flattenPart, partTitle, boundsOf, transformBounds } from "./ldraw.mjs";

/** Only these plain titles take part: "Brick  1 x  4", "Plate  2 x  6", "Tile  1 x  8" (no "with", no slopes or curves). */
const PLAIN = /^(Brick|Plate|Tile)\s+(\d+)\s+x\s+(\d+)\s*$/i;
export const BODY = { brick: 24, plate: 8, tile: 8 };
const EPS = 0.01;

export function plainOf(title) {
  const m = String(title || "").trim().match(PLAIN);
  if (!m) return null;
  const a = Number(m[2]), b = Number(m[3]);
  return { kind: m[1].toLowerCase(), w: Math.min(a, b), l: Math.max(a, b) };
}

function firstLine(file) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(256);
    const n = fs.readSync(fd, buf, 0, 256, 0);
    return buf.toString("utf8", 0, n).split(/\r?\n/)[0].replace(/^﻿/, "");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The plain parts the library has: one id per (kind, width, length), preferring a purely numeric id, then the shortest.
 * @param {string} libraryDir
 * @param {{only?: Set<string>|null}} [o] restrict to these part ids (e.g. the parts that exist in the wanted colours)
 */
export function catalogueOf(libraryDir, { only = null } = {}) {
  const dir = path.join(libraryDir, "parts");
  const best = new Map();
  for (const f of fs.readdirSync(dir)) {
    if (!/\.dat$/i.test(f)) continue;
    const id = f.replace(/\.dat$/i, "");
    if (only && !only.has(id)) continue;
    const title = firstLine(path.join(dir, f)).replace(/^0\s*/, "");
    const k = plainOf(title);
    if (!k) continue;
    const key = `${k.kind}|${k.w}|${k.l}`;
    const score = (x) => (/^\d+$/.test(x) ? 0 : 1) * 1000 + x.length;
    const cur = best.get(key);
    if (!cur || score(id) < score(cur.id)) best.set(key, { id, title, ...k });
  }
  return [...best.values()];
}

const near = (a, b) => Math.abs(a - b) < EPS;
const isUnit = (v) => near(v, 0) || near(Math.abs(v), 1);

/**
 * @param {{libraryDir:string, placements:{part:string, m:number[], color:any, src?:object}[], keep?:RegExp|null,
 *          only?:Set<string>|null, maxLength?:number}} a
 *   keep: placements whose part id or src.g (group) matches are never merged (a deliberate stone or colour pattern)
 * @returns {{runs:object[], before:number, after:number, replaced:number, byNew:object, merged:object[]}}
 */
export function longParts({ libraryDir, placements, keep = null, only = null, maxLength = Infinity }) {
  const lib = openLibrary(libraryDir);
  const cat = catalogueOf(libraryDir, { only });
  const lengths = new Map(); // kind|w -> [{l, id}]
  for (const c of cat) {
    const k = `${c.kind}|${c.w}`;
    if (!lengths.has(k)) lengths.set(k, []);
    lengths.get(k).push(c);
  }
  const info = new Map();
  const partInfo = (id) => {
    if (info.has(id)) return info.get(id);
    let v = null;
    try {
      const file = `${id}.dat`;
      const k = plainOf(partTitle(lib, file));
      if (k) {
        const flat = flattenPart(lib, file);
        const tris = [];
        for (const arr of flat.tris.values()) for (const x of arr) tris.push(x);
        v = { ...k, bounds: boundsOf([tris]) };
      }
    } catch {
      v = null;
    }
    info.set(id, v);
    return v;
  };
  // every plain, upright, grid-turned placement as a piece
  const pieces = [];
  placements.forEach((pl, idx) => {
    const k = partInfo(pl.part);
    if (!k) return;
    const m = pl.m;
    if (!(near(m[4], 0) && near(m[5], 1) && near(m[6], 0) && near(m[1], 0) && near(m[9], 0))) return; // turned off upright
    if (![m[0], m[2], m[8], m[10]].every(isUnit)) return; // not on the stud grid's 90-degree turns
    const box = transformBounds(m, k.bounds);
    const ex = (box[3] - box[0]) / 20, ez = (box[5] - box[2]) / 20;
    const kept = keep && (keep.test(pl.part) || (pl.src && typeof pl.src.g === "string" && keep.test(pl.src.g)));
    pieces.push({ idx, kind: k.kind, w: k.w, l: k.l, color: String(pl.color), top: m[7], bottom: m[7] + BODY[k.kind], box, ex, ez, kept, alive: true });
  });
  // seam index: pieces by their top and bottom y (a course touches the one above at its top)
  const byTop = new Map(), byBottom = new Map();
  const add = (map, y, p) => {
    const kk = Math.round(y * 100);
    if (!map.has(kk)) map.set(kk, []);
    map.get(kk).push(p);
  };
  const index = (p) => {
    add(byTop, p.top, p);
    add(byBottom, p.bottom, p);
  };
  pieces.forEach(index);
  /** Seam positions along `axis` from the courses touching [top, bottom], over the cross range. */
  const seamsNear = (axis, top, bottom, c0, c1, a0, a1) => {
    const out = new Set();
    const ai = axis === "x" ? 0 : 2, ci = axis === "x" ? 2 : 0;
    for (const p of [...(byBottom.get(Math.round(top * 100)) || []), ...(byTop.get(Math.round(bottom * 100)) || [])]) {
      if (!p.alive) continue;
      if (p.box[ci + 3] <= c0 + EPS || p.box[ci] >= c1 - EPS) continue;
      for (const e of [p.box[ai], p.box[ai + 3]]) if (e > a0 + EPS && e < a1 - EPS) out.add(Math.round(e * 100));
    }
    return out;
  };
  const runs = [];
  const merged = [];
  const removed = new Set();
  /** A part placed with its long side on `axis`, its footprint centred on (wx, wz), its top at `top`. */
  const placeAt = (id, axis, wx, wz, top) => {
    const b = partInfo(id).bounds;
    const localLongX = b[3] - b[0] >= b[5] - b[2];
    const turn = (axis === "x") !== localLongX; // turn 90 degrees about Y when the part's long side is on the other axis
    const R = turn ? [0, 0, 1, 0, 1, 0, -1, 0, 0] : [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const lc = [(b[0] + b[3]) / 2, (b[2] + b[5]) / 2];
    const rc = [R[0] * lc[0] + R[2] * lc[1], R[6] * lc[0] + R[8] * lc[1]];
    const m = [R[0], R[1], R[2], round6(wx - rc[0]), R[3], R[4], R[5], top, R[6], R[7], R[8], round6(wz - rc[1])];
    return { part: id, m, box: transformBounds(m, b) };
  };
  // Thick first (EV-80): three plates stacked on one footprint (same size, colour, orientation) are one brick's height;
  // a real brick of that size replaces them. A taller stack gives one brick per three plates, from the top down.
  const stacks = [];
  {
    const cols = new Map();
    for (const p of pieces) {
      if (!p.alive || p.kept || p.kind !== "plate") continue;
      const orient = Math.abs(p.ex - p.ez) < 0.05 ? "sq" : p.ex > p.ez ? "x" : "z";
      const cx = (p.box[0] + p.box[3]) / 2, cz = (p.box[2] + p.box[5]) / 2;
      const k = `${p.w}|${p.l}|${p.color}|${orient}|${Math.round(cx * 100)}|${Math.round(cz * 100)}`;
      if (!cols.has(k)) cols.set(k, []);
      cols.get(k).push(p);
    }
    for (const col of cols.values()) {
      if (col.length < 3) continue;
      const brick = (lengths.get(`brick|${col[0].w}`) || []).find((c) => c.l === col[0].l);
      if (!brick) continue;
      col.sort((a, b) => a.top - b.top); // LDraw -Y is up: the highest plate first
      for (let i = 0; i + 2 < col.length; ) {
        const [a, b, c] = [col[i], col[i + 1], col[i + 2]];
        if (!(near(b.top, a.bottom) && near(c.top, b.bottom))) {
          i++;
          continue;
        }
        const axis = a.ex >= a.ez ? "x" : "z";
        const nw = placeAt(brick.id, axis, (a.box[0] + a.box[3]) / 2, (a.box[2] + a.box[5]) / 2, a.top);
        for (const p of [a, b, c]) {
          p.alive = false;
          removed.add(p.idx);
        }
        const entry = { at: Math.min(a.idx, b.idx, c.idx), from: [a.idx, b.idx, c.idx], parts: [{ part: nw.part, m: nw.m }], kind: "stack" };
        merged.push(entry);
        stacks.push({ part: brick.id, color: a.color, top: a.top, centre: [round6((a.box[0] + a.box[3]) / 2), round6((a.box[2] + a.box[5]) / 2)], plates: [a, b, c].map((p) => placements[p.idx].part), entry });
        const np = { idx: -1, stack: entry, kind: "brick", w: a.w, l: a.l, color: a.color, top: a.top, bottom: a.top + BODY.brick, box: nw.box, ex: a.ex, ez: a.ez, kept: false, alive: true };
        pieces.push(np);
        index(np);
        i += 3;
      }
    }
  }
  for (const axis of ["x", "z"]) {
    const ai = axis === "x" ? 0 : 2, ci = axis === "x" ? 2 : 0;
    const groups = new Map();
    for (const p of pieces) {
      if (!p.alive || p.kept) continue;
      const along = axis === "x" ? p.ex : p.ez, across = axis === "x" ? p.ez : p.ex;
      if (Math.abs(across - p.w) > 0.05 || Math.abs(along - p.l) > 0.05) continue; // its long side is not on this axis
      const cross = (p.box[ci] + p.box[ci + 3]) / 2;
      const g = `${p.kind}|${p.w}|${p.color}|${Math.round(p.top * 100)}|${Math.round(cross * 100)}`;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(p);
    }
    for (const list of groups.values()) {
      list.sort((a, b) => a.box[ai] - b.box[ai]);
      let run = [list[0]];
      const flush = () => {
        if (run.length >= 2) tryRun(run, axis);
        run = [];
      };
      for (let i = 1; i < list.length; i++) {
        if (near(list[i].box[ai], run[run.length - 1].box[ai + 3])) run.push(list[i]);
        else {
          flush();
          run = [list[i]];
        }
      }
      flush();
    }
  }

  function tryRun(run, axis) {
    const ai = axis === "x" ? 0 : 2, ci = axis === "x" ? 2 : 0;
    const p0 = run[0];
    const opts = (lengths.get(`${p0.kind}|${p0.w}`) || []).filter((c) => c.l <= maxLength || c.l === 1);
    if (!opts.length) return;
    const a0 = p0.box[ai], a1 = run[run.length - 1].box[ai + 3];
    const S = Math.round((a1 - a0) / 20);
    const seams = seamsNear(axis, p0.top, p0.bottom, p0.box[ci], p0.box[ci + 3], a0, a1);
    const hit = (studPos) => seams.has(Math.round((a0 + 20 * studPos) * 100));
    let pos = 0, oldHits = 0;
    for (const p of run.slice(0, -1)) {
      pos += Math.round((p.box[ai + 3] - p.box[ai]) / 20);
      if (hit(pos)) oldHits++;
    }
    // fewest seams lined up with the neighbours first, then fewest parts (lexicographic DP over stud positions)
    const best = new Array(S + 1).fill(null);
    best[0] = { h: 0, n: 0, prev: -1, c: null };
    for (let s = 1; s <= S; s++)
      for (const c of opts) {
        const q = s - c.l;
        if (q < 0 || !best[q]) continue;
        const h = best[q].h + (q > 0 && hit(q) ? 1 : 0), n = best[q].n + 1;
        const cur = best[s];
        if (!cur || h < cur.h || (h === cur.h && n < cur.n)) best[s] = { h, n, prev: q, c };
      }
    const end = best[S];
    if (!end || end.n >= run.length || end.h > oldHits) return;
    const segs = [];
    for (let s = S; s > 0; s = best[s].prev) segs.unshift({ from: best[s].prev, c: best[s].c });
    const cross = (p0.box[ci] + p0.box[ci + 3]) / 2;
    const news = segs.map(({ from, c }) => {
      const along = a0 + 20 * (from + c.l / 2);
      return { ...placeAt(c.id, axis, axis === "x" ? along : cross, axis === "x" ? cross : along, p0.top), l: c.l };
    });
    for (const p of run) {
      p.alive = false;
      if (p.stack) p.stack.dropped = true; // a brick made from a plate stack: its plates go into this run instead
      else removed.add(p.idx);
    }
    for (const nw of news) {
      const np = { idx: -1, kind: p0.kind, w: p0.w, l: nw.l, color: p0.color, top: p0.top, bottom: p0.bottom, box: nw.box, kept: true, alive: true };
      index(np);
    }
    const from = run.flatMap((p) => (p.stack ? p.stack.from : [p.idx]));
    merged.push({ at: Math.min(...from), from, parts: news.map(({ part, m }) => ({ part, m })), kind: "run" });
    runs.push({ axis, kind: p0.kind, w: p0.w, color: p0.color, top: p0.top, studs: S, before: run.map((p) => (p.stack ? `${p.stack.parts[0].part} (from 3 plates)` : placements[p.idx].part)), after: news.map((n) => n.part), seamsLinedUp: { before: oldHits, after: end.h } });
  }

  const live = merged.filter((g) => !g.dropped);
  const byNew = {};
  for (const g of live) for (const p of g.parts) byNew[`${p.part} colour ${placements[g.at].color}`] = (byNew[`${p.part} colour ${placements[g.at].color}`] || 0) + 1;
  const replaced = removed.size;
  const added = live.reduce((s, g) => s + g.parts.length, 0);
  const stackRows = stacks.map(({ entry, ...s }) => ({ ...s, thenInRun: !!entry.dropped }));
  return {
    candidates: pieces.filter((p) => p.idx >= 0).length,
    stacks: stackRows,
    platesToBricks: stacks.length * 3,
    runs,
    before: placements.length,
    after: placements.length - replaced + added,
    replaced,
    added,
    byNew,
    merged: live,
  };
}

const round6 = (v) => Math.round(v * 1e6) / 1e6;

/**
 * The merged placement list in the input's order: each merged run's new parts take the place of its first piece; the
 * other pieces of the run are dropped. Fields of the first piece (colour, group) are kept; `box` is dropped.
 */
export function mergedItems(placements, merged) {
  const at = new Map(merged.map((g) => [g.at, g]));
  const gone = new Set(merged.flatMap((g) => g.from));
  const out = [];
  placements.forEach((pl, idx) => {
    if (at.has(idx)) {
      for (const p of at.get(idx).parts) {
        const src = { ...(pl.src || { col: pl.color }) };
        delete src.box;
        out.push({ ...src, part: p.part, m: p.m, merged: true });
      }
    } else if (!gone.has(idx)) out.push(pl.src ? pl.src : { part: pl.part, col: pl.color, m: pl.m });
  });
  return out;
}
