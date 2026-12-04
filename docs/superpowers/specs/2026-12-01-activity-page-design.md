# Activity page: one query box, a Grafana time range, and renderers per kind

Approved by the owner on 2026-12-01 (session d3f27052).

## Why

The Activity page is hard to use. Its filters are five rows of chips (Kind, Status,
Started by, Tool, Subject). The chips show raw values (`library:123`, a tool's internal
name), and each row shows only the 10 values with the highest counts, so the set looks
random. The time filter offers three fixed choices. The detail drawer shows little: most
rows store `detail: {}`, so it shows a status and a time, and in Advanced mode it shows
plain JSON.

The owner wants:

- One search box, as on the Spools tab, with IDE-style completion (Ctrl+Space) for every
  field.
- A time range that works like Grafana's.
- A detail popout that renders each kind: a render's preview, a slice's settings and how
  it was made, an order's line item, a library print's file. Thumbnails everywhere, and
  each one links to its asset.
- The Workflow id as the Temporal link, and the trace as a link to Grafana with the query
  filled in, at a URL set in Settings.
- JSON with syntax colours.

## Scope

Change only the Activity page (`pages/ActivityPage.tsx`, `components/activity/`,
`lib/activityQuery.ts`) and what only it uses. The query box component can be reused
later, but no other page moves to it in this work. Out-of-scope work becomes issues
(see "Follow-up issues").

Two backend changes serve only this page:

- `GET /api/v1/activity/facets` takes `until` beside `since`.
- A new setting, `trace_url_template`: a URL with `{trace_id}` in it (for example a
  Grafana Explore URL on the Tempo data source). Empty shows no trace link. Its doc goes in
  `core/setting_docs.py`, as for `temporal_ui_url`.

## Approaches

- **A. One query box with completion (chosen).** A text input of `key:value` tokens plus
  free text, with a completion list on Ctrl+Space or after `key:`. The page declares its
  fields. It is fast to type and matches the Spools search.
- B. A pill builder (Kibana style): pick a field, then a value. Easier to discover, slower
  to use, and unlike the Spools search.
- C. Keep the separate controls and add type-ahead to each. Least work, but it unifies
  nothing and keeps the chip walls.

## The query box

- Grammar: tokens split on white space. `key:value` is a field token. A value with spaces
  is quoted (`subject:"Project “lid”"`). Any other token is free text, sent as `q`.
  A `-` before a field token is not supported in this work.
- Fields, each with a key, a label, how it maps to the URL and the API, and a provider
  of values:
  - `kind:` (several allowed, repeated tokens), `status:` (several), `by:` (principal),
    `tool:` (via tool), `subject:`.
  - When exactly one `kind:` is given, that kind's filterable facets are fields too
    (`printer:`, `slug:`, …), with the facet's `options` as values where it has them.
