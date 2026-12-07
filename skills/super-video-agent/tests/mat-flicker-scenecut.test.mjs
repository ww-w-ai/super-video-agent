import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ffmpeg, spawnImagePipeEncoder, videoEncodeArgs } from "../scripts/lib/ffmpeg.mjs";

// A static, lightly textured "mat" on the left, a busy picture on the right that cuts hard at
// frame CUT (not a multiple of the 1 s keyframe grid). x264's scene-cut detector then inserts an
// I-frame inside the held mat, and the mat's luma steps by one codec step there (for example
// 213 -> 214). Rendering with scene-cut off keeps keyframes on the 1 s grid only.
const W = 160, H = 96, FPS = 30, CUT = 47, FRAMES = 90;
const MAT_W = 40;

function rawFrames() {
  const frames = [];
  for (let n = 0; n < FRAMES; n++) {
    const f = Buffer.alloc(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const o = (y * W + x) * 4;
        let r, g, b;
        if (x < MAT_W) {
          const v = 213 + Math.round(2.4 * Math.sin(x / 5.3) * Math.cos(y / 4.1)); // static texture
          r = g = b = v;
        } else if (n < CUT) {
          r = (x * 7 + y * 3 + n * 11) & 255; g = (x * 5 + n * 3) & 255; b = (y * 9) & 255; // busy
        } else {
          r = (x * 13 + y * 17 + 90) & 255; g = (y * 7 + x * 3 + n * 5) & 255; b = (x * 11) & 255; // a different busy picture
        }
        f[o] = r; f[o + 1] = g; f[o + 2] = b; f[o + 3] = 255;
      }
    }
    frames.push(f);
  }
  return Buffer.concat(frames);
}

async function encode(outPath, opts) {
  const { proc, done } = spawnImagePipeEncoder({ fps: FPS, outPath, width: W, height: H, encoder: "libx264", rgbaSize: { width: W, height: H }, ...opts });
  proc.stdin.end(rawFrames());
  await done;
}

function matMeans(file) {
  // gray frames, mean over the mat region per frame
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-vf", `crop=${MAT_W}:${H}:0:0,format=gray`, "-f", "rawvideo", "-"], { maxBuffer: 1 << 28 });
  const buf = r.stdout, size = MAT_W * H, means = [];
  for (let i = 0; i + size <= buf.length; i += size) {
    let s = 0;
    for (let j = 0; j < size; j++) s += buf[i + j];
    means.push(s / size);
  }
  return means;
}

const maxStep = (m, from, to) => Math.max(...m.slice(from + 1, to).map((v, i) => Math.abs(v - m[from + i])));

function iFrames(file) {
  const r = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pict_type", "-of", "csv=p=0", file], { encoding: "utf8" });
  return r.stdout.trim().split(/\r?\n/).map((l, i) => (l.trim().startsWith("I") ? i : -1)).filter((i) => i >= 0);
}

test("libx264 segment: scene-cut keyframe steps the held mat; sceneCut:false keeps it still and keyframes on the 1 s grid", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sva-mat-"));
  try {
    const before = path.join(dir, "default.mp4");
    const after = path.join(dir, "nosc.mp4");
    await encode(before, { sceneCut: true });
    await encode(after, {});
    const mb = matMeans(before), ma = matMeans(after);
    const ib = iFrames(before), ia = iFrames(after);
    console.log("scene-cut on : I-frames", ib.join(","), "max mat step across the cut", maxStep(mb, CUT - 3, CUT + 3).toFixed(3));
    console.log("scene-cut off: I-frames", ia.join(","), "max mat step across the cut", maxStep(ma, CUT - 3, CUT + 3).toFixed(3));
    assert.ok(ib.includes(CUT), "the old encode puts a scene-cut I-frame at the cut");
    assert.deepEqual(ia, [0, 30, 60], "the new encode keeps keyframes on the 1 s grid only");
    assert.ok(maxStep(ma, CUT - 3, CUT + 3) < maxStep(mb, CUT - 3, CUT + 3), "mat luma steps less at the cut");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scene-cut off is libx264 only: hardware args and other libx264 call sites stay byte-identical", () => {
  assert.deepEqual(videoEncodeArgs({ crf: 18, preset: "medium", encoder: "libx264" }), ["-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p"]);
  assert.deepEqual(videoEncodeArgs({ width: 1920, height: 1080, encoder: "hevc_nvenc" }), ["-c:v", "hevc_nvenc", "-b:v", "4000000", "-tag:v", "hvc1", "-pix_fmt", "yuv420p"]);
});
