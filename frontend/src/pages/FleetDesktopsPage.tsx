import { ArrowLeftIcon, MonitorIcon, Trash2Icon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { USER_ONLY } from '../agent/dom'
import { api } from '../api/client'
import { DEFAULT_PORTS, closeDesktop, deleteConnection, readDesktops, reasonOf, type DesktopConnection, type FleetDesktops, type OpenDesktop } from '../api/fleetDesktops'
import { ConnectForm } from '../components/fleet/desktops/ConnectForm'
import { reasonText } from '../components/fleet/desktops/reasons'
import { PageLoading, PageProblem } from '../components/PageState'
import { timeAgo } from '../lib/format'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Spinner } from '@/components/ui/spinner'

const said = (cause: unknown) => reasonText(reasonOf(cause), cause instanceof Error ? cause.message : String(cause))
const keyOf = (connection: DesktopConnection) => connection.id ?? connection.machine_id ?? connection.name
const placeText = ({ protocol, host, port }: Pick<OpenDesktop, 'protocol' | 'host' | 'port'>) => `${protocol.toUpperCase()} · ${host}${port === DEFAULT_PORTS[protocol] ? '' : `:${port}`}`

/**
 * #11899 — `/fleet/desktops`: type a host and a port, or pick a saved connection, and see that
 * machine's desktop over RDP or VNC (`FleetDesktopPage`). The fleet's machines are saved connections
 * from the start. A desktop goes on when its page closes, so the open ones are listed here too, on
 * every device of the person. `?connect=<connection or machine id>` opens that one's form.
 */
export function FleetDesktopsPage() {
  const { read, error, load } = useDesktops()
  const [params, setParams] = useSearchParams()
  const wanted = params.get('connect')
  const chosen = wanted ? read?.connections.find((each) => each.id === wanted || each.machine_id === wanted) : undefined
  const choose = (connection?: DesktopConnection) => setParams(connection ? { connect: keyOf(connection) } : {}, { replace: true })

  if (!read)
    return error ? (
      <PageProblem title="Could not read the remote desktops" message={said(error)}>
        <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
          Try again
        </Button>
      </PageProblem>
    ) : (
      <PageLoading label="Loading the remote desktops" rows={3} />
    )

  return (
    <div className="h-full overflow-y-auto" data-testid="fleet-desktops-page">
      <div className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-8 px-4 py-6">
        <header className="flex flex-col gap-1">
          <Link to="/fleet" className="flex w-fit items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
            Fleet
          </Link>
          <h1 className="text-lg font-semibold tracking-tight">Remote desktops</h1>
          <p className="max-w-prose text-muted-foreground">See and use another computer over RDP or VNC, in any browser, the car's too.</p>
        </header>
        {!read.available ? (
          <p role="status" className="text-sm text-muted-foreground">
            {reasonText('desktops-unset')}
          </p>
        ) : !read.enabled ? (
          <TurnOn onDone={load} />
        ) : (
          <>
            {read.desktops.length > 0 && <OpenDesktops desktops={read.desktops} connections={read.connections} onChange={load} />}
            <section aria-labelledby="desktop-new" className="flex flex-col gap-3">
              <h2 id="desktop-new" className="font-medium">
                Connect to a computer
              </h2>
              <ConnectForm />
            </section>
            <Connections connections={read.connections} onChoose={choose} onChange={load} />
          </>
        )}
      </div>
      <Dialog open={chosen !== undefined && read.enabled} onOpenChange={(open) => !open && choose()}>
        {chosen && (
          <DialogContent className="sm:max-w-xl" {...USER_ONLY}>
            <DialogHeader>
              <DialogTitle>{chosen.name}</DialogTitle>
              <DialogDescription>{chosen.machine_id ? 'A machine of the fleet. What you change here is kept for you.' : 'A connection you saved.'}</DialogDescription>
            </DialogHeader>
            <ConnectForm
              key={keyOf(chosen)}
              connection={chosen}
              onSaved={() => {
                choose()
                void load()
              }}
            />
          </DialogContent>
        )}
      </Dialog>
    </div>
  )
}

function useDesktops() {
  const [read, setRead] = useState<FleetDesktops>()
  const [error, setError] = useState<unknown>()
  const seq = useRef(0)
  const load = useCallback(async () => {
    const mine = ++seq.current
    try {
      const answer = await readDesktops()
      if (mine !== seq.current) return
      setRead(answer)
      setError(undefined)
    } catch (cause) {
      if (mine === seq.current) setError(cause)
    }
  }, [])
  useEffect(() => {
     
    void load()
    // Another device may have opened or closed one meanwhile.
    const shown = () => {
      if (!document.hidden) void load()
    }
    document.addEventListener('visibilitychange', shown)
    return () => document.removeEventListener('visibilitychange', shown)
  }, [load])
  return { read, error, load }
}

