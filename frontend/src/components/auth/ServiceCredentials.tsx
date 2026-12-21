import { useState } from 'react'
import { USER_ONLY } from '../../agent/dom'
import { api } from '../../api/client'
import type {
  CredentialProof,
  LegacyCaller,
  ServiceCaller,
  ServiceCallerView,
  ServiceCredentialView,
} from '../../api/types'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { timeAgo } from '../../lib/format'
import { useAsync } from '../../lib/useAsync'

// #4975 phase 4 — Settings › Access & security › Service credentials (spec 2026-11-01 §7.2): the bearer
// credentials the API issues each service. Never a secret: created, expires, last used, with
// revoke. The agent reads a sealed one, rotated on its own and by "Rotate now"; the other callers
// exchange a proof for each, listed here to be revoked (#5298, #5282, #6133). Each credential
// names how its caller proved itself and the pod it was issued to; a pod's credentials are revoked
// together, and a caller is suspended and resumed whole (spec 2026-11-05 §6.5, #5499).

/** Each caller's section heading, in the order shown; tsc names a caller left out. */
const LABELS = {
  agent: 'Agent',
  print: 'Print worker',
  projects: 'Projects worker',
  render: 'Render worker',
  storefront: 'Storefront',
  intake: 'Intake worker',
  'profile-fetch': 'Profile fetch worker',
  camera: 'Camera recorders',
  'camera-relay': 'Camera relay',
  fleet: 'Fleet chat server',
  'fleet-rotator': 'Machine service',
  inventory: 'Inventory service',
} satisfies Record<ServiceCaller, string>

const CALLERS = Object.keys(LABELS) as ServiceCaller[]

/** The callers that read a sealed credential, the only ones "Rotate now" takes. */
const LEGACY: readonly ServiceCaller[] = ['agent'] satisfies LegacyCaller[]
const isLegacy = (caller: ServiceCaller): caller is LegacyCaller => LEGACY.includes(caller)

const PROOFS: Record<CredentialProof, string> = {
  legacy: 'Sealed credential',
  k8s: 'Kubernetes service account',
  bootstrap: 'Bootstrap token',
  inprocess: 'Issued inside the API',
}

const day = (iso: string) => new Date(iso).toLocaleDateString()

type Confirming =
  | { kind: 'pod'; podUid: string; podName: string | null; label: string }
  | { kind: 'suspend' | 'resume'; caller: ServiceCaller; label: string }

