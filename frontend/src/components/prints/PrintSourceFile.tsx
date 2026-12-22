import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import { setPrintLibraryFile, type PrintLibraryFile } from '../../api/printLibraryFile'
import type { PrintDetail } from '../../api/types'
import { isNativeFileId } from '../../lib/associations'
import { LIBRARY_ROOT } from '../../lib/libraryPath'
import { LibraryFilePicker } from '../library/LibraryFilePicker'
import { fromSuggestion, type LibraryPick } from '../library/libraryPick'
import { Spinner } from '../ui/spinner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

function problem(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.detail : fallback
}

/** Only a native file that is not a print's own copy can be a print's source file. */
const linkable = (file: LibraryPick) => isNativeFileId(file.id) && !file.per_print

function linkedWhen(link: NonNullable<PrintLibraryFile['library_file']>): string {
  const when = new Date(link.linked_at)
  const date = Number.isNaN(when.getTime()) ? link.linked_at : when.toLocaleString()
  return link.linked_by.kind === 'agent' ? `Linked ${date} by the assistant` : `Linked ${date}`
}

/**
 * #9603 — the library file a person says the print was printed from: a `source_of`
 * association of the file to `archive:<archive id>`, so the file lists the print too. The
 * print's own record (`library_file_id`) is not changed; it is offered as the suggestion when
 * core says a link can take it (`recorded_linkable`).
 */
export function PrintSourceFile({
  print,
  link,
  onChanged,
}: {
  print: PrintDetail
  link: PrintLibraryFile
  onChanged: (next: PrintLibraryFile) => void
}) {
  const [choosing, setChoosing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const linked = link.library_file
  const recorded = link.recorded_library_file_id

  const save = useCallback(
    async (fileId: number | null) => {
      setBusy(true)
      setError(null)
      try {
        onChanged(await setPrintLibraryFile(print.archive_id, fileId))
        setChoosing(false)
      } catch (caught) {
        setError(problem(caught, fileId === null ? 'Could not remove the link.' : 'Could not link the file.'))
      } finally {
        setBusy(false)
      }
    },
    [print.archive_id, onChanged],
  )

  const suggested =
    recorded !== null && link.recorded_linkable && recorded !== linked?.id
      ? [fromSuggestion({ id: recorded, filename: print.library_file_name ?? `File ${recorded}` })]
      : []

  return (
    <div className="space-y-2" data-testid="print-source-file">
      {linked ? (
        <div className="space-y-0.5">
          <p className="text-[13px]">
            <span className="text-muted-foreground">Printed from</span>{' '}
            <Link
              to={`${LIBRARY_ROOT}?details=${linked.id}`}
              className="font-medium break-all text-primary underline underline-offset-4"
            >
              {linked.name}
            </Link>
          </p>
          <p className="text-xs text-muted-foreground">{linkedWhen(linked)}</p>
        </div>
      ) : (
        <p className="text-[13px] text-muted-foreground">
          No library file is linked. Link the file this print came from, and the file lists this print.
        </p>
      )}
      {error && !choosing && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setChoosing(true)}>
          {linked ? 'Change…' : 'Link a file…'}
        </Button>
        {linked && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void save(null)}>
            {busy && !choosing ? <Spinner /> : null}
            Remove link
          </Button>
        )}
      </div>
      <LinkDialog
        open={choosing}
        busy={busy}
        error={choosing ? error : null}
        current={linked ? { id: linked.id, filename: linked.name } : null}
        suggested={suggested}
        onClose={() => {
          setChoosing(false)
          setError(null)
        }}
        onLink={(fileId) => void save(fileId)}
      />
    </div>
  )
}

function LinkDialog({
  open,
  busy,
  error,
  current,
  suggested,
  onClose,
  onLink,
}: {
  open: boolean
  busy: boolean
  error: string | null
  current: { id: number; filename: string } | null
  suggested: LibraryPick[]
  onClose: () => void
  onLink: (fileId: number) => void
}) {
  const [picked, setPicked] = useState<{ id: number; filename: string } | null>(null)
  useEffect(() => {
    if (open) setPicked(null)
  }, [open])
  const chosen = picked ?? current

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose()
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Link a library file</DialogTitle>
          <DialogDescription>
            Pick the file in ScadBuddy&apos;s library that this print was printed from.
          </DialogDescription>
        </DialogHeader>
        <LibraryFilePicker
          chosen={chosen}
          keep={linkable}
          suggested={suggested}
          onChoose={(file) => setPicked({ id: file.id, filename: file.filename })}
        />
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy || !picked || picked.id === current?.id} onClick={() => picked && onLink(picked.id)}>
            {busy && <Spinner />}
            Link file
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