- Completion: Ctrl+Space (and typing after `key:`) opens a list under the caret. With no
  key typed it lists the keys with their labels; after `key:` it lists that key's values
  that match the typed prefix, each with its label and count from the facets endpoint.
  Arrow keys move, Enter or Tab accepts, Escape closes. A value is shown by its label
  (`subjectLabel`, `principalLabel`, `statusLabel`, the kind's label) and written as its
  value.
- The provider contract is `{ key, label, values(prefix) => Promise<{ value, label,
  detail? }[]> }`, so another source (another session's planned "finder" on a Go core
  route) can serve values later with no UI change.
- The URL keeps the parsed query in the existing keys (`kind`, `status`, `principal`,
  `tool`, `subject`, `q`, `facet.<name>`), so old links keep working. The box text is built
  from the URL; typing updates the URL as it does now (`typing` replaces the history entry).
- "/" focuses the box, as on the other lists.

## The time range (Grafana style)

- A button shows the range ("Last 24 hours", or "Nov 30 10:00 to Dec 1 09:00").
- Its popover has two parts: From and To inputs that take relative times (`now`,
  `now-6h`, `now-7d`, `now/d` for the start of today) or an absolute date and time, with a
  calendar; and a list of quick ranges you can search (Last 5 minutes to Last 90 days,
  Today, Yesterday, This week). Recently used ranges are kept in localStorage.
- Beside it: shift back and shift forward (by the range's width) and zoom out (double the
  width around its centre).
- The URL holds `from` and `to` as typed (`from=now-24h&to=now`). The old `since=24h`
  token is read as `from=now-24h`. The API gets `since` and `until` as absolute times.
  The default is the last 7 days, as the facets endpoint's own default.

## The list

The table keeps its columns and gains a small thumbnail column when a row has an asset
(the same renderer resolves it; a row with no asset shows the kind's icon).

## The detail popout

The asset is the hero. Under it is the lineage: how it came to be, as a row of
thumbnails, each one a link to its asset.

```
Print lid_v3 on H2C                 Failed    [expand] [close]
[ plate 1 thumbnail ]               Printer  H2C
                                    Took     14 m
How it was made
[model] -> [render] -> [slice] -> [print]
Slice: layer 0.2, prime tower on, 3 overrides
Workflow  print-run-4f2...   (link to Temporal)
Trace     4bf9...            (link to Grafana)
> Request   > Result   (highlighted JSON)
```

Renderers, chosen by kind key; each fetches what it needs from existing client calls,
keyed by the row's `subject` and `source_id`:

- `render`, `arrange`: `getJob(source_id)`: the preview views (`/jobs/{id}/views/{view}.png`),
  the colours, the plates; links to the model at its version and to the job's outputs.
- `print_run`: `getPrintRun(source_id)`: plate thumbnails of the sliced library file, the
  printer, the slice settings (`process_overrides`, filament and part settings), the slice
  job, the library file; lineage model or output, slice, print.
- `print_auto_import`: `detail.archive_id`: the archive's thumbnail (`getPrint`), the file
  name, what it matched and why.
- `operation.order_*`: the line item (`order_item:<id>` subject) and its quote plate
  thumbnail where the subject names one.
- `operation.*` whose subject is an output, a library file, an archive or a model: that
  asset's thumbnail and link.
- Every other kind: the generic view (status, who, when, stages, links, parts, JSON).

Each renderer is a component in `components/activity/renderers/` registered by kind key
or prefix; a renderer whose fetch fails falls back to the generic view and says why.

- Workflow: the Workflow id is the Temporal link (`temporalWorkflowUrl`); the separate
  "Temporal UI" row goes. With no Temporal URL it is plain text.
- Trace: the trace id from `traceparent` (its second field), linked through
  `trace_url_template`. With no template it is plain text.
- JSON: the existing highlighter (`components/assistant/JsonView.tsx`, `highlightJson`),
  with copy; an id the page recognizes (job, output, library file, archive) is a link.
- The popout can expand to a wide view (the existing `RecordDrawer`).

## Visual direction

The app's own tokens: Geist, the dark neutral surfaces, the amber accent (`--sb-accent`),
`--sb-ok`, `--sb-warn`, `--sb-focus`. Query tokens and JSON in the app's mono. Sentence
case. The one bold element is the hero asset with its lineage strip; everything else stays
quiet. No card grid of sections.

## Follow-up issues (not in this work)

- Move Orders, Customers, Print history, Storefront and the Filament searches off
  `components/records/FilterBar.tsx` / `FilamentSearchBox` onto the query box.
- Expose an operation's request (order id, item id, archive id) on its activity row, so
  renderers need not guess from `subject`.
- Set `traceparent` on non-render activity rows (operations, print runs, imports, agent).
- Store `detail.stages` and `detail.summary` from a source (the drawer reads them; no
  backend writer sets them).

## Left to the builder

The quick-range list's exact entries, the thumbnail size, the icon per kind, and how the
completion list is positioned under the caret.
