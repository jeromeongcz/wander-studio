# V3 forest acceptance run (V3-E2E-01/02)

Run: `WANDER_ROOT=<empty dir> node scripts/forest-acceptance.mjs <out-dir>` (artwork and motion in `scripts/forest-art.mjs`). Raw results: `V3-FOREST-REPORT.json`.

## What the run did
One ten-second vertical scene, a traveler with a lantern walking a river path at dawn, through the real pipeline and a real file database:
research, script and storyboard approved; **animation direction drafted by Claude Code** (real provider, 1 scene, no repairs), then approved by the person; layered artwork, rig and compiled motion imported and the artwork approved; hair/cape springs (physics); footprints, dust, contact shadow, grass and river reflection (interactions); inspection of motion, framing and rig coverage; **one track (`oak2`) amplified without regenerating artwork**; scene rendered on the CPU; real local narration (FFmpeg flite); footstep sounds placed at the real foot contacts (2.77, 5.07, 7.37, 9.67 s); wind bed; two-pass loudness; captions; final 1080x1920 render; QC job; frame analysis; database reopened.

## Result: 29 of 29 checks passed
- Motion: 58 tracks (limit 80), planted-foot slip 0.645 px, visibility score 1, rig coverage 10/10.
- Correction: new draft revision of the same artwork, artwork approval kept, 0 generation jobs, `oak2` swing 2.65 to 4.36, `oak1` unchanged.
- Scene clip: 360x640 H.264, 150 frames. Final: 1080x1920 H.264 30 fps + AAC, 10.1 s, 2.5 MB.
- QC passed with no findings: -15.9 LUFS, true peak -6.6 dB, mean frame difference 0.645.
- Frames: traveler (red cape colour) moves from x=117 to x=175 of 270; the picture changes every half second (smallest change 4.58).
- Restart: all artifact states and versions, jobs, checkpoints, AI usage and QC records identical after reopening; final file hash unchanged; scene status clean.
- Resources (4 cores, Node 22): 43.7 s wall, 64.8 s CPU (about 1.5 cores), peak 860 MB total, largest process ffmpeg 554 MB.

## Not verified / limits
- Speech is FFmpeg flite (robotic); it proves the audio path, not voice quality. Edge TTS, Piper and Whisper were not used.
- Artwork is hand-authored SVG, not AI-generated art; only the plan was drafted by AI. The provider reports no token counts, so usage is recorded as unavailable.
- Visual quality was judged by looking at frames (stylised, flat). The inspection reports a `collide` warning (knees) and `no-loop`, not errors.
- Footstep and wind sounds are generated noise, not recorded sfx.
- One machine, one run; no repeat-run variance or other-hardware numbers.
- The `e2e-acceptance` suite and the three environment-related test failures are unchanged.