export function ServiceCredentials() {
  const listed = useAsync(() => api.listServiceCredentials(), [])
  const callersListed = useAsync(() => api.listServiceCallers(), [])
  const [rows, setRows] = useState<ServiceCredentialView[] | null>(null)
  const [callerRows, setCallerRows] = useState<ServiceCallerView[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<Confirming | null>(null)
  const [confirmError, setConfirmError] = useState<string | null>(null)
  /** The callers whose expired and revoked credentials are shown: thousands pile up. */
  const [withEnded, setWithEnded] = useState<ReadonlySet<string>>(new Set())
  /** Revoked here: still shown, so the click's result stays in view. */
  const [revokedHere, setRevokedHere] = useState<ReadonlySet<string>>(new Set())
  /** Listed while folded: a live row, or one revoked in this view. */
  const kept = (row: ServiceCredentialView) => row.live || revokedHere.has(row.id)
  const shown = rows ?? listed.data ?? []
  /** The first list read is out: an empty list is not yet "none issued". */
  const loading = rows === null && listed.loading
  const callers = callerRows ?? callersListed.data

  const keepInView = (ids: string[]) => setRevokedHere((current) => new Set([...current, ...ids]))

  async function run(key: string, action: () => Promise<ServiceCredentialView[]>) {
    setBusy(key)
    setError(null)
    try {
      setRows(await action())
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(null)
    }
  }

  function ask(next: Confirming) {
    setConfirmError(null)
    setConfirming(next)
  }

  async function confirm() {
    if (!confirming) return
    setBusy('confirm')
    setConfirmError(null)
    try {
      if (confirming.kind === 'pod') {
        const ended = shown.filter((row) => row.live && row.pod_uid === confirming.podUid).map((row) => row.id)
        const next = await api.revokePodServiceCredentials(confirming.podUid)
        keepInView(ended)
        setRows(next)
      } else {
        const { caller } = confirming
        const ended = shown.filter((row) => row.live && row.caller === caller).map((row) => row.id)
        const next =
          confirming.kind === 'suspend' ? await api.suspendServiceCaller(caller) : await api.resumeServiceCaller(caller)
        setCallerRows(next)
        if (confirming.kind === 'suspend') keepInView(ended)
        // The write has answered: the dialog closes, so a failed list read below cannot
        // offer the same write again (#10946).
        setConfirming(null)
        setError(null)
        try {
          setRows(await api.listServiceCredentials())
        } catch (err) {
          setError((err as Error).message)
        }
        return
      }
      setConfirming(null)
    } catch (err) {
      setConfirmError((err as Error).message)
    } finally {
      setBusy(null)
    }
  }

  if (listed.error && !rows) {
    return (
      <p role="alert" className="text-sm text-warn">
        {listed.error.message}
      </p>
    )
  }

  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">
        Issued and rotated by ScadBuddy. The agent's each last 30 days and the next is issued a week before, so a
        rotation never cuts it off; revoking the last live one issues a replacement at once.
        The other services exchange a proof for each credential, which lasts 15 minutes; a revoked one is replaced at
        the service's next exchange. A suspended service gets no credential until you resume it.
      </p>
      {callersListed.error && !callerRows && (
        <p role="alert" className="text-sm text-warn">
          Could not read which services are suspended: {callersListed.error.message}
        </p>
      )}
      {CALLERS.map((caller) => {
        const label = LABELS[caller]
        const held = callers?.find((row) => row.caller === caller)
        const suspendedAt = held?.suspended_at ?? null
        const own = shown.filter((row) => row.caller === caller)
        const ended = own.filter((row) => !kept(row)).length
        const showEnded = withEnded.has(caller)
        const listedRows = showEnded ? own : own.filter(kept)
        return (
          <section key={caller} aria-label={label} className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h4 className="text-sm">{label}</h4>
                {suspendedAt && <Badge variant="destructive">Suspended</Badge>}
              </div>
              <div className="flex items-center gap-2">
                {isLegacy(caller) && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy !== null || suspendedAt !== null}
                    onClick={() => void run(`rotate-${caller}`, () => api.rotateServiceCredential(caller))}
                    {...USER_ONLY}
                  >
                    Rotate now
                  </Button>
                )}
                {held && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => ask({ kind: suspendedAt ? 'resume' : 'suspend', caller, label })}
                    {...USER_ONLY}
                  >
                    {suspendedAt ? 'Resume' : 'Suspend'}
                  </Button>
                )}
              </div>
            </div>
            {suspendedAt && (
              <p className="text-xs text-muted-foreground">
                Suspended {timeAgo(suspendedAt)}
                {held?.suspended_by ? ` by ${held.suspended_by}` : ''}. Its exchanges are refused.
              </p>
            )}
            <ul className="divide-y rounded-md border" aria-label={`${label} credentials`}>
              {own.length === 0 && (
                <li className="px-3 py-2 text-sm text-muted-foreground">{loading ? 'Loading credentials…' : 'None issued.'}</li>
              )}
              {own.length > 0 && listedRows.length === 0 && (
                <li className="px-3 py-2 text-sm text-muted-foreground">None live.</li>
              )}
              {listedRows.map((row) => {
                const podUid = row.pod_uid
                return (
                  <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                    <div className="min-w-0">
                      <p className="sb-num">
                        {row.id}
                        {!row.live && (
                          <span className="ml-2 text-xs text-muted-foreground">{row.revoked_at ? 'revoked' : 'expired'}</span>
                        )}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        created {day(row.created_at)} · expires {day(row.expires_at)} · {row.last_used_at ? `last used ${timeAgo(row.last_used_at)}` : 'never used'}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {PROOFS[row.proof]}
                        {row.pod_name && `, pod ${row.pod_name}`}
                        {row.machine && `, on ${row.machine}`}
                      </p>
                      {podUid && (
                        <p className="break-all text-xs text-muted-foreground">
                          Pod UID <span className="sb-num">{podUid}</span>
                        </p>
                      )}
                    </div>
                    {row.live && (
                      <div className="flex flex-wrap gap-2">
                        {podUid && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy !== null}
                            onClick={() => ask({ kind: 'pod', podUid, podName: row.pod_name, label })}
                            {...USER_ONLY}
                          >
                            Revoke this pod's credentials
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy !== null}
                          onClick={() =>
                            void run(row.id, async () => {
                              const next = await api.revokeServiceCredential(row.id)
                              keepInView([row.id])
                              return next
                            })
                          }
                          {...USER_ONLY}
                        >
                          Revoke
                        </Button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
            {ended > 0 && (
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={showEnded}
                onClick={() =>
                  setWithEnded((current) => {
                    const next = new Set(current)
                    if (showEnded) next.delete(caller)
                    else next.add(caller)
                    return next
                  })
                }
              >
                {showEnded ? `Hide ${ended} expired or revoked` : `Show ${ended} expired or revoked`}
              </Button>
            )}
          </section>
        )
      })}
      {error && (
        <p role="alert" className="text-sm text-warn">
          {error}
        </p>
      )}
      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && busy !== 'confirm' && setConfirming(null)}>
        <AlertDialogContent>
          {confirming && <ConfirmText confirming={confirming} />}
          {confirmError && (
            <p role="alert" className="text-sm text-warn">
              {confirmError}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy === 'confirm'}>Cancel</AlertDialogCancel>
            {/* Not an AlertDialogAction: the dialog stays open until the request answers. */}
            <Button
              variant={confirming?.kind === 'resume' ? 'default' : 'destructive'}
              onClick={() => void confirm()}
              disabled={busy === 'confirm'}
              {...USER_ONLY}
            >
              {busy === 'confirm' ? <Spinner /> : confirmLabel(confirming)}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function confirmLabel(confirming: Confirming | null): string {
  if (confirming?.kind === 'pod') return 'Revoke the pod’s credentials'
  if (confirming?.kind === 'resume') return 'Resume'
  return 'Suspend'
}

function ConfirmText({ confirming }: { confirming: Confirming }) {
  if (confirming.kind === 'pod') {
    return (
      <AlertDialogHeader>
        <AlertDialogTitle>{`Revoke every credential of ${confirming.podName ?? confirming.podUid}?`}</AlertDialogTitle>
        <AlertDialogDescription>
          Each live {confirming.label.toLowerCase()} credential issued to this pod stops working at once. The pod can
          still exchange its proof for a new one: delete the pod too, so its token fails review.
        </AlertDialogDescription>
      </AlertDialogHeader>
    )
  }
  if (confirming.kind === 'suspend') {
    return (
      <AlertDialogHeader>
        <AlertDialogTitle>{`Suspend the ${confirming.label.toLowerCase()}?`}</AlertDialogTitle>
        <AlertDialogDescription>
          ScadBuddy revokes each credential it holds and refuses its exchanges until you resume it. The service cannot
          reach ScadBuddy meanwhile.
        </AlertDialogDescription>
      </AlertDialogHeader>
    )
  }
  return (
    <AlertDialogHeader>
      <AlertDialogTitle>{`Resume the ${confirming.label.toLowerCase()}?`}</AlertDialogTitle>
      <AlertDialogDescription>
        {isLegacy(confirming.caller)
          ? 'ScadBuddy issues it a new credential now.'
          : 'It gets a new credential at its next exchange.'}
      </AlertDialogDescription>
    </AlertDialogHeader>
  )
}
