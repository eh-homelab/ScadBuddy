import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { lanPrintsActivityPath, printPath } from './prints'
import { api } from '../../api/client'
import type { ArchiveOutcome, AutoImport, ImportedPrint, LanPrintRecord } from '../../api/types'
import { modelPath } from '../../lib/deeplink'
import { useAsync } from '../../lib/useAsync'
import { PastPrintsPicker } from '../orders/PastPrintsPicker'
import { PrintSourceChoice, PrintSourceList, SLICED_REFUSAL, errorText, sourceChoice, sourceKey, usePrintSources } from './PrintSourceChoice'
import { PrintTargetForm } from './PrintTargetForm'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'

/** The print the form imports: an archive picked from the list, or an inbox print. */
type PickedPrint = Pick<ArchiveOutcome, 'id' | 'print_name'>

/** An archive's inbox print, and the source the watcher recorded (#4699). */
type ArchiveStart = { archive: PickedPrint; recorded?: Pick<AutoImport, 'source' | 'library_file_id'> }

/** Where the dialog starts: an archive's inbox print, or a LAN-only printer's (#11567). */
export type ImportStart = ArchiveStart | { lan: LanPrintRecord }

function archiveStart(start: ImportStart | null | undefined): ArchiveStart | null {
  return start && 'archive' in start ? start : null
}

/**
 * #4699 — the source the print watcher recorded for an inbox print, as the radio group
 * names it. A printer file the watcher kept is a library file in the inbox folder, so it
 * is listed as that library file; the printer itself is never read for it.
 */
function recordedSource(row: Pick<AutoImport, 'source' | 'library_file_id'>): string | null {
  if (row.source === 'archive' || row.source === 'archive_source') return sourceKey({ kind: row.source })
  if ((row.source === 'library' || row.source === 'printer') && row.library_file_id != null) {
    return sourceKey({ kind: 'library', library_file_id: row.library_file_id })
  }
  return null
}

/** A library file in the library page, chosen. */
function libraryFilePath(fileId: number): string {
  return `/library?file=${fileId}`
}

/**
 * #4698 — "Import print": a Bambuddy archive that ScadBuddy did not print, linked to a
 * model so it shows on that model's Prints tab. Pick the archive (only the unlinked ones,
 * `scadbuddy_print`), then where its 3MF is (`GET /print-imports/{id}/sources`; one that
 * cannot be used says why, and the only usable one is chosen already), then what it is a
 * print of: a model that exists (the suggested ones first), a new mesh model made from the
 * 3MF, or (#6394, on ScadBuddy's own library) a library file, the files whose name matches
 * the job first. The printer's storage is read only after "Also look on the printer".
 *
 * With `start` (#4699, an Unsorted imports print) the dialog opens on that print, with
 * the source the watcher recorded chosen when it is listed and can be used. A LAN-only
 * printer's print (#11567) has no archive; its form has the same choices (`LanImportForm`).
 */
