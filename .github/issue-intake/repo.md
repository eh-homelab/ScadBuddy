<!-- Yours to edit: what the issue intake agent has to know about this repo. -->

ScadBuddy is a self-hosted OpenSCAD customizer that reproduces MakerWorld's Parametric Model
Maker inside Bambuddy: a Python/FastAPI backend that runs `openscad`, a React 19 + Vite
frontend, `.scad` models, and Go tools. The checkout is here, so use `Read`, `Glob` and `Grep`
when the area of an issue is unclear. The design spec is
`docs/superpowers/specs/2026-09-22-scadbuddy-design.md`, the system map is `docs/architecture/`.

**Labels.** There is no `area:*` family. Use only these: `bug`, `enhancement`,
`documentation`, `question`, `duplicate`, `epic`, `ci`, `docker`, `dependencies`,
`accessibility`, and for the component `renderer` (the OpenSCAD render pipeline), `api` (the
FastAPI backend), `frontend` (the customizer UI), `bambuddy` (the Bambuddy integration),
`deploy` (the deployment in eh-homelab/clusters) and `models` (the example `.scad` models).
Never add `claude-make-follow-up-issues` (it files issues), `needs-human`, `needs-input` or
`must-read-comments-do-not-merge-yet`.

**Epics.** The first ones follow §12 of the design spec: Renderer, API, Customizer UI, Bambuddy
integration, Container & CI, Deployment, Models & acceptance, Docs. Try to match one of the
open epics before you decide that there is no parent.

**Priority.** Follow `docs/project/issue-priority.md`. Read it before you choose, also for a
`pr-feedback` issue, which has rows of its own there.
