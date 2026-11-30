import { useRef, useState, type DragEvent } from 'react'
import { UploadIcon } from 'lucide-react'
import type { ResourceRef } from '../../api/types'
import { failure } from '../../lib/mediaFiles'
import { Spinner } from '../ui/spinner'
import { WorkspacePickButton } from './WorkspaceFilePicker'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'

interface Props {
  open: boolean
  title: string
  description: string
  onClose: () => void
  /** The file input's `accept`; also what the workspace picker lists. Empty takes any file. */
  accept: string
  /** What may be uploaded, in words: "3MF or STL". */
  hint: string
  /** Takes the file. The dialog closes once it resolves, and shows what it throws. */
  onFile: (file: File) => Promise<void>
  /** Takes every file dropped or chosen, one at a time; the dialog closes once all of them are taken. */
  multiple?: boolean
  /** #4703 — the workspace picker's default list: the sessions that touched `resource` (every session when null). */
  workspace: { resource: ResourceRef | null; label: string }
}

/**
 * Takes each file in turn with `onFile`, telling `onProgress` which one it is on. When one
 * fails, the rest are still taken; the result names each failed file (null when none
 * failed). The library's upload dialog and its drop targets use it.
 */
export async function uploadEach(
  files: File[],
  onFile: (file: File) => Promise<void>,
  onProgress?: (at: number, of: number) => void,
): Promise<string | null> {
  const failed: string[] = []
  for (const [index, file] of files.entries()) {
    onProgress?.(index + 1, files.length)
    try {
      await onFile(file)
    } catch (caught) {
      failed.push(files.length > 1 ? `${file.name}: ${failure(caught)}` : failure(caught))
    }
  }
  if (failed.length === 0) return null
  if (files.length === 1) return failed[0] ?? null
  return `${failed.length} of ${files.length} files were not uploaded. ${failed.join('; ')}`
}

/**
 * #4703 — one file into a target that has no other choices to offer (every file dropped or
 * chosen with `multiple`, which a library upload sets): dropped, chosen from disk, or
 * picked from an assistant session's workspace (`WorkspacePickButton`, shown only with the
 * assistant). The output thumbnail (one file) and a library upload use it; a mesh import
 * uses its drop zone (`FileDropZone`) beside its other sources (#6916).
 */
export function FileUploadDialog({
  open,
  title,
  description,
  onClose,
  accept,
  hint,
  onFile,
  multiple = false,
  workspace,
}: Props) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function close() {
    if (busy) return
    setError(null)
    onClose()
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <FileDropZone
          accept={accept}
          hint={hint}
          workspace={workspace}
          multiple={multiple}
          onBusy={setBusy}
          onError={setError}
          onFile={onFile}
          onDone={onClose}
        />
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={busy}>
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The drop zone, "Upload…" and "From a session…": one file taken by `onFile` (every file
 * dropped or chosen with `multiple`, one at a time). Its wait is told to `onBusy`, and what
 * it throws to `onError` (null when a file is taken again). `onDone` runs once every file
 * was taken; when one fails, the rest are still taken and the error names each failed file.
 */
export function FileDropZone({
  accept,
  hint,
  workspace,
  onFile,
  onDone,
  onBusy,
  onError,
  multiple = false,
  disabled = false,
}: Pick<Props, 'accept' | 'hint' | 'workspace' | 'onFile' | 'multiple'> & {
  onDone?: () => void
  onBusy: (busy: boolean) => void
  onError: (error: string | null) => void
  disabled?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<{ at: number; of: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const off = busy || disabled

  function wait(on: boolean) {
    setBusy(on)
    onBusy(on)
  }

  async function take(picked: ArrayLike<File> | null | undefined) {
    const files = Array.from(picked ?? []).slice(0, multiple ? undefined : 1)
    if (files.length === 0) return
    wait(true)
    onError(null)
    const failed = await uploadEach(files, onFile, (at, of) => setProgress(of > 1 ? { at, of } : null))
    setProgress(null)
    wait(false)
    if (failed === null) onDone?.()
    else onError(failed)
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragging(false)
    if (!off) void take(event.dataTransfer.files)
  }

  return (
    <div
      data-testid="file-upload-drop"
      onDragOver={(event) => {
        event.preventDefault()
        setDragging(true)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
      className={cn(
        'flex flex-wrap items-center gap-3 rounded-xl border-2 border-dashed px-3 py-2.5 transition-colors',
        dragging ? 'border-primary bg-primary/10' : 'bg-muted/40',
      )}
    >
      <div className="min-w-0 flex-1 text-xs">
        <span className="block text-foreground">
          {busy
            ? progress
              ? `Uploading ${progress.at} of ${progress.of}…`
              : 'Uploading…'
            : multiple
              ? 'Drop files here, or choose them'
              : 'Drop a file here, or choose one'}
        </span>
        <span className="text-muted-foreground">{hint}</span>
      </div>
      <input
        ref={input}
        type="file"
        className="sr-only"
        accept={accept}
        multiple={multiple}
        aria-label={multiple ? 'Upload files' : 'Upload a file'}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? [])
          event.target.value = ''
          void take(files)
        }}
      />
      <Button size="sm" variant="outline" disabled={off} onClick={() => input.current?.click()}>
        {busy ? <Spinner /> : <UploadIcon />}
        Upload…
      </Button>
      <WorkspacePickButton
        disabled={off}
        resource={workspace.resource}
        resourceLabel={workspace.label}
        accept={accept}
        onFile={async (file) => {
          await onFile(file)
          onError(null)
          onDone?.()
        }}
      />
    </div>
  )
}