export function ImportPrintDialog({
  open,
  onOpenChange,
  onImported,
  onLanLinked,
  start,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onImported?: (imported: ImportedPrint) => void
  onLanLinked?: (row: LanPrintRecord) => void
  start?: ImportStart | null
}) {
  const from = archiveStart(start)
  const lan = start && 'lan' in start ? start.lan : null
  const [archive, setArchive] = useState<PickedPrint | null>(from?.archive ?? null)
  const [done, setDone] = useState<ImportedPrint | { row: LanPrintRecord; createdModel: boolean } | null>(null)
  // Each open starts on the picker. An import still running when the dialog closes may
  // answer later: it reloads the history, but shows its "done" only in the open it began
  // in (#4698 review).
  const [opens, setOpens] = useState(0)
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setArchive(from?.archive ?? null)
      setDone(null)
      setOpens((n) => n + 1)
    }
  }
  const live = useRef<number | null>(null)
  useEffect(() => {
    live.current = open ? opens : null
  }, [open, opens])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import print</DialogTitle>
          <DialogDescription>
            Link a print that ScadBuddy did not start to a model or a library file.
            {lan === null && ' The print then shows with it.'}
          </DialogDescription>
        </DialogHeader>
        {done ? (
          'row' in done ? (
            <LanImportDone row={done.row} createdModel={done.createdModel} />
          ) : (
            <ImportDone done={done} />
          )
        ) : lan ? (
          <LanImportForm
            key={`lan-${lan.id}`}
            row={lan}
            onLinked={(row, createdModel) => {
              if (live.current === opens) setDone({ row, createdModel })
              onLanLinked?.(row)
            }}
          />
        ) : archive === null ? (
          <PastPrintsPicker open={open} picked={null} onPick={setArchive} unlinkedOnly />
        ) : (
          <ImportForm
            key={archive.id}
            archive={archive}
            preferred={from?.recorded && archive.id === from.archive.id ? recordedSource(from.recorded) : null}
            // An inbox print (`start`) stays on its own print: no way back to the picker.
            onBack={start ? undefined : () => setArchive(null)}
            onImported={(imported) => {
              if (live.current === opens) setDone(imported)
              onImported?.(imported)
            }}
          />
        )}
        {done && (
          <DialogFooter>
            <Button onClick={() => onOpenChange(false)}>Close</Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}

function ImportDone({ done }: { done: ImportedPrint }) {
  const slug = done.slug
  const fileId = done.library_file_id
  return (
    <div className="flex flex-col gap-2 text-sm" data-testid="import-done">
      <p>
        The print is now a print of{' '}
        {slug ? (
          <Link className="underline" to={modelPath(slug)}>
            {slug}
          </Link>
        ) : fileId != null ? (
          <Link className="underline" to={libraryFilePath(fileId)}>
            library file {fileId}
          </Link>
        ) : (
          done.subject
        )}
        {done.created_model ? ', a new model made from its 3MF' : ''}.
      </p>
      <div className="flex gap-3">
        <Link className="underline" to={printPath(done.archive_id)}>
          Open the print
        </Link>
        {slug && (
          <Link className="underline" to={modelPath(slug, 'prints')}>
            The model's prints
          </Link>
        )}
      </div>
    </div>
  )
}

function ImportForm({
  archive,
  preferred,
  onBack,
  onImported,
}: {
  archive: PickedPrint
  /** The source to choose first when it is listed and can be used (`recordedSource`). */
  preferred: string | null
  onBack?: () => void
  onImported: (imported: ImportedPrint) => void
}) {
  const read = usePrintSources(archive.id)
  const { found, sources } = read
  const [busy, setBusy] = useState(false)

  const [picked, setPicked] = useState<string | null>(null)
  const recorded = preferred === null ? undefined : sources?.sources.find((s) => s.available && sourceKey(s) === preferred)
  const preselected = recorded ?? sources?.sources.find((s) => s.preselected)
  // The choice made for the person stays theirs when the printer's files arrive and
  // nothing is preselected any more (#4698 review).
  if (picked === null && preselected) setPicked(sourceKey(preselected))
  const choice = picked ?? (preselected ? sourceKey(preselected) : null)
  const source = sources?.sources.find((s) => sourceKey(s) === choice && s.available) ?? null

  // Without the printer: that read reaches it.
  const readFiles = useCallback(async () => (await api.getPrintSources(archive.id)).suggested_library_files, [archive.id])

  const title = archive.print_name || `Archive ${archive.id}`
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-sm font-medium" data-testid="import-archive">
          {title}
        </p>
        {onBack && (
          <Button type="button" variant="ghost" size="sm" onClick={onBack} disabled={busy}>
            Choose another print
          </Button>
        )}
      </div>
      {found.error && !sources ? (
        <p className="text-xs text-warn">Could not read where the print's file is: {errorText(found.error)}</p>
      ) : !sources ? (
        <p className="text-[13px] text-muted-foreground">Looking for the print's file…</p>
      ) : sources.linked ? (
        <p className="text-sm" data-testid="import-linked">
          This print is linked already
          {sources.linked.slug ? (
            <>
              {' '}
              to{' '}
              <Link className="underline" to={modelPath(sources.linked.slug)}>
                {sources.linked.slug}
              </Link>
            </>
          ) : sources.linked.library_file_id != null ? (
            <>
              {' '}
              to{' '}
              <Link className="underline" to={libraryFilePath(sources.linked.library_file_id)}>
                library file {sources.linked.library_file_id}
              </Link>
            </>
          ) : null}
          .{' '}
          <Link className="underline" to={printPath(archive.id)}>
            Open the print
          </Link>
        </p>
      ) : (
        <>
          <PrintSourceChoice state={read} sources={sources} choice={choice} onChoose={setPicked} disabled={busy} />

          <PrintTargetForm
            printName={archive.print_name ?? ''}
            suggested={sources.suggested_models}
            files={sources.suggested_library_files}
            readFiles={readFiles}
            sourceReady={source !== null}
            newRefusal={source?.sliced ? `${SLICED_REFUSAL} Choose the slicer project or a library 3MF.` : null}
            busy={busy}
            onBusy={setBusy}
            onSubmit={async (target) => {
              if (source) onImported(await api.importPrint(archive.id, { source: sourceChoice(source), ...target }))
            }}
          />
        </>
      )}
    </div>
  )
}

