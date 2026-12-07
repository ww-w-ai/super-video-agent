# Code follow-ups (documentation reflected; code not yet changed unless marked done)

The rules are in `skills/super-video-agent/references/`; these code changes are still needed.

1. Renderer: render recipe options in the shared brick-film renderer (8x supersample, 2-frame temporal average,
   softer outlines on black parts, no tyre outline), replacing a project-local patch script;
   light mode switch (sun / all-around studio, one per video).
2. Model gate: rolling check (tyres lowest contact with a margin; belt blocks, ripper, blade clear of the
   ground), blade/arm clearance at the drive pose, centre of mass over the wheelbase.
3. Model gate: left/right symmetry check of mirrored parts (windows, doors; position and orientation).
   Known miss: a cab window on one side sat 17 LDU inside for the same orientation.
4. Gates: tag every result with a fresh run stamp (time plus hashes of the files read) and refuse a
   cached/stale PASS in `render.mjs` / `verify.mjs` and in the report.
5. Cover renderer (project-local, not in this repo): one seam look as the only default; remove the legacy
   seam option.
6. Music: a pre-listen gate script (scale, chord clash, stem clash, contour table, seam jumps, similarity number).
7. Finished-subject colour check script: mean RGB of the subject region of a finished still vs the reference
   iteration render, with a tolerance; exit 1 on a miss. Rule is in `references/qa.md`; not written because the
   subject mask (background key) needs a per-film decision.
8. [x] DONE: libx264 segment encodes use `-sc_threshold 0`
   (`spawnImagePipeEncoder`; option `sceneCut: true` restores the old behaviour); test
   `tests/mat-flicker-scenecut.test.mjs`; documented in `references/3d.md`. Applies
   to libx264 only: if the film renders with a hardware encoder (an auto-selected encoder may pick NVENC), the
   scene-cut cause does not apply and the flicker gate stays the check.
