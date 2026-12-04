# Tuning log: DEEPLEE Silk Dual Black/Red on the H2C (manual run of the print-tuning process)

The process under test: `docs/superpowers/specs/2026-11-30-print-tuning-design.md`.
Scores: 0 none, 1 minor, 2 visible, 3 severe. Model: 3DBenchy.

## Profile versions

| Version | Scope | Changes from its parent | Reason |
|---|---|---|---|
| v0 | material | old 3DFP preset, 210 °C, 0.2 mm layers, no overrides | start (print 365) |
| v1 | material + model | preset sb-151 (220 °C), 0.16 mm process, bridge_flow 0.9, elefant_foot_compensation 0.2, outer_wall_speed 50, top_surface_pattern concentric | silk settings analysis (print 366) |
| v2 | material | top_surface_pattern back to the preset's default (monotonicline) | 366 deck rough; 365 deck clean. Run 2f3f99f992394672a084a533c1d7f612, print 367 |
| v3 | model | layer_height 0.08 (from 0.16) | low-slope layer steps on 365-367. Run 0d52619d5d36479394d480fd4fef3812, print 368 |
| v4 | model | from v2: variable layer heights, 0.08 mm at z 8-13 and 37.5-40.5 (low-slope bands), 0.16 mm elsewhere, 354 layers (`Metadata/layer_heights_profile.txt`, library file 1000001886) | v3 cost 1.7x time. Run cd2c1d8c925e4b8d8bc2aeab6e7bc1ad, print 369 |
| v5 | environment | v4 unchanged, printed while AMS-D dried (45 °C) | test the AMS-state lead for the ripples and stern text. Run 2c899b2350474343b57a6c9cf6bb5299; ScadBuddy put it on print 369 as its second run (archive run 366, #9558), called 369b here |

The process `0.16mm High Quality @BBL H2C` already has top_shell_thickness 1.0 and
top_shell_layers 6 (`get_process_values`), so thicker top layers are not a candidate.

## Evaluations

| Defect | 365 (v0) | 366 (v1) | 367 (v2) | 368 (v3) | 369 (v4) | 369b (v5) | Evidence |
|---|---|---|---|---|---|---|---|
| Top surface: deck | 0 | 3 | 0 | 0 | 0 | 0 | 369b photos 104, 106 even; 369 photos 83, 92 even; 366 photos 46, 47, 50: blobs and gaps; 365 photos 21, 23 and 367 photos 53, 56, 59: even lines |
| Low-slope surfaces: gunwale (hull rim) and bridge roof | 2 | 2 | 2 | 1 | 1 | 1 | 369b photos 104, 106, 127: same as 369; 369 photos 95, 97: roof a fine even crosshatch, rim top still textured; 368 photos 68, 70, 82: roof steps finer and even, rim top still textured; 365 photo 28; 366 photos 49, 52; 367 photos 53, 56: ridged, blobby narrow tops (rim, cabin roof, window box) |
| Bottom surface and text | 2 | 0 | 0 | 0 | 0 | 0 | 365 photo 30 blobby; 366 photo 43 and 367 photos 60, 63 sharp |
| Elephant foot | 1 | 0 | 0 | 0 | 0 | 0 | bottom edge |
| Stringing | 1 | 1 | 0 | 2 | 1 | 1 | 369b photo 114: a few strands at the round window; 369 photos 85-87: a few strands; 368 photos 69, 80, 81: many fine strings in the cabin and window box; 365 photo 28; 366 photo 45; none seen in 367 |
| Overhang: window edge | 1 | 1 | 1 | 1 | 1 | 1 | 369b photo 104; 369 photo 88; 368 photo 80; 365 photo 34; 366 photo 46; 367 photos 53, 61: rough arch top edge |
| Ringing: bow | 0 | 1 | 0 | 0 | 0 | 0 | 369b photos 100, 115 smooth; 369 photos 84, 98; 368 photos 72, 74 smooth; 366 photos 41, 44; 367 photos 65, 66 smooth |
| Stern text | 2 | 1 | 1 | 2 | 2 | 2 | 369b photos 124, 125: soft letters, as 369; 369 photo 93: soft letters; 368 photo 78: letters blobby, below the hawsepipe rough; 365 photos 33, 34; 366 photo 45; 367 photo 67 soft letters |
| Cabin wall texture (vertical ripples) | - | - | - | 2 | 1 | 1 | 369b photo 114: fine ripples on the cabin rear wall, as 369; 369 photos 88, 97: finer than 368; 367 photos 54, 59 show none; 368 photos 80, 81: rippled outer walls on the cabin and window box; not seen before |
| Horizontal lines on the cabin | - | - | - | 1 | 1 | 1 | 369b photo 104; 369 photo 97; 368 photos 70, 80, 81: lines at two heights across the pillars |

Metrics: 365 58 min (estimate 50, 86 %), 11.6 g. 366 76 min (estimate 69, 91 %), 12.2 g. 367 77 min, 12.1 g. 368 130 min (estimate 122, 94 %), 11.6 g. 369 90 min (estimate 83, 92 %), 12.0 g. 369b 92 min, 12.0 g.

Environment, AMS-D (spool #119), from ScadBuddy's AMS sensor readings
(`filament_sensor_readings`, sensors `3DP-31B-598 AMS-D humidity` and `temperature`, read 2026-12-01):

| Print | RH during | RH 6 h before | AMS-D temperature during |
|---|---|---|---|
| 365 | 15 % | 15-18 % | 28 °C, about 3 h after a 12 h drying cycle at 44.7 °C |
| 366 | 18-19 % | 13-19 % | 44.5 °C (drying cycle 11-30 13:44 to 12-01 01:43) |
| 367 | 17-18 % | 18-19 % | 44.5 °C (same cycle) |
| 368 | 14-16 % | 16-18 % | 33 to 29 °C, cooling after that cycle |
| 369 | 14 % | 14-18 % | about 28 °C, no drying cycle (cool) |
| 369b | 14-17 % | 14 % | 30 to 45 °C, drying cycle started 2026-12-02 02:33Z (45 °C, 4 h), 6 min before the start (Bambuddy status) |

RH stays 13-19 % in all six prints, so humidity does not separate them. 366, 367 and
369b printed during an AMS-D drying cycle; 365, 368 and 369 did not. In 365-369 the stern
text followed that split (2 when cool, 1 when heated), but 369b, printed during a drying
cycle, scored 2, so the split does not explain it (see Comparison 369 to 369b).

Comparison 365 to 366: confounded (preset with its two cooling keys, temperature, layer
height and four process keys changed). Likely causes: concentric for the deck; elefant_foot 0.2 or 220 °C for the bottom.

Comparison 366 to 367: one change (top_surface_pattern concentric to monotonicline). The
deck went from 3 to 0, so concentric caused the rough deck. Stringing (1 to 0) and bow
ringing (1 to 0) also dropped; one print cannot separate that from noise. The narrow top
surfaces (hull rim, cabin roof, window box) stay at 2 in all three prints, so neither the
top pattern nor the v1 changes cause them.

Comparison 367 to 368: one change (layer_height 0.16 to 0.08). The low-slope surfaces
improved (2 to 1): the roof steps are about half as wide. The print took 1.7 times as long.
Three things got worse: stringing (0 to 2), the stern text (1 to 2), and two new defects on
the cabin walls (ripples, lines). 599 layers give twice the travel moves, which explains the
stringing. The ripples can come from very thin layers on a 0.4 mm High Flow nozzle; this is
not proven. So a global 0.08 mm layer is not the answer for this model.

Comparison 367 to 369: one change (variable layer heights from the mesh, v4). The roof
improved like in v3 (2 to 1): 369 photo 97 against 367 photo 53 shows a fine even crosshatch
in place of wide herringbone steps. Time 77 to 90 min (+17 %, v3 was +70 %). Stringing 0 to 1
and stern text 1 to 2. The cabin wall ripples are also in 369, at 0.16 mm layers, so the thin
layers did not cause them (v3's suspect is wrong). Ripples appear in 368 and 369, not in 367.
Both 368 and 369 printed from a cool AMS-D after a drying cycle; 366 and 367 printed while it
dried. The stern text follows the same split (2 cool, 1 heated). Lead: the spool's state after
the drying cycle, or something else that changed between 367 and 368 (time, nozzle, spool
position). Not proven.

Comparison 369 to 369b: no setting change; only the AMS state (cool against drying). Every
score is the same. The cabin ripples (photo 114) and the soft stern text (photos 124, 125)
are still there with the spool drying at 45 °C. So the AMS-state lead is not supported: the
ripples and the stern text do not follow the spool's state. One print each; the AMS-D
temperature rose from 30 °C during the first layers, so the spool was not fully warm at the
start. The difference from 366 and 367 is still open (the v4 file's variable layers, the
print's time, or the spool position).

## sb-151 against Bambu's silk profiles (2026-11-30)

Source: Bambu Studio `master`, `resources/profiles/BBL/filament/`, each profile resolved
through `inherits` and `include` (`fdm_filament_template_direct_dual_e3d`). sb-151 read
from ScadBuddy (`GET /api/v1/filament/presets/151`, version 2). Only differing keys.

| Key | sb-151 | Bambu PLA Silk | Bambu PLA Silk+ | Generic PLA Silk |
|---|---|---|---|---|
| nozzle_temperature (and initial layer) | 220 | 230 | 230 | 220 |
| nozzle_temperature_range | 200–220 | 190–240 | 190–240 | 190–240 |
| textured / hot plate temp | 50 | 55 | 55 | 55 |
| filament_max_volumetric_speed | 7.5 | 12 | 12 | 7.5 |
| cooling_slowdown_logic | consistent_surface | uniform_cooling | uniform_cooling | uniform_cooling |
| no_slow_down_for_cooling_on_outwalls | 1 | 0 | 0 | 0 |
| slow_down_layer_time | 8 | 6 | 6 | 8 |
| slow_down_min_speed | 20 | 20 | 10 | 20 |
| filament_scarf_gap / height | 15% / 10% | 0% / 5% | 15% / 5% | 15% / 10% |
| hole / counter compensation | Generic's | own (tuned) | Generic's | Generic's |
| filament_density | 1.24 | 1.32 | 1.27 | 1.24 |
| newer keys missing in sb-151 | effect_plate_temp, filament_idle_travel_cooling_enabled, fins_extrude_safe_temp | set | set | set (no fins) |

Same in all four: flow ratio 0.99, retraction 0.4 mm, fans 100 %, Spiral Lift z-hop, wipe.

Findings:

- sb-151 is Generic PLA Silk @BBL H2C 0.4 nozzle with four changes: the two cooling keys
  (from the silk guide, #9092), plate 50 °C, and the range top 220 °C.
- No Bambu silk profile sets `consistent_surface` or `no_slow_down_for_cooling_on_outwalls`.
  Both came in v1, so 365 to 366 changed six things, not four.
- Bambu's own silk runs 230 °C and 12 mm³/s; the DEEPLEE label says 200–220 °C, so 230 °C
  stays out unless a temperature tower shows it helps.

Candidates for later rounds, one per round: plate 55 °C; Bambu's cooling (uniform_cooling,
outer-wall slowdown on) for the hull rim; the newer keys from Generic.

## Learnings (proposed, weak)

- Silk PLA, large flat top: concentric top pattern gives blobs and gaps; monotonicline
  gives even lines. Evidence 365/366 (confounded), 366/367 (one change). Confidence: medium.
- Silk PLA bottom: elefant_foot_compensation 0.2 with 220 °C gives a clean bottom. Evidence
  365/366, confounded.
- Low-slope surfaces (Benchy gunwale and bridge roof) show layer steps at 0.16 mm and 0.2 mm
  with silk PLA. Evidence 365, 366, 367. Cause: the model's slope against the layer height
  (3DBenchy features page). Confidence: medium.
- 0.08 mm layers everywhere on the H2C (0.4 High Flow nozzle) halve the step width on the
  Benchy roof, but take 1.7 times as long, string more and ripple the cabin walls. Evidence
  367/368, one change. Confidence: medium for the time and the steps; low for the cause of
  the ripples.

## Next round (proposed)

3DBenchy's feature list (https://www.3dbenchy.com/features/, read 2026-11-30) names the
gunwale and the bridge roof as low-slope surfaces that "reveal the layer-steps" when
printed flat (the roof slopes 5.5°, https://www.3dbenchy.com/dimensions/). So the ridges on
the hull rim and roof are layer steps, a geometry and layer-height effect, not a cooling or
top-pattern defect. The cooling change first proposed for v3 does not address them.

v3, one change: a thinner layer where the slope is low. Candidates, pick one:

- variable (adaptive) layer height on the Benchy, so the gunwale and roof get thin layers
  and the rest stays 0.16 mm;
- the 0.08 mm process for a reference of how far thin layers go (about twice the time).

Target: low-slope surfaces from 2 to 1. Deck stays 0.

Result (print 368, 0.08 mm everywhere): target met (2 to 1), at 1.7 times the time and
with more stringing and new wall defects. Next, v4, one change from v2: adaptive layer
height (thin layers only where the slope is low, 0.16 mm elsewhere). The stringing in 368
is a separate candidate (retraction or travel), tested after v4.

Result (print 369): v4 keeps v3's gain on the roof at +17 % time. Keep v4 as the model
profile. Next, v5, before any setting change: reprint v4 unchanged while AMS-D dries (or
right after a fresh drying cycle) to test the AMS-state lead for the ripples and stern text.
A setting round on a lead that may be environmental would mix the two causes. Bambu's cooling (uniform_cooling,
outer-wall slowdown on) stays a candidate for a later round, aimed at the window arch.

Result (369b, v5): v4 reprinted while AMS-D dried scores the same as 369. The AMS state does
not explain the ripples or the stern text. Next, a setting round from v4. Candidates, one per
round: Bambu's cooling (uniform_cooling, outer-wall slowdown on) for the walls and the window
arch; retraction or travel for the stringing.
