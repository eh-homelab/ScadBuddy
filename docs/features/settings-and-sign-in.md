# Settings, sign-in and access tokens

## What it does

Settings is grouped into Printers, Printing, Bambuddy, Filament, Shop, Library, Assistant,
Tools & plugins, Access & security and System, each with pages
(`frontend/src/pages/settings/areas.ts` `GROUPS`, `PAGES`): the Bambuddy connection, the filament sync with Bambuddy and its
one-time imports, printers, spools, print defaults, ScadBuddy's own address (System › Server address), the blob store,
fonts and libraries, the git remote, the assistant's credentials and limits, tool access,
payments and storefront mail. Sign-in is ScadBuddy's own OIDC login with a break-glass
code; personal access tokens give scripts and `bambuddy-fs` API access; service
credentials are listed per caller. User guide: [Connecting Bambuddy](../user-guide.md#connecting-bambuddy);
README ["Signing in"](../../README.md#signing-in-4975),
["Authentication on the deployment"](../../README.md#authentication-on-the-deployment-4975).

## How it works

Settings are rows in `settings`, seeded from `SCADBUDDY_*` environment variables;
secrets (API keys, S3 keys, the OIDC client secret) are sealed under the KEK. The auth
mode `off | observe | enforce` decides whether a route without a valid caller is refused
(`backend/scadbuddy/auth/check.py:67-93`); the default is `off`
(`backend/scadbuddy/core/settings.py:386`). Design: the
[backend auth spec](../superpowers/specs/2026-11-01-backend-auth-design.md) and the
[service credentials spec](../superpowers/specs/2026-11-05-service-credentials-without-db-design.md).

Settings › Access & security › Service credentials
(`frontend/src/components/auth/ServiceCredentials.tsx`, #5499) lists each service caller with its
credentials: how each caller proved itself (`proof`), and the pod and machine it was issued to.
"Revoke this pod's credentials" revokes every live credential of one pod
(`DELETE /auth/service-credentials/pods/{pod_uid}`), and "Suspend" and "Resume" stop and restart
one caller (`PUT` and `DELETE /auth/service-callers/{caller}/suspension`); each asks first.

Some settings are stored only: no environment variable seeds them, and no row means the
default. A feature that must read one inside its own transaction reads its `settings` row with
SQL, such as `filament_shopping_auto_add_empty` (`backend/scadbuddy/filament/shopping.py`) and
`filament_auto_add_unknown_rfid` (`backend/scadbuddy/filament/rfid_mode.py`, #7156). Every other
setting is read through the settings store.

Settings has a search field at the top of the tree column (on a phone, in the sheet). It finds each setting that has a
control, in Settings or on another page, by its title, help text, key and place, and each
section and listed control. A result opens its
page and section, then scrolls to the setting's control, focuses it and rings it for two
seconds. Keys with no control in Settings are listed in `coverage.ts` with their reason:
set by the deployment (About lists them), edited on another page (the result opens that
page), or no control. `coverage.test.ts` checks that every documented key is in search or
in one of those lists.

## Code

- Search: `frontend/src/pages/settings/search/` (`index.ts` the index and the match,
  `coverage.ts` the keys with no control here, `SettingsSearch.tsx` the field and the
  highlight).
- UI: `frontend/src/pages/SettingsPage.tsx`, groups and pages `frontend/src/pages/settings/areas.ts` `GROUPS` and `PAGES`,
  sections `frontend/src/pages/settings/sections/*.tsx`.
- Routes: `backend/scadbuddy/api/settings.py:90`, `backend/scadbuddy/api/auth.py:50`,
  `access_tokens.py:25`, `service_credentials.py:27`, `service_token.py:38`,
  `git_remote.py:13`, `store.py:31`.
- Auth: `backend/scadbuddy/auth/` (`gate.py`, `check.py`, `routes.py:22-40`, `oidc.py`,
  `personal_tokens.py`, `service_credentials.py:99-106`, `break_glass.py`, `front_door.py`:
  Pomerium's signed identity as a person signed in, #9444).
- Settings store: `backend/scadbuddy/library/settings_store.py`, `backend/scadbuddy/core/settings.py`.

## Data

- Tables: `settings`, `auth_sessions`, `auth_login_config`, `auth_break_glass_codes`,
  `personal_access_tokens`, `service_credentials`, `service_caller_suspensions`.

## Tests

- Backend: `backend/tests/auth/`, `backend/tests/api/test_auth_*.py`,
  `test_service_token.py`, `backend/tests/test_settings_*.py`.
- e2e: `frontend/e2e/settings.spec.ts`, `settings-search.spec.ts`, `settings-tap-targets.spec.ts`, `real-auth.spec.ts`
  (with the `e2e-stack` auth overlay).

## Limits and known issues

- Enforcing auth on the deployment: [#5199](https://github.com/eh-homelab/ScadBuddy/issues/5199)
  and [#5297](https://github.com/eh-homelab/ScadBuddy/issues/5297); the epic is
  [#4975](https://github.com/eh-homelab/ScadBuddy/issues/4975).
- The KEK only in the CRUD service is
  [#5342](https://github.com/eh-homelab/ScadBuddy/issues/5342).
