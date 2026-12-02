import { Fragment, useId, useState } from 'react'
import { ApiError } from '../../api/client'
import { getTagDump, type TagDump } from '../../api/filament'
import { Button } from '@/components/ui/button'

/** A MIFARE Classic 1K has 16 sectors of 4 blocks; the last block of each holds its keys. */
const SECTORS = 16
const isTrailer = (index: number) => index % 4 === 3

/** The 16 bytes of a block as hex pairs, or null when its hex is not 16 bytes. */
function bytesOf(hex: string): string[] | null {
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null
  return Array.from({ length: 16 }, (_, i) => hex.slice(i * 2, i * 2 + 2).toUpperCase())
}

/** A byte as text: a printable ASCII character, else a dot. */
const charOf = (byte: string) => {
  const code = parseInt(byte, 16)
  return code >= 0x20 && code < 0x7f ? String.fromCharCode(code) : '·'
}

/** One group of eight bytes. A zero byte is dimmed, so the bytes that hold data stand out. */
function ByteGroup({ bytes }: { bytes: string[] }) {
  return (
    <>
      {bytes.map((byte, i) => (
        <Fragment key={i}>
          {i > 0 && ' '}
          <span className={byte === '00' ? 'text-muted-foreground/50' : undefined}>{byte}</span>
        </Fragment>
      ))}
    </>
  )
}

type Row = { index: number; kind: 'data'; bytes: string[] } | { index: number; kind: 'trailer' | 'missing' | 'bad' }

function rowsOf(dump: TagDump): Row[] {
  const byIndex = new Map(dump.blocks.map((block) => [block.index, block.data_hex]))
  return Array.from({ length: SECTORS * 4 }, (_, index): Row => {
    if (isTrailer(index)) return { index, kind: 'trailer' }
    const hex = byIndex.get(index)
    if (hex === undefined) return { index, kind: 'missing' }
    const bytes = bytesOf(hex)
    return bytes ? { index, kind: 'data', bytes } : { index, kind: 'bad' }
  })
}

const NOTE: Record<Exclude<Row['kind'], 'data'>, string> = {
  trailer: 'Sector keys. Never stored.',
  missing: 'Not read.',
  bad: 'Not 16 bytes.',
}

/**
 * #8271 — a tag's raw dump as hex, block by block (`GET /filament/tags/{id}/dump`, the blob its
 * `raw_blob` names). The 64 blocks show in their 16 sectors: each data block as two groups of
 * eight bytes and as text, each sector's key block as never stored, a block the read lacks as
 * not read. It loads when the person opens it.
 */
export function TagDumpView({ tagId, tagKey }: { tagId: string; tagKey: string }) {
  const [shown, setShown] = useState(false)
  const [dump, setDump] = useState<TagDump | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const panelId = useId()

  async function toggle() {
    if (shown) {
      setShown(false)
      return
    }
    setShown(true)
    if (dump || busy) return
    setBusy(true)
    setError(null)
    try {
      setDump(await getTagDump(tagId))
    } catch (cause) {
      setError(`The raw dump could not be loaded: ${cause instanceof ApiError ? cause.detail : 'try again'}.`)
    } finally {
      setBusy(false)
    }
  }

  const rows = dump ? rowsOf(dump) : []
  const read = rows.filter((row) => row.kind === 'data').length

  return (
    <div className="flex flex-col gap-2">
      <Button type="button" size="xs" variant="outline" className="self-start" aria-expanded={shown} aria-controls={panelId} onClick={() => void toggle()}>
        {shown ? 'Hide raw dump' : 'Show raw dump'}
      </Button>
      <div id={panelId} hidden={!shown} className="flex flex-col gap-2">
        {busy && <p className="text-[13px] text-muted-foreground">Loading the raw dump…</p>}
        {error && (
          <p role="alert" className="text-[13px] text-warn">
            {error}
          </p>
        )}
        {dump && (
          <>
            <p className="text-[13px] text-muted-foreground">
              {read} of 48 data blocks, from the last complete read of the tag. The keys of each sector are never stored.
            </p>
            <div className="max-h-[28rem] overflow-auto rounded-md border bg-muted/30">
              <table aria-label={`Raw dump of ${tagKey}`} className="w-full border-collapse font-mono text-[12px] leading-5 tabular-nums">
                <thead className="sticky top-0 bg-muted text-left font-sans text-muted-foreground">
                  <tr>
                    <th scope="col" className="px-2 py-1 font-normal">
                      Sector
                    </th>
                    <th scope="col" className="px-2 py-1 text-right font-normal">
                      Block
                    </th>
                    <th scope="col" className="px-2 py-1 font-normal">
                      Bytes 0 to 7
                    </th>
                    <th scope="col" className="px-2 py-1 font-normal">
                      Bytes 8 to 15
                    </th>
                    <th scope="col" className="px-2 py-1 font-normal">
                      Text
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.index} data-block={row.index} className={row.index % 4 === 0 ? 'border-t' : undefined}>
                      <td className="px-2 text-muted-foreground">{row.index % 4 === 0 ? row.index / 4 : ''}</td>
                      <td className="px-2 text-right text-muted-foreground">{row.index}</td>
                      {row.kind === 'data' ? (
                        <>
                          <td className="whitespace-pre px-2">
                            <ByteGroup bytes={row.bytes.slice(0, 8)} />
                          </td>
                          <td className="whitespace-pre px-2">
                            <ByteGroup bytes={row.bytes.slice(8)} />
                          </td>
                          <td className="whitespace-pre px-2">{row.bytes.map(charOf).join('')}</td>
                        </>
                      ) : (
                        <td colSpan={3} className="px-2 font-sans italic text-muted-foreground">
                          {NOTE[row.kind]}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
