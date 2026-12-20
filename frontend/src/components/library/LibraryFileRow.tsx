import { useState } from 'react'
import { BoxIcon, FileIcon, LayersIcon, TriangleIcon } from 'lucide-react'
import { api } from '../../api/client'
import { formatBytes, timeAgo } from '../../lib/format'
import { foldPath, type LibraryPick, type PickMatch } from './libraryPick'
import { cn } from '@/lib/utils'

export function TypeGlyph({ type }: { type: string }) {
  const Icon = type === 'gcode.3mf' ? LayersIcon : type === '3mf' ? BoxIcon : type === 'stl' ? TriangleIcon : FileIcon
  return <Icon aria-hidden className="size-5 text-muted-foreground" />
}

/** The file's picture where the library has one, else a glyph of its type. */
export function Thumb({ file, className }: { file: LibraryPick; className?: string }) {
  const [broken, setBroken] = useState(false)
  return (
    <span className={cn('grid size-10 shrink-0 place-items-center overflow-hidden rounded bg-muted', className)}>
      {file.has_thumbnail && !broken ? (
        <img src={api.libraryThumbnailUrl(file.id)} alt="" loading="lazy" className="size-full object-cover" onError={() => setBroken(true)} />
      ) : (
        <TypeGlyph type={file.file_type} />
      )}
    </span>
  )
}

/** The text with each span marked; spans are half-open, in code points. */
function Marked({ text, spans }: { text: string; spans: readonly { start: number; end: number }[] }) {
  if (spans.length === 0) return <>{text}</>
  const chars = Array.from(text)
  const marked = new Array<boolean>(chars.length).fill(false)
  for (const span of spans) for (let i = Math.max(0, span.start); i < Math.min(chars.length, span.end); i++) marked[i] = true
  const parts: { text: string; mark: boolean }[] = []
  chars.forEach((ch, i) => {
    const last = parts.at(-1)
    if (last && last.mark === marked[i]) last.text += ch
    else parts.push({ text: ch, mark: marked[i] ?? false })
  })
  return (
    <>
      {parts.map((part, i) =>
        part.mark ? (
          <mark key={i} className="rounded-[2px] bg-primary/15 text-foreground">
            {part.text}
          </mark>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </>
  )
}

const TYPE_NAMES: Record<string, string> = { '3mf': '3MF', stl: 'STL', 'gcode.3mf': 'Sliced 3MF' }

export function RowText({ file, matches, telling }: { file: LibraryPick; matches: readonly PickMatch[]; telling: number }) {
  const of = (field: PickMatch['field'], index = 0) => matches.filter((m) => m.field === field && m.index === index)
  const path = file.folder_path
  const matchedFolders = matches.filter((m) => m.field === 'path').map((m) => m.index)
  const matchedTags = (file.model?.tags ?? []).map((tag, index) => ({ tag, index })).filter(({ index }) => of('tags', index).length > 0)
  const facts = [
    TYPE_NAMES[file.file_type] ?? file.file_type.toUpperCase(),
    file.size !== null ? formatBytes(file.size) : null,
    file.created_at ? timeAgo(file.created_at) : null,
    file.print_count > 0 ? `printed ${file.print_count} ${file.print_count === 1 ? 'time' : 'times'}` : null,
  ].filter((fact): fact is string => fact !== null)
  return (
    <>
      <span className="block truncate text-sm font-medium" title={file.filename}>
        <Marked text={file.filename} spans={of('name')} />
      </span>
      {path !== null && (
        <span className="block truncate text-xs text-muted-foreground" title={path.length > 0 ? path.join(' / ') : 'Top level'}>
          {path.length === 0
            ? 'Top level'
            : foldPath(path.length, [telling, ...matchedFolders].filter((i) => i >= 0)).map((part, i) => (
                <span key={i}>
                  {i > 0 && ' / '}
                  {part.kind === 'gap' ? (
                    '…'
                  ) : (
                    <span className={cn(part.index === telling && 'font-semibold text-foreground')}>
                      <Marked text={path[part.index] ?? ''} spans={of('path', part.index)} />
                    </span>
                  )}
                </span>
              ))}
        </span>
      )}
      <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        {facts.map((fact) => (
          <span key={fact}>{fact}</span>
        ))}
        {file.model && (
          <span className="min-w-0 truncate">
            Model <Marked text={file.model.name ?? file.model.slug} spans={of('model')} />
          </span>
        )}
        {matchedTags.map(({ tag, index }) => (
          <span key={index} className="rounded border px-1">
            <Marked text={tag} spans={of('tags', index)} />
          </span>
        ))}
      </span>
    </>
  )
}