/**
 * #11567 — the same form for a print on a printer with no Bambuddy link. Its one source is the
 * file the print watcher kept, so there is none to choose; what it is a print of is chosen as
 * for an archive. With no kept file (#11637) only a new model is out: the server says so in
 * `new_model_refusal`.
 */
function LanImportForm({ row, onLinked }: { row: LanPrintRecord; onLinked: (row: LanPrintRecord, createdModel: boolean) => void }) {
  const found = useAsync(() => api.getLanPrintSources(row.id), [row.id])
  const sources = found.data
  const [busy, setBusy] = useState(false)
  const readFiles = useCallback(async () => (await api.getLanPrintSources(row.id)).suggested_library_files, [row.id])
  const source = sources?.sources.find((s) => s.available) ?? null
  const record = sources?.record
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p className="text-sm" data-testid="import-lan-print">
        <span className="font-medium">{row.subtask_name}</span>
        <span className="text-muted-foreground"> · {row.printer_name ?? 'a deleted printer'}</span>
      </p>
      {found.error && !sources ? (
        <p className="text-xs text-warn">Could not read where the print's file is: {errorText(found.error)}</p>
      ) : !sources ? (
        <p className="text-[13px] text-muted-foreground">Looking for the print's file…</p>
      ) : record?.state === 'linked' ? (
        <p className="text-sm" data-testid="import-linked">
          This print is linked already to <LanTarget row={record} />.
        </p>
      ) : (
        <>
          <PrintSourceList sources={sources.sources} choice={source ? sourceKey(source) : null} disabled={busy} />
          {source === null && (
            <p className="text-[13px] text-muted-foreground">You can still link this print to a model or a library file.</p>
          )}
          <PrintTargetForm
            printName={row.subtask_name}
            suggested={sources.suggested_models}
            files={sources.suggested_library_files}
            readFiles={readFiles}
            sourceReady
            newRefusal={sources.new_model_refusal}
            busy={busy}
            onBusy={setBusy}
            onSubmit={async (target) => onLinked(await api.linkLanAutoImport(row.id, target), target.new_model != null)}
          />
        </>
      )}
    </div>
  )
}

/** What a linked LAN-only print is a print of. */
function LanTarget({ row }: { row: LanPrintRecord }) {
  if (row.slug) {
    return (
      <Link className="underline" to={modelPath(row.slug)}>
        {row.slug}
      </Link>
    )
  }
  if (row.linked_library_file_id == null) return null
  return (
    <Link className="underline" to={libraryFilePath(row.linked_library_file_id)}>
      library file {row.linked_library_file_id}
    </Link>
  )
}

/** A LAN-only print has no archive, so it is in no print list: the answer says where it is. */
function LanImportDone({ row, createdModel }: { row: LanPrintRecord; createdModel: boolean }) {
  const subject = row.slug ? `model:${row.slug}` : `library:${row.linked_library_file_id}`
  return (
    <div className="flex flex-col gap-2 text-sm" data-testid="import-done">
      <p>
        {row.subtask_name} is now a print of <LanTarget row={row} />
        {createdModel ? ', a new model made from its 3MF' : ''}.
      </p>
      <p className="text-[13px] text-subtle">
        A print from a printer with no Bambuddy link is not listed with the {row.slug ? "model's" : "file's"} prints.{' '}
        <Link className="underline" to={lanPrintsActivityPath(subject)}>
          See it in Activity
        </Link>
        .
      </p>
    </div>
  )
}
