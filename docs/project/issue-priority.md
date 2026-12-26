# Issue priority

Each open issue on the ScadBuddy board (eh-homelab org project 1) carries one
Priority. Issue intake sets it on a new issue
(`.github/workflows/issue-intake.yml`, step "Put the issue on the project board"); it
never changes a Priority that is already set. The owner agreed these rules on
2026-12-02.

| Priority | What goes there |
|---|---|
| P0 - Critical Path | A bug that stops a print or loses data on prod. The next step of the security order in the root `CLAUDE.md` ("Database access"). |
| P1 - High | A bug in the main print flow: the work of epic #2182, "print a 3D file as easily as a page on an inkjet" (print dialog, slicing, arrange, the prime tower, sending, plate clear). |
| P2 - Medium | Any other user-facing bug or feature (print, filament, templates, library, the assistant, flows), and security work. A pr-feedback issue with a Blocking finding. |
| P3 - Low | ERP: orders, purchasing, inventory, storefront, payments, shipping, quotes, cost centers. Performance work and polish. |
| P4 - Future | Docs, chores, CI, tests, dependency work, a pr-feedback issue titled `(non-blocking)`, and "someday" items. |

Two rules apply on top of the table:

- An epic is a theme, not a work item. Its Priority is the highest a feature
  under it gets: a feature under a P3 epic is P3 at most. A bug is not capped
  by its epic, so a print-flow bug under a P2 epic is still P1.
- When two rows fit, take the higher Priority only if the issue says what
  breaks for a user; otherwise take the lower one.
