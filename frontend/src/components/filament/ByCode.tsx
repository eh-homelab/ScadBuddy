import type { ReactNode } from 'react'
import { Link, Navigate, useLocation, useParams } from 'react-router'
import { ApiError } from '../../api/client'
import { resolveCode, type Resolved } from '../../api/filament'
import { codeLabel, codeTarget } from '../../lib/resolvedCode'
import { canonicalCode } from '../../lib/scanMisfit'
import { isScadBuddyCode } from '../../lib/scanSearch'
import { useAsync } from '../../lib/useAsync'

type Kind = Extract<Resolved['kind'], 'spool' | 'location'>

const WORD: Record<Kind, string> = { spool: 'spool', location: 'place' }

/**
 * #8530 — a spool's or a place's page whose `:id` is a code (`S-36`, `s36`, `L-07`). The API's
 * spool and location routes take ids only, so the code is resolved first through
 * `GET /api/v1/codes/{code}`, and the page's id address replaces the code's. Any other `:id`
 * renders `children` as it is. `frame` draws the page's own frame around the lookup's text.
 */
export function ByCode({ kind, frame, children }: { kind: Kind; frame: (body: ReactNode) => ReactNode; children: ReactNode }) {
  const { id = '' } = useParams()
  return isScadBuddyCode(id) ? <Lookup key={id} kind={kind} code={id} frame={frame} /> : children
}

function Lookup({ kind, code, frame }: { kind: Kind; code: string; frame: (body: ReactNode) => ReactNode }) {
  const location = useLocation()
  const found = useAsync(() => resolveCode(code), [code])
  const shown = canonicalCode(code)
  if (found.loading) return frame(<p role="status" className="text-[13px] text-muted-foreground">{`Looking up ${shown}…`}</p>)
  if (found.data?.kind === kind) {
    return <Navigate to={`${codeTarget(found.data)}${location.search}${location.hash}`} state={location.state as unknown} replace />
  }
  const other = found.data
  const unknown = found.error instanceof ApiError && found.error.status === 404
  const text = other
    ? `${other.code} is not a ${WORD[kind]}.`
    : unknown
      ? `No ${WORD[kind]} has the code ${shown}.`
      : `ScadBuddy could not look up ${shown}: ${found.error?.message ?? 'no answer'}. Try again.`
  return frame(
    <div className="flex flex-col gap-2 text-[13px]">
      <p role="alert" className="text-warn">
        {text}
      </p>
      {other && (
        <Link to={codeTarget(other)} className="underline">
          {`Open ${codeLabel(other)}`}
        </Link>
      )}
    </div>,
  )
}