/** The setting, where it is needed: a person turns it on here, once. */
function TurnOn({ onDone }: { onDone: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const turnOn = () => {
    setBusy(true)
    setError(undefined)
    api
      .putSettings({ fleet_desktops: true })
      .then(onDone)
      .catch((cause: unknown) => setError(said(cause)))
      .finally(() => setBusy(false))
  }
  return (
    <section aria-labelledby="desktops-off" className="flex flex-col items-start gap-3 rounded-sb border p-4" {...USER_ONLY}>
      <h2 id="desktops-off" className="font-medium">
        Remote desktops are off
      </h2>
      <p className="max-w-prose text-sm text-muted-foreground">
        On, everyone who signs in to ScadBuddy can connect from here to any computer this server can reach, with that computer's own user name and password. You can turn it off again in Settings
        under Administration.
      </p>
      <Button type="button" onClick={turnOn} disabled={busy} aria-busy={busy}>
        {busy && <Spinner />}
        Turn on
      </Button>
      {error && (
        <p role="alert" className="text-sm text-warn">
          {error}
        </p>
      )}
    </section>
  )
}

function OpenDesktops({ desktops, connections, onChange }: { desktops: OpenDesktop[]; connections: DesktopConnection[]; onChange: () => Promise<void> }) {
  const [error, setError] = useState<string>()
  const nameOf = (desktop: OpenDesktop) => connections.find((each) => each.protocol === desktop.protocol && each.host === desktop.host && each.port === desktop.port)?.name ?? desktop.host
  return (
    <section aria-labelledby="desktops-open" className="flex flex-col gap-3">
      <h2 id="desktops-open" className="font-medium">
        Open now
      </h2>
      <ul className="flex flex-col divide-y rounded-sb border">
        {desktops.map((desktop) => {
          const name = nameOf(desktop)
          return (
            <li key={desktop.id} className="flex flex-wrap items-center gap-3 p-3">
              <MonitorIcon aria-hidden="true" className="size-4 text-good" />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium">{name}</span>
                <span className="truncate text-xs text-muted-foreground">
                  {placeText(desktop)} · opened {timeAgo(desktop.opened_at)}
                </span>
              </div>
              <Button asChild size="sm">
                <Link to={`/fleet/desktops/${desktop.id}`} state={{ name }} aria-label={`Show ${name}`}>
                  Show
                </Link>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`Disconnect ${name}`}
                onClick={() => {
                  setError(undefined)
                  closeDesktop(desktop.id)
                    .catch((cause: unknown) => setError(said(cause)))
                    .finally(() => void onChange())
                }}
                {...USER_ONLY}
              >
                Disconnect
              </Button>
            </li>
          )
        })}
      </ul>
      {error && (
        <p role="alert" className="text-sm text-warn">
          {error}
        </p>
      )}
    </section>
  )
}

function Connections({ connections, onChoose, onChange }: { connections: DesktopConnection[]; onChoose: (connection: DesktopConnection) => void; onChange: () => Promise<void> }) {
  const [removing, setRemoving] = useState<DesktopConnection>()
  const [error, setError] = useState<string>()
  return (
    <section aria-labelledby="desktops-saved" className="flex flex-col gap-3">
      <h2 id="desktops-saved" className="font-medium">
        Saved connections
      </h2>
      {connections.length === 0 ? (
        <p className="text-sm text-muted-foreground">None yet. The fleet's machines show here, and so does each connection you save.</p>
      ) : (
        <ul className="flex flex-col divide-y rounded-sb border">
          {connections.map((connection) => (
            <li key={keyOf(connection)} className="flex flex-wrap items-center gap-3 p-3">
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="flex items-center gap-2">
                  <span className="truncate font-medium">{connection.name}</span>
                  {connection.machine_id && <Badge variant="secondary">Fleet</Badge>}
                </span>
                <span className="truncate text-xs text-muted-foreground">
                  {placeText(connection)}
                  {connection.username && ` · ${connection.username}`}
                  {connection.last_used_at && ` · used ${timeAgo(connection.last_used_at)}`}
                </span>
              </div>
              <Button type="button" size="sm" aria-label={`Connect to ${connection.name}`} onClick={() => onChoose(connection)}>
                Connect
              </Button>
              {connection.id && (
                <Button type="button" variant="ghost" size="icon-sm" aria-label={`Delete ${connection.name}`} onClick={() => setRemoving(connection)} {...USER_ONLY}>
                  <Trash2Icon aria-hidden="true" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="text-sm text-warn">
          {error}
        </p>
      )}
      <AlertDialog open={removing !== undefined} onOpenChange={(open) => !open && setRemoving(undefined)}>
        <AlertDialogContent {...USER_ONLY}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {removing?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              {removing?.machine_id ? 'The machine stays in the list, with its own name and address again.' : 'The saved connection goes. The computer itself is not touched.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!removing?.id) return
                setError(undefined)
                deleteConnection(removing.id)
                  .catch((cause: unknown) => setError(said(cause)))
                  .finally(() => void onChange())
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
