import { useState, type ReactNode } from 'react'
import { ApiError } from '../../../api/client'
import { importBambuddyPresets, importBambuddySpools, type PresetImport, type PullReport } from '../../../api/filament'
import { AppLink } from '../../../components/AppLink'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { pageHref } from '../areas'
import { FieldRow, Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'bambuddy-imports'
export const group: GroupId = 'bambuddy'
export const page = 'imports'
export const title = 'Imports'
export const order = 10
/** The imports hold no setting key; search lists their buttons. */
export const entries = [
  {
    title: 'Import spools from Bambuddy now',
    help: "Pulls Bambuddy's spools, archived ones too, into ScadBuddy's own once, whatever the spools direction says.",
  },
  {
    title: 'Import presets from Bambuddy now',
    help: "Copies Bambuddy's filament presets into ScadBuddy's own once, whatever the presets direction says.",
  },
] as const

const LINK = 'underline underline-offset-2 hover:text-foreground'

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** #7244 — what the presets import found, in a sentence. */
function importLine(done: PresetImport): string {
  const unresolved = done.unresolved ?? 0
  if (done.adopted === 0 && done.updated === 0 && unresolved === 0)
    return "Nothing to import: no spool or type names a Bambuddy preset, and none taken from Bambuddy changed since."
  const parts = [
    done.adopted > 0 && `${plural(done.adopted, 'new preset', 'new presets')} from Bambuddy`,
    done.updated > 0 && `${plural(done.updated, 'preset', 'presets')} updated to Bambuddy's version`,
  ].filter(Boolean)
  const imported = parts.length > 0 ? `Imported: ${parts.join(', ')}.` : 'Nothing imported.'
  if (unresolved === 0) return imported
  const one = unresolved === 1
  return (
    `${imported} ${plural(unresolved, 'Bambuddy preset', 'Bambuddy presets')} that spools or types name could not be imported: ` +
    `for example, Bambuddy no longer holds ${one ? 'it' : 'them'}, or ${one ? 'it is' : 'they are'} not a filament preset. ` +
    'Choose a ScadBuddy preset for those spools and types.'
  )
}

/** What the presets import says when the server refuses it, in plain words. */
function importProblem(cause: unknown): ReactNode {
  if (!(cause instanceof ApiError)) return "Bambuddy's presets could not be imported. Try again."
  if (cause.status === 409 && cause.problem.code === 'instance_changed')
    return (
      <>
        The Bambuddy links belong to another Bambuddy. Reset them under{' '}
        <AppLink href={pageHref({ group: 'bambuddy', page: 'filament-sync' }, 'bambuddy-sync')} className={LINK}>
          Filament sync
        </AppLink>
        , then try again.
      </>
    )
  if (cause.status === 409)
    return (
      <>
        No Bambuddy is set up. Add its address and API key in{' '}
        <AppLink href="/settings/bambuddy/connection#connection" className={LINK}>
          Connection
        </AppLink>
        , then try again.
      </>
    )
  return cause.detail
}

/**
 * #7244 — a one-time import of Bambuddy's filament presets into ScadBuddy's own, whatever the
 * presets direction says (the pull imports them only while it is Bambuddy → ScadBuddy or Both
 * ways). It saves nothing of the form.
 */
function PresetsImportRow() {
  const [pending, setPending] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [problem, setProblem] = useState<ReactNode>(null)

  async function importNow() {
    setPending(true)
    setNote(null)
    setProblem(null)
    try {
      setNote(importLine(await importBambuddyPresets()))
    } catch (cause) {
      setProblem(importProblem(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <FieldRow
      id="filament-presets-import"
      label="Bambuddy's presets"
      help="Copies Bambuddy's filament presets into ScadBuddy's own once, whatever the presets direction says: presets your spools and types name by Bambuddy's id become ScadBuddy's, and presets taken from Bambuddy earlier take its later edits. Nothing is sent to Bambuddy."
    >
      <div id="filament-presets-import" className="flex flex-col gap-2 text-sm">
        <div>
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => void importNow()}>
            {pending && <Spinner />}
            Import presets from Bambuddy now
          </Button>
        </div>
        <p role="status" aria-live="polite" className="text-muted-foreground empty:hidden">
          {note}
        </p>
        {problem && (
          <p role="alert" className="text-warn">
            {problem}
          </p>
        )}
      </div>
    </FieldRow>
  )
}

/**
 * What the spool import found, in plain words (#6261): the spools it made, linked and changed,
 * what else it changed, and what it left out or could not read (`PullReport`). "Nothing to import"
 * only when every count is 0 and no read failed.
 */
function spoolImportLine(done: PullReport): string {
  const failed = done.failed_bb_ids?.length ?? 0
  const spoolParts = [
    done.created > 0 &&
      `${plural(done.created, 'new spool', 'new spools')}${done.archived_created > 0 ? ` (${done.archived_created} of them archived)` : ''}`,
    done.linked > 0 && `${plural(done.linked, 'spool', 'spools')} linked`,
    done.updated > 0 && `${plural(done.updated, 'spool', 'spools')} updated`,
  ].filter(Boolean)
  const changed = [
    done.moved > 0 && `${plural(done.moved, 'spool', 'spools')} moved to their Bambuddy place`,
    done.usage_booked > 0 && `${plural(done.usage_booked, 'Bambuddy print end', 'Bambuddy print ends')} booked`,
    done.suppliers > 0 && plural(done.suppliers, 'supplier', 'suppliers'),
    done.locations > 0 && plural(done.locations, 'place', 'places'),
    done.colours > 0 && plural(done.colours, 'colour', 'colours'),
  ].filter(Boolean)
  const lines = [
    spoolParts.length > 0 && `Imported: ${spoolParts.join(', ')}.`,
    changed.length > 0 && `Changed: ${changed.join(', ')}.`,
    done.needs_type > 0 && `${plural(done.needs_type, 'spool needs', 'spools need')} a type: choose one in Filament.`,
    done.archived_deferred > 0 &&
      `${plural(done.archived_deferred, 'archived Bambuddy spool was', 'archived Bambuddy spools were')} not imported yet: Bambuddy's usage could not be read. Import again later.`,
    failed > 0 && `${plural(failed, 'Bambuddy spool', 'Bambuddy spools')} could not be imported.`,
    done.invalid > 0 && `${plural(done.invalid, 'Bambuddy row', 'Bambuddy rows')} could not be read.`,
    done.rfid_duplicates > 0 && `${plural(done.rfid_duplicates, 'RFID duplicate', 'RFID duplicates')} skipped.`,
    done.conflicts > 0 &&
      `${plural(done.conflicts, 'supplier or place field changed on both sides was', 'supplier or place fields changed on both sides were')} kept as ScadBuddy has ${done.conflicts === 1 ? 'it' : 'them'}.`,
    done.catalog_failed && "Bambuddy's spool catalog could not be read, so no insert type was set.",
    done.colours_failed && "Bambuddy's colours could not be read.",
    done.archived > 0 && `${plural(done.archived, 'archived ScadBuddy spool was', 'archived ScadBuddy spools were')} left as they are.`,
    done.claimed > 0 && `${plural(done.claimed, 'Bambuddy row was', 'Bambuddy rows were')} left to a create still in progress.`,
    done.catalog_skipped > 0 &&
      `${plural(done.catalog_skipped, "entry of Bambuddy's spool catalog was", "entries of Bambuddy's spool catalog were")} skipped (no name or weight, or a name another type has), so spools naming ${done.catalog_skipped === 1 ? 'it' : 'them'} got no insert type.`,
    done.names_skipped > 0 &&
      `${plural(done.names_skipped, 'catalog name with no letter or digit was', 'catalog names with no letter or digit were')} left out.`,
    done.usage_unlinked > 0 &&
      `${plural(done.usage_unlinked, 'Bambuddy usage row names', 'Bambuddy usage rows name')} a spool ScadBuddy has not linked.`,
    done.colours_kept > 0 && `${plural(done.colours_kept, 'colour was', 'colours were')} kept as a person or another source set them.`,
  ].filter(Boolean)
  if (lines.length === 0) return 'Nothing to import: ScadBuddy has every Bambuddy spool, and none changed since the last pull.'
  if (spoolParts.length === 0 && changed.length === 0) lines.unshift('Nothing imported.')
  return lines.join(' ')
}

/**
 * What the spool import says when the server refuses it: the presets import's words, plus its own
 * 503 `import_unfinished` and its 409 `url_changed` (the not-configured problem type, but a Bambuddy is set up).
 */
function spoolImportProblem(cause: unknown): ReactNode {
  if (!(cause instanceof ApiError)) return "Bambuddy's spools could not be imported. Try again."
  if (cause.status === 409 && cause.problem.code === 'url_changed') return 'The Bambuddy URL changed during the import. Import again.'
  if (cause.status === 503 && cause.problem.code === 'import_unfinished')
    return 'The import did not finish in time and may still be running. Check the spools before you import again.'
  return importProblem(cause)
}

/**
 * #6261 — a one-time pull of Bambuddy's spools into ScadBuddy's own, whatever the spools direction
 * says (the refresh Schedule does the same). It never writes to Bambuddy and saves nothing of the form.
 */
function SpoolsImportRow() {
  const [pending, setPending] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [problem, setProblem] = useState<ReactNode>(null)

  async function importNow() {
    setPending(true)
    setNote(null)
    setProblem(null)
    try {
      setNote(spoolImportLine(await importBambuddySpools()))
    } catch (cause) {
      setProblem(spoolImportProblem(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <FieldRow
      id="filament-spools-import"
      label="Bambuddy's spools"
      help="Pulls Bambuddy's spools, archived ones too, into ScadBuddy's own once, whatever the spools direction says. A spool already linked takes what Bambuddy changed since the last pull; a Bambuddy spool whose tag a ScadBuddy spool holds is linked to it; any other becomes a new spool, except Bambuddy's copy of a tag a linked spool holds, which is skipped now and in later pulls. It can take a few minutes. Nothing is sent to Bambuddy."
    >
      <div id="filament-spools-import" className="flex flex-col gap-2 text-sm">
        <div>
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => void importNow()}>
            {pending && <Spinner />}
            Import spools from Bambuddy now
          </Button>
        </div>
        <p role="status" aria-live="polite" className="text-muted-foreground empty:hidden">
          {note}
        </p>
        {problem && (
          <p role="alert" className="text-warn">
            {problem}
          </p>
        )}
      </div>
    </FieldRow>
  )
}

/** #6261, #7244 — one-time copies of Bambuddy's spools and presets into ScadBuddy's own. They save no setting. */
export function Component() {
  return (
    <Section
      id={id}
      title={title}
      description="Each import copies Bambuddy's data into ScadBuddy's own once, whatever the directions in Filament sync say, and sends nothing to Bambuddy."
    >
      <SpoolsImportRow />
      <PresetsImportRow />
    </Section>
  )
}
