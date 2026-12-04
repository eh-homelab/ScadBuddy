# Print tuning: evaluated prints, versioned tuning profiles and learnings

Status: design, 2026-11-30. Approach A, chosen by the owner on 2026-11-30. Related:
filament profiles (#717, `docs/superpowers/specs/2026-10-13-filament-profiles-design.md`),
remembered choices (#6219), the print dialog's unnamed "own preset" (#9094), devices
(`docs/superpowers/specs/2026-11-27-devices-design.md`).

## Intent

The owner tunes prints by changing only print, slicer, filament and nozzle settings,
never the model. One round is: print, take detailed photos of the whole print, find the
defects, change settings, print again. Each round's analysis is kept.

Tuning happens at several levels: one material, a mix of materials, one model or
template (supports or none), print by layer or by object, and a goal (quality, speed,
cost, strength, balanced). The owner wants custom setting sets and custom analysis
profiles, and evals on real prints.

Two more rules from the owner:

- Each round is compared with the earlier prints, by the data, not from memory.
- ScadBuddy learns from every print, not only from tuning rounds, and offers what it
  learned when it fits a new print.

Results must be captured in a repeatable way. Free-hand phone photos are hard to compare,
so the phone uses its gyroscope and other sensors to put each photo at the same position.
Later, other sensors (depth, radar, sonar, a turntable) can add detail.

Worked example (2026-11-30): Benchy prints 365 and 366 on the H2C, DEEPLEE Silk Dual
Black/Red. 366 changed the preset (sb-151), the nozzle temperature (210 to 220 °C), the
layer height (0.2 to 0.16 mm) and four process keys at once. The deck got worse and the
bottom got better, but with four changes no single cause could be proven. This design
makes that comparison automatic and warns about the confound.

## Goals

- G1 **Evaluation.** Every print can get an evaluation: a score per defect kind, where
  each defect is, the photos, the metrics, and notes. The assistant or a person writes it.
- G2 **Comparison.** An evaluation shows the earlier evaluated prints of the same model
  and material: the difference in resolved settings, in scores and in metrics, and the
  photos side by side by pose. It warns when more than one setting changed.
- G3 **Tuning profiles in layers.** A tuning profile is a named, versioned set of setting
  changes for one scope: material, material mix, model or template, or goal. At slice
  time the layers resolve in a fixed order into one set of settings. The print dialog
  shows the resolved value of each changed key and the layer that set it.
- G4 **Rounds.** From an evaluation, the assistant proposes the next version of a
  profile, by default with one setting changed. The owner approves it, then prints it from
  the print dialog. Nothing prints by itself.
- G5 **Learnings.** A learning is a claim with a scope, a setting change, evidence (the
  evaluations) and a confidence. Learnings come from every evaluated print. The print
  dialog offers a learning when the print matches its scope and its confidence is high
  enough, as filament profiles are offered today.
- G6 **Repeatable capture.** The phone app takes a capture set: photos at fixed poses
  around the print, guided by the phone's sensors and a printed marker base, each photo
  stored with its pose.
- G7 **Proven in the UI.** Each part is checked through the UI with Playwright: e2e
  specs on the mocks, and a live run on prod with the Playwright MCP.

## Non-goals

- Changing the model. Tuning changes settings only.
- Automatic printing of a round. A later setting may allow it; not in this design.
- A statistical model of setting effects (approach B). It can use this data later.
- Radar, sonar, depth and turntable capture. The capture design leaves room for them
  (capture sources), but builds only the phone.

## Anti-goals

- A learning or a profile applied silently. Each one is offered with its reason and
  evidence, as #717 requires.
- An allowlist of setting keys or a named field per setting (decision on #2998). A
  profile holds any Bambu Studio key through the generic channels.
- A second event table, socket or attachment store. Photos are blobs and print
  attachments; device calls use the devices link.
- A confident claim from a confounded comparison. When more than one setting changed,
  the comparison says so, and a learning from it stays weak.

## Constraints

- New routes and workers are in Go (`tools/go/core`); data is in Postgres through the
  CRUD service; bytes are blobs through the blob API (repo `CLAUDE.md`).
- Process changes go through `process_overrides`; filament changes go through the native
  slicer's filament channel (`SlicePlan.filament_overrides`), as in the filament profiles
  spec §2 and §5.
- Every new print option is a remembered choice with a toggle (#6219).
- The devices spec lists "no other phone sensor" as a non-goal. The owner asked for the
  phone's sensors on 2026-11-30 for capture alignment. That non-goal changes for
  `capture.guided` only (below).

## Approaches

- **A. Versioned tuning profiles plus a store of evaluations and learnings** (chosen).
  It extends #717's offered changes. Evaluations give the evidence; learnings link to it;
  the print dialog offers both through the offer UI it has.
- **B. A statistical model of each setting's effect from all prints.** Needs many prints
  that change one setting at a time; two Benchys exist. Later, on A's data.
- **C. A Bambu Studio preset copy per round** (sb-151 v2, v3 …). Simple, but no evidence,
  no layers, no cross-print learning, and presets multiply.

## Design

### Tuning profiles and layers (G3)

A **tuning profile** has a name, a scope, a description and versions. A **version** is
immutable. It holds:

- `process_overrides` (any process key),
- `filament_settings` (any filament key; native slicer only, as #2799),
- `options`: the print dialog choices that are not slicer keys (supports, prime tower,
  print sequence by layer or by object, calibrations), in the shapes the print request
  uses,
- the parent version, and the reason for the change (free text, plus the evaluation or
  learning that caused it).

Scopes:

| Layer | Scope | Matches when |
|---|---|---|
| 1 | material | a slot's spool matches: filament type id, or material family plus finish (silk, matte, CF …) |
| 2 | material mix | the plan's set of materials matches the profile's set |
| 3 | model | the library file, or the template (slug), or the source file's hash |
| 4 | goal | the owner picks it in the dialog (quality, speed, cost, strength, balanced, or a custom one) |
| 5 | print | the edits the owner makes in the dialog |

Resolution: start from the printer, process and filament presets. Apply layers in table
order; a later layer wins for the same key. Material and filament keys apply per slot.
Two profiles in the same layer that set the same key with different values are a Check
the owner must resolve before slicing; the dialog never picks one silently.

**On by default, never silent.** A profile the owner made or accepted is on by default in
the dialog when it matches, named with its version, with a toggle. A built-in profile
(#717's Silk PLA) and a learning are offered and stay off until the owner turns them on,
as #717 does today. The remembered choices of #6219 stay what they are: the dialog's memory
of layer 5 edits per library file.

**Base presets.** A version may also set base presets: the process preset, and the filament
preset of a matching slot (a material profile that picks sb-151 for DEEPLEE Silk). This
takes over the filament type's per-nozzle preset mapping (`filament_type_set_presets`) as
the material layer's preset choice. A preset change counts as a changed key in comparison
and in the confound warning.

**Per-extruder keys on mixed prints.** Many process keys on the H2C hold one entry per
extruder variant (filament profiles spec §2). A material-scope value for such a key goes
only to the entries of the extruder that prints that slot. A plate-wide key (one value for
the plate) that two material profiles set to different values is a Check. The Check offers
"pick one for this mix", and the choice is saved as a material-mix (layer 2) profile, so the
same mix does not ask again.

A profile has a **current version** (the owner's choice) and may have a **proven** mark
on a version (set by the owner, or offered when an evaluation passes the goal's analysis
profile). The dialog picks the current version of each matching profile and names it,
which closes #9094's gap ("The spool's own preset" names nothing).

Filament profiles (#717) become material-scope tuning profiles. The built-in Silk PLA
profile is migrated as one, with its sources kept.

Each print records the **resolved snapshot**: every key the layers changed, with its
value and the layer and version that set it, plus the base presets. Comparison and
learnings read this snapshot, never a guess from the current profiles.

The full effective settings of a print come from its sliced file
(`Metadata/project_settings.config` in the sliced 3MF, which every native run keeps). The
snapshot adds only the source of each changed key. A print sliced before this design (365,
366) has the sliced file and no snapshot: its comparison uses the sliced file's settings
with the source shown as "unknown". So there is one source of truth for values.

**Where it runs.** The resolver is a Go route in `tools/go/core` (new backend work is in
Go). The print path calls it at plan time with the plan's printer, slots, spools, model and
goal, and sends the result through the channels it uses today (`process_overrides`,
`filament_overrides`, the presets). The print path itself does not move in this design.

### Evaluation (G1)

An evaluation belongs to one print (archive id). It holds:

- the analysis profile used (below),
- per defect kind: a score 0 (none) to 3 (severe), the photos that show it, an optional
  region on the model, and a note,
- metrics: time against the estimate, grams, and measured sizes (optional, typed in),
- conditions: the spool and its last dry time, the K value, the nozzle, the plate, the
  firmware, and the room temperature when a sensor gives it,
- who wrote it (the assistant or a person) and when. A person may edit the assistant's
  scores; both values are kept.

Defect kinds are a list in code with an id, a name and what the slicer can change for it:
stringing, top surface, bottom surface, first layer, elephant foot, overhang, bridging,
seam, ringing, layer shift, under-extrusion, over-extrusion, warping, support marks,
colour bleed, other. An **analysis profile** picks the kinds that count, their weights,
the capture plan (poses) and the goal. Built-in analysis profiles: quality, speed, cost,
strength, balanced. The owner can make custom ones.

The assistant writes an evaluation from the photos through new MCP tools; the print page
shows it and lets a person change it.

**When it runs.** An evaluation starts by itself: a light one at the end of every print,
from the printer's finish photo, the timelapse frames and the outcome; and a full one when
a capture set or new photos arrive. Each is a background assistant turn, one per trigger.
Both triggers are settings (on by default) so the owner can limit the cost. A person can
also start one from the print page.

### Comparison (G2)

For an evaluation, the **baseline** is the newest earlier evaluated print with the same
model (layer 3 match) and the same materials. The owner can pick another one. The
comparison shows:

- the difference of the two resolved snapshots, key by key, with the layer of each,
- score per defect kind, before and after, and the metrics,
- the photos, paired by pose when both capture sets have poses,
- a **confound warning** when more than one key changed. The worked example has four.

A model-independent comparison (two different models, same material) is allowed but
marked: geometry differs, so only shared defect kinds are compared.

### Rounds (G4)

From an evaluation, the assistant proposes the next version of the profile that most
likely owns the defect (top surface on silk: material profile; supports: model profile).
The proposal changes one key by default and says why. The owner can change it, then
approves it. Approval makes the new version current and opens the print dialog with it.
The next print's evaluation compares against this one by default, so the rounds form a
chain on the profile's page.

### Learnings (G5)

A learning has:

- a claim in words,
- a scope: material family and finish, material mix, nozzle size and flow, printer
  model, and geometry features,
- a change: keys and values,
- evidence: links to evaluations, each marked controlled (only this change differed) or
  confounded,
- a confidence, computed from the evidence: controlled evidence counts more; evidence
  against it lowers it,
- a state: proposed, accepted, retired. Only the owner accepts or retires one.

**Geometry features** come from the sliced file, not from guesses: the G-code's feature
type comments give the extrusion length per feature (top surface, bridge, overhang,
support, internal solid …). A learning about top surfaces matches a print whose top
surface share is above a threshold. The builder picks the thresholds.

The print dialog offers an accepted learning when the print matches its scope and its
confidence is at or above a setting (default: at least one controlled piece of evidence).
It shows the change, the claim and links to the evidence, and the owner turns it on or
off like a filament profile today. An accepted learning can also be folded into a
profile as a new version.

Learnings come from every evaluated print: tuning rounds, normal prints, order prints and
failed prints (a failure reason is evidence).

### Repeatable capture (G6)

A **capture set** is the photos of one print taken for one capture plan. A **capture
plan** lists poses: azimuth, elevation and distance around the print, plus close-ups
(bottom, deck, a named region). Each photo is a print attachment (the existing
`print_attachments`, blob bytes) with its pose: the planned pose, and the measured pose.

How a photo gets a repeatable pose: **the print turns, the phone stays still** (the
owner's idea, 2026-11-30).

1. **A printed capture rig.** ScadBuddy ships templates the owner prints once:
   - a **turntable**: a plate on a bearing or a printed pivot, with detents at fixed
     angle steps, and fiducial markers (ArUco) around its edge;
   - a **phone stand** at a fixed distance from the turntable's centre, with set tilt
     positions (for example a low, a middle and a high elevation).
   The print stands in the middle of the turntable. The owner turns it by hand from
   detent to detent.
2. **Markers measure the pose.** Marker detection in each frame gives the camera's
   position and angle relative to the turntable (a pose solve), so the turntable angle
   and the stand position are measured, not assumed.
3. **The phone's sensors** (rotation vector: gyroscope, accelerometer, magnetometer)
   check the stand's tilt, and that the phone did not move between photos.
4. **Auto shutter.** The app takes a photo each time the markers show the turntable at
   the next planned angle and the image is still, then asks for the next turn. At the
   end of an elevation it asks for the next stand position; for the bottom it asks the
   owner to lay the print on its side or top.
5. **An overlay.** The app shows the model's outline from the planned pose (from the
   preview GLB) so the print is placed the same way round each time.

A **motorised turntable** (a stepper and a small controller) is a later device with a
`turntable.rotate` capability: the phone or a fixed camera then takes the whole set
with no hands. The rig's geometry and marker layout stay the same, so capture sets
from the manual and the motorised turntable compare directly.

Without the rig, a free-hand capture still works: the phone's sensors and the markers on
a flat printed base guide the poses, with a looser tolerance.

Photos uploaded by hand still work; they are marked "no pose" and pair by best guess.

The printer's own finish photo and the timelapse frames have a fixed pose already. They
are added to every capture set automatically. The timelapse also shows the layer where a
defect started.

Device capability: `capture.guided` (tier read). Arguments: the capture plan and the
model's GLB url. Result: `{capture_set_id}`, with each photo uploaded as a blob, as
`camera.capture` does. This is the devices spec's capability table, extended.

**Capture sources** are an interface: a source gives typed outputs (image with pose,
depth map, point cloud) for a capture plan. The phone is the one built now. Later sources
(a fixed camera with a printed turntable, a phone depth sensor, a structured-light or
laser scanner, radar or sonar) add outputs without a change to evaluations. Before one is
chosen, measure its resolution against the defects: layer defects are 0.05–0.2 mm.

### Surfaces

- **Print page:** an Evaluate tab (scores, photos by pose, the comparison, "propose next
  round").
- **Tuning page:** profiles by scope; a profile's versions as a chain of rounds, each with
  its print, scores and the change.
- **Learnings page:** claims, scope, confidence, evidence; accept and retire.
- **Print dialog:** the matching profiles per layer with the version named; the resolved
  value and source of each changed key; offered learnings; same-layer conflicts as a Check.
- **Phone app:** guided capture.
- **MCP tools** for the assistant: evaluation read and write, comparison, profile and
  version read and propose, learning read and propose, capture set read.

### Verification (G7)

Each phase has Playwright e2e specs on the mocks (`frontend/e2e/`), and a live run on prod
with the Playwright MCP before it is called done: evaluate a real print, compare it, make a
round, see the dialog name the version and the source of each key. The phone capture is
checked on the phone (app `CLAUDE.md`, "Phone checks") and its result read in the UI with
Playwright.

### Phases

1. Evaluation and comparison on existing prints and photos (G1, G2), with the defect kinds
   and analysis profiles. Benchy 365 and 366 are the first data.
2. Tuning profiles in layers and the resolved snapshot (G3); the dialog shows sources;
   #717's profiles migrate; #9094 is closed by it.
3. Rounds (G4).
4. Learnings (G5) with geometry features from the sliced file.
5. Guided capture in the phone app, with the printed turntable and phone stand
   templates (G6).
6. The motorised turntable, then other capture sources, when the owner picks one.

## Calls the assistant made (the owner may change them)

- Rounds are proposed and approved; nothing prints by itself.
- The owner's own profiles are on by default and named; built-ins and learnings are off
  until turned on.
- A version may set base presets, and takes over the filament type's preset mapping.
- Per-extruder keys go to the slot's extruder; a plate-wide conflict is a Check whose
  answer becomes a material-mix profile.
- Values come from the sliced file; the snapshot adds sources. The resolver is a Go route.
- Every finished print gets a light evaluation by itself, and a full one when photos
  arrive; both triggers are settings, on by default.
- Layer order: material, material mix, model, goal, print; later wins.
- Same-layer conflicts block the slice as a Check.
- Defect scores are 0–3.
- The baseline is the newest earlier evaluated print with the same model and materials.
- Geometry features come from the sliced G-code's feature types.
- Capture repeatability rests on a printed turntable with detents and markers, and a
  fixed phone stand; the markers measure the pose, the phone's sensors check the stand.
  Manual turning first; the motorised turntable later.
- #717 filament profiles become material-scope tuning profiles.

## Left to the builder

- Table shapes, route names and MCP tool names.
- The confidence formula and the feature-share thresholds.
- The ArUco dictionary, the turntable's size and detent step, the stand's distances and
  tilts, and the pose tolerance.
- How the assistant's analysis prompt is built from an analysis profile.
