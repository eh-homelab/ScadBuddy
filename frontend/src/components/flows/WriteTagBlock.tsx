import { NfcIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import { getLocation, resolveCode } from '../../api/filament'
import { filamentLinks } from '../../lib/filamentLinks'
import { useAsync } from '../../lib/useAsync'
import { NfcSession, nfcSupport } from '../../lib/webNfc'
import { entityParts } from '../entities/api'
import { WritePlaceTag } from '../filament/WritePlaceTag'
import { Button } from '@/components/ui/button'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The place a `write_tag` block names (`"location:<id or L-code>"`); a code is resolved first. */
async function placeOf(entry: string) {
  const { ref } = entityParts(entry)
  let id = ref
  if (!UUID.test(ref)) {
    const found = await resolveCode(ref).catch((cause: unknown) => {
      if (cause instanceof ApiError && cause.status === 404) return null
      throw cause
    })
    if (!found || found.kind !== 'location') throw new Error(`No place has the code ${ref}.`)
    id = found.id
  }
  return getLocation(id)
}

/**
 * #10365 — a task's Write tag button: one tap writes the place label's URL to the place's NFC tag
 * (`WritePlaceTag`, as the place's page does). Where the browser has no Web NFC, it links to the
 * place's page with `?write=tag`, which opens the write at once on a phone that has it.
 */
export function WriteTagBlock({ entry }: { entry: string }) {
  const place = useAsync(() => placeOf(entry), [entry])
  const [nfc] = useState(nfcSupport)
  const [session] = useState(() => (nfc === 'ok' ? new NfcSession() : null))
  const [writing, setWriting] = useState(false)
  useEffect(() => () => session?.stop(), [session])

  if (place.error) {
    return (
      <p role="alert" className="text-[13px] text-warn">
        {place.error.message}
      </p>
    )
  }
  if (!place.data) return <p className="text-[13px] text-muted-foreground">Reading the place…</p>
  const found = place.data
  const page = `${filamentLinks.location(found.id)}?write=tag`

  return (
    <div className="flex flex-col gap-2 text-[13px]">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="min-w-0 flex-1 break-words">
          <span className="font-medium">{found.name}</span> <span className="text-muted-foreground">{found.code}</span>
        </span>
        {session && !writing && (
          <Button type="button" size="sm" aria-label={`Write tag for ${found.name}`} onClick={() => setWriting(true)}>
            <NfcIcon aria-hidden="true" />
            Write tag
          </Button>
        )}
        {!session &&
          (nfc === 'embedded' ? (
            <a href={page} target="_blank" rel="noreferrer" className="underline">
              Write the tag in its own tab
            </a>
          ) : (
            <Link to={page} className="underline">
              Open the place to write its tag
            </Link>
          ))}
      </div>
      {!session && (
        <p className="text-muted-foreground">
          {nfc === 'embedded'
            ? 'A page inside Bambuddy cannot use NFC.'
            : 'Writing a tag needs NFC in the browser: open this task in Chrome on an Android phone.'}
        </p>
      )}
      {session && writing && <WritePlaceTag session={session} place={found} onClose={() => setWriting(false)} />}
    </div>
  )
}
