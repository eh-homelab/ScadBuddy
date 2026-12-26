import { useId, useState } from 'react'
import { useNavigate } from 'react-router'
import { USER_ONLY } from '../../../agent/dom'
import {
  CONNECTION_NAME_MAX,
  DEFAULT_PORTS,
  changedCertificate,
  openDesktop,
  reasonOf,
  saveConnection,
  type DesktopConnection,
  type DesktopProtocol,
  type SaveAs,
} from '../../../api/fleetDesktops'
import { reasonText } from './reasons'
import { SCREENS, screenSize, type Screen } from './screens'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'

/**
 * #11899 — where a remote desktop is and who signs in there: a new one, or a saved `connection`.
 * "Connect" opens it, saves it unless told not to, and goes to its page. "Save" (a saved one only)
 * keeps the changes without connecting. A machine that shows another certificate than last time is
 * asked about before anything is sent to it.
 */
export function ConnectForm({ connection, onSaved, className }: { connection?: DesktopConnection; onSaved?: () => void; className?: string }) {
  const id = useId()
  const navigate = useNavigate()
  const [protocol, setProtocol] = useState<DesktopProtocol>(connection?.protocol ?? 'rdp')
  const [host, setHost] = useState(connection?.host ?? '')
  const [port, setPort] = useState(String(connection?.port ?? DEFAULT_PORTS.rdp))
  const [username, setUsername] = useState(connection?.username ?? '')
  const [domain, setDomain] = useState(connection?.domain ?? '')
  const [password, setPassword] = useState('')
  const [name, setName] = useState(connection?.name ?? '')
  const [keep, setKeep] = useState(true)
  const [screen, setScreen] = useState<Screen>('fit')
  const [more, setMore] = useState(Boolean(connection?.domain))
  const [busy, setBusy] = useState<'connect' | 'save'>()
  const [error, setError] = useState<string>()
  const [certificate, setCertificate] = useState<string>()

  const place = { protocol, host: host.trim(), port: Number(port), username: username.trim(), domain: domain.trim() }
  const portOk = /^\d+$/.test(port) && place.port >= 1 && place.port <= 65535
  const ready = place.host !== '' && portOk && busy === undefined
  const vncName = protocol === 'vnc'

  const pickProtocol = (next: string) => {
    if (next !== 'rdp' && next !== 'vnc') return
    // A port the person typed stays.
    if (port === String(DEFAULT_PORTS[protocol])) setPort(String(DEFAULT_PORTS[next]))
    setProtocol(next)
  }

  const saveAs = (): SaveAs | undefined => {
    if (connection?.id) return { id: connection.id }
    if (connection?.machine_id) return { machine_id: connection.machine_id }
    return keep ? { name: (name.trim() || `${place.host}${place.port === DEFAULT_PORTS[protocol] ? '' : `:${place.port}`}`).slice(0, CONNECTION_NAME_MAX) } : undefined
  }

  const connect = (accepted?: string) => {
    setBusy('connect')
    setError(undefined)
    setCertificate(undefined)
    openDesktop({ ...place, password, ...(accepted ? { certificate: accepted } : {}), ...screenSize(screen, window), save: saveAs() })
      .then(({ desktop, connection: saved }) => navigate(`/fleet/desktops/${desktop.id}`, { state: { name: saved?.name ?? place.host } }))
      .catch((cause: unknown) => {
        setCertificate(changedCertificate(cause))
        setError(reasonText(reasonOf(cause), cause instanceof Error ? cause.message : undefined))
        setBusy(undefined)
      })
  }

  const save = () => {
    setBusy('save')
    setError(undefined)
    saveConnection(connection, name.trim(), place)
      .then(() => onSaved?.())
      .catch((cause: unknown) => setError(reasonText(reasonOf(cause), cause instanceof Error ? cause.message : undefined)))
      .finally(() => setBusy(undefined))
  }

  return (
    <form
      aria-label={connection ? `Connect to ${connection.name}` : 'New connection'}
      onSubmit={(event) => {
        event.preventDefault()
        if (ready) connect()
      }}
      className={cn('flex flex-col gap-4', className)}
      {...USER_ONLY}
    >
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-2">
          <Label id={`${id}-protocol`}>Protocol</Label>
          <ToggleGroup type="single" variant="outline" value={protocol} onValueChange={pickProtocol} aria-labelledby={`${id}-protocol`}>
            <ToggleGroupItem value="rdp" className="px-4">
              RDP
            </ToggleGroupItem>
            <ToggleGroupItem value="vnc" className="px-4">
              VNC
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
        <div className="flex min-w-48 flex-1 flex-col gap-2">
          <Label htmlFor={`${id}-host`}>Host</Label>
          <Input
            id={`${id}-host`}
            value={host}
            onChange={(event) => setHost(event.target.value)}
            placeholder="Name or IP address"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            required
          />
        </div>
        <div className="flex w-24 flex-col gap-2">
          <Label htmlFor={`${id}-port`}>Port</Label>
          <Input id={`${id}-port`} value={port} onChange={(event) => setPort(event.target.value.trim())} inputMode="numeric" autoComplete="off" aria-invalid={!portOk} required />
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-2">
          <Label htmlFor={`${id}-user`}>User name</Label>
          <Input
            id={`${id}-user`}
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            placeholder={vncName ? 'Most VNC servers need none' : undefined}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor={`${id}-password`}>Password</Label>
          <Input
            id={`${id}-password`}
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            aria-describedby={`${id}-password-hint`}
            autoFocus={connection !== undefined}
          />
        </div>
      </div>
      <p id={`${id}-password-hint`} className="text-xs text-muted-foreground">
        ScadBuddy does not save the password{protocol === 'vnc' ? '. Many VNC servers send the picture and the keys unencrypted over your network' : ''}.
      </p>
      {more && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-domain`}>Domain</Label>
            <Input id={`${id}-domain`} value={domain} onChange={(event) => setDomain(event.target.value)} placeholder="Windows domain, if any" autoComplete="off" spellCheck={false} />
          </div>
          {protocol === 'rdp' && (
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-screen`}>Screen size</Label>
              <Select value={screen} onValueChange={(next) => setScreen(next as Screen)}>
                <SelectTrigger id={`${id}-screen`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(SCREENS).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-end gap-3">
        {(connection || keep) && (
          <div className="flex min-w-48 flex-1 flex-col gap-2">
            <Label htmlFor={`${id}-name`}>Name</Label>
            <Input
              id={`${id}-name`}
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={CONNECTION_NAME_MAX}
              placeholder={host.trim() || 'What to call it in the list'}
              autoComplete="off"
            />
          </div>
        )}
        {!connection && (
          <Label htmlFor={`${id}-keep`} className="h-9 gap-2">
            <Switch id={`${id}-keep`} checked={keep} onCheckedChange={setKeep} />
            Save this connection
          </Label>
        )}
      </div>
      {error && !certificate && (
        <p role="alert" className="text-sm text-warn">
          {error}
        </p>
      )}
      {certificate && (
        <div role="alert" className="flex flex-col gap-2 rounded-sb border border-warn/40 bg-warn/10 p-3 text-sm">
          <p>
            {error} That is normal after the machine was set up again. If it was not, another machine may be answering in its place. Your password was not sent.
          </p>
          <p className="font-mono text-xs break-all text-muted-foreground">{certificate}</p>
          <div>
            <Button type="button" variant="outline" size="sm" onClick={() => connect(certificate)}>
              Trust it and connect
            </Button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={!ready} aria-busy={busy === 'connect'}>
          {busy === 'connect' && <Spinner />}
          {busy === 'connect' ? 'Connecting' : 'Connect'}
        </Button>
        {connection && onSaved && (
          <Button type="button" variant="outline" disabled={!ready || name.trim() === ''} aria-busy={busy === 'save'} onClick={save}>
            {busy === 'save' && <Spinner />}
            Save
          </Button>
        )}
        <Button type="button" variant="ghost" aria-expanded={more} onClick={() => setMore((was) => !was)}>
          {more ? 'Fewer options' : 'More options'}
        </Button>
      </div>
    </form>
  )
}
