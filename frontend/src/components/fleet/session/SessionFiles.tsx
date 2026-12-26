import { useEffect, useState } from 'react'
import { readSessionFileText, sessionFileUrl, TEXT_SHOWN_MAX, type SessionFile } from '../../../api/fleetSession'
import { formatFullTime, timeAgo } from '../../../lib/format'
import { BlobDownload } from '../../BlobDownload'
import { Spinner } from '../../ui/spinner'
import { cn } from '@/lib/utils'
import { isImageFile, isTextFile, madeAgain, sizeText } from './sessionView'

/**
 * #9414 — the files beside the session's transcript (pasted uploads, pastes, scratchpad and task
 * outputs, and since #11878 large tool outputs, pictures, plans, task lists and more), as fleetd uploaded them. A text file shows as text (its first `TEXT_SHOWN_MAX` bytes),
 * a picture as a picture; any file downloads. A file's bytes are not redacted. Installed packages
 * and build output (`madeAgain`), which an older fleetd uploaded, are counted and not listed.
 */
export function SessionFiles({ sessionId, files }: { sessionId: string; files: SessionFile[] }) {
  const uploaded = files.filter((file) => file.kind === 'file')
  const left = madeAgain(files)
  const side = uploaded.filter((file) => !left.has(file.path))
  const packages = uploaded.length - side.length
  return (
    <div className="flex flex-col gap-3">
      {packages > 0 && (
        <p className="text-xs text-muted-foreground">
          {packages === 1 ? '1 file of installed packages or build output is' : `${packages} files of installed packages or build output are`} stored and not listed.
        </p>
      )}
      {side.length > 0 ? (
        <FilePicker sessionId={sessionId} side={side} />
      ) : (
        packages === 0 && <p className="text-muted-foreground">No file beside the transcript was uploaded for this session.</p>
      )}
    </div>
  )
}

function FilePicker({ sessionId, side }: { sessionId: string; side: SessionFile[] }) {
  const [shown, setShown] = useState<string>()
  const file = side.find((f) => f.path === shown)
  return (
    <div className="grid gap-4 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
      <ul aria-label="Session files" className="flex flex-col gap-0.5">
        {side.map((f) => (
          <li key={f.path}>
            <button
              type="button"
              aria-current={f.path === shown}
              onClick={() => setShown(f.path)}
              className={cn('flex w-full flex-col rounded-sb px-2 py-1.5 text-left hover:bg-surface-2 focus-visible:outline-2', f.path === shown && 'bg-surface-2')}
            >
              <span className="font-mono text-[0.8125rem] break-all">{f.path}</span>
              <span className="text-xs text-muted-foreground" title={formatFullTime(Date.parse(f.updated_at))}>
                {sizeText(f.uploaded_bytes)}, {timeAgo(f.updated_at)}
              </span>
            </button>
          </li>
        ))}
      </ul>
      <div className="min-w-0">{file ? <FileView key={file.path + file.generation} sessionId={sessionId} file={file} /> : <p className="text-muted-foreground">Choose a file to see it.</p>}</div>
    </div>
  )
}

function FileView({ sessionId, file }: { sessionId: string; file: SessionFile }) {
  const url = sessionFileUrl(sessionId, file.path)
  return (
    <section aria-label={file.path} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[0.8125rem] break-all">{file.path}</span>
        <BlobDownload url={url} filename={file.path.split('/').pop() || file.path}>
          Download
        </BlobDownload>
      </div>
      {isTextFile(file) ? (
        <TextFile sessionId={sessionId} path={file.path} bytes={file.uploaded_bytes} />
      ) : isImageFile(file) ? (
        <img src={url} alt={file.path} className="max-h-[32rem] max-w-full self-start rounded-sb border border-line" />
      ) : (
        <p className="text-muted-foreground">This file is not text. Download it to open it.</p>
      )}
    </section>
  )
}

/**
 * A text file's first bytes, read again when fleetd has uploaded more of it (`bytes`, #9451), as a
 * `tasks/*.output` the session still writes. The last read stays on screen while the next one runs.
 */
function TextFile({ sessionId, path, bytes }: { sessionId: string; path: string; bytes: number }) {
  const [text, setText] = useState<{ text: string; cut: boolean }>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    const controller = new AbortController()
    readSessionFileText(sessionId, path, controller.signal).then(
      (read) => {
        setText(read)
        setError(undefined)
      },
      (caught: unknown) => {
        if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : String(caught))
      },
    )
    return () => controller.abort()
  }, [sessionId, path, bytes])
  if (error)
    return (
      <p role="alert" className="text-warn">
        Could not read the file: {error}
      </p>
    )
  if (!text)
    return (
      <span role="status" className="flex items-center gap-2 text-muted-foreground">
        <Spinner /> Reading the file
      </span>
    )
  return (
    <>
      <pre aria-label={`The text of ${path}`} className="max-h-[32rem] overflow-auto rounded-sb border border-line bg-surface-2 p-3 font-mono text-[0.8125rem] whitespace-pre-wrap break-words">
        {text.text}
      </pre>
      {text.cut && <p className="text-sm text-muted-foreground">The page shows the first {sizeText(TEXT_SHOWN_MAX)}. Download the file for the rest.</p>}
    </>
  )
}
