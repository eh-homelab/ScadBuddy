import { PlusIcon, XIcon } from 'lucide-react'
import { useState } from 'react'
import { putLineLinks, type InvoiceLine } from '../../../api/purchasing'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { countText } from './invoiceLines'
import { message } from './priceFormat'

const ENTITY = /^[a-z_]{1,40}:.+$/

/**
 * #9006 K3 — a confirmed line's links to other entities (`printer:<id>`, `order:<id>`), each
 * with an optional share. They can still change after the confirm: "Edit links" saves the whole
 * list through `PUT /inventory/invoice-lines/{id}/links`.
 */
export function LineLinks({ line, onSaved }: { line: Pick<InvoiceLine, 'id' | 'position' | 'links'>; onSaved?: () => void }) {
  const [links, setLinks] = useState(line.links)
  const [editing, setEditing] = useState<{ entity: string; share: string }[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function save() {
    if (!editing) return
    const rows = editing.filter((row) => row.entity.trim())
    if (rows.some((row) => !ENTITY.test(row.entity.trim()))) return setError('Name each entity as kind:id, such as printer:3.')
    const shared = rows.filter((row) => row.share.trim()).length
    if (shared && shared !== rows.length) return setError('Give every link a share, or none.')
    setBusy(true)
    setError(null)
    try {
      setLinks(await putLineLinks(line.id, rows.map((row) => ({ entity: row.entity.trim(), share: row.share.trim() || null }))))
      setEditing(null)
      onSaved?.()
    } catch (failure) {
      setError(message(failure, 'The links were not saved. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  if (!editing)
    return (
      <div className="flex flex-col items-start gap-1 text-[12px]">
        {links.length === 0 ? (
          <span className="text-muted-foreground">No links</span>
        ) : (
          <ul>
            {links.map((link) => (
              <li key={link.id}>
                {link.entity}
                {link.share && <span className="text-muted-foreground"> × {countText(link.share)}</span>}
              </li>
            ))}
          </ul>
        )}
        <button type="button" className="underline underline-offset-4" aria-label={`Edit links, line ${line.position}`} onClick={() => setEditing(links.map((link) => ({ entity: link.entity, share: link.share ?? '' })))}>
          Edit links
        </button>
      </div>
    )

  return (
    <div className="flex min-w-56 flex-col gap-1 text-[12px]">
      {editing.map((row, at) => (
        <div key={at} className="flex gap-1">
          <Input className="h-7 px-2 text-[12px]" aria-label={`Entity ${at + 1}, line ${line.position}`} placeholder="printer:3" value={row.entity} onChange={(e) => setEditing(editing.map((one, i) => (i === at ? { ...one, entity: e.target.value } : one)))} />
          <Input className="h-7 w-16 px-2 text-[12px]" aria-label={`Share ${at + 1}, line ${line.position}`} placeholder="Share" value={row.share} onChange={(e) => setEditing(editing.map((one, i) => (i === at ? { ...one, share: e.target.value } : one)))} />
          <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove link ${at + 1}`} onClick={() => setEditing(editing.filter((_, i) => i !== at))}>
            <XIcon aria-hidden />
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap gap-1">
        <Button type="button" variant="outline" size="sm" onClick={() => setEditing([...editing, { entity: '', share: '' }])}>
          <PlusIcon aria-hidden />
          Add link
        </Button>
        <Button type="button" size="sm" disabled={busy} onClick={() => void save()}>
          Save links
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => (setEditing(null), setError(null))}>
          Cancel
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-warn">
          {error}
        </p>
      )}
    </div>
  )
}
