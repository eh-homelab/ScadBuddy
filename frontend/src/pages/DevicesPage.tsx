import { useId, useState, type FormEvent } from 'react'
import { USER_ONLY } from '../agent/dom'
import { ApiError } from '../api/client'
import { patchDevice, revokeDevice, type Device, type DevicePatch } from '../api/devices'
import { AddDevice } from '../components/devices/AddDevice'
import { LIST_POLL_MS, METHOD_LABEL, PAIRING_POLL_MS, usePolledDevices } from '../components/devices/useDevices'
import { PageLoading } from '../components/PageState'
import { Spinner } from '../components/ui/spinner'
import { timeAgo } from '../lib/format'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

const dayTime = (iso: string) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/**
 * #7905 — the Devices page (spec §The Devices view, plan Task 9): the person's paired devices,
 * each online or offline with when it was last seen, what it can do, when its token expires
 * without use and when the pairing ends; "Add a device" (`AddDevice`) and Revoke.
 */
export function DevicesPage() {
  const [pairingOpen, setPairingOpen] = useState(false)
  const devices = usePolledDevices(pairingOpen ? PAIRING_POLL_MS : LIST_POLL_MS)
  const [confirming, setConfirming] = useState<Device | null>(null)
  const [revoking, setRevoking] = useState(false)
  const [revokeError, setRevokeError] = useState<string | null>(null)

  async function revoke() {
    if (!confirming) return
    setRevoking(true)
    setRevokeError(null)
    try {
      await revokeDevice(confirming.id)
      setConfirming(null)
      // In the background: the list stays on screen, with no skeleton.
      devices.refresh()
    } catch (cause) {
      setRevokeError(cause instanceof ApiError && cause.status === 404 ? 'This device is no longer paired.' : `Could not revoke the device: ${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setRevoking(false)
    }
  }

  const notServed = devices.error instanceof ApiError && devices.error.status === 404

  return (
    <div className="h-full overflow-y-auto" data-testid="devices-page">
      <div className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-6 px-4 py-6">
        <div className="flex flex-col gap-1">
          <h1 className="text-lg font-semibold tracking-tight">Devices</h1>
          <p className="text-muted-foreground">
            A paired phone reads NFC tags, scans codes and takes photos for ScadBuddy. Open the ScadBuddy app on the phone to keep it online.
          </p>
        </div>

        {notServed ? (
          <p role="status" className="text-muted-foreground">
            This ScadBuddy does not have devices yet.
          </p>
        ) : (
          <>
            <AddDevice devices={devices.data} onPairing={setPairingOpen} />
            {devices.loading ? (
              <PageLoading label="Loading devices" rows={2} />
            ) : devices.error && !devices.data ? (
              <div role="alert" className="flex flex-col items-start gap-2">
                <p className="text-warn">Could not read the devices: {devices.error.message}</p>
                <Button type="button" variant="outline" size="sm" onClick={devices.reload}>
                  Try again
                </Button>
              </div>
            ) : devices.data && devices.data.length === 0 ? (
              <p className="text-muted-foreground">No devices are paired. Add a device to use a phone with ScadBuddy.</p>
            ) : (
              <ul aria-label="Paired devices" className="flex flex-col divide-y divide-line rounded-lg border border-line">
                {devices.data?.map((device) => (
                  <DeviceRow key={device.id} device={device} onRevoke={() => setConfirming(device)} onChanged={devices.refresh} />
                ))}
              </ul>
            )}
          </>
        )}

        <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && !revoking && (setConfirming(null), setRevokeError(null))}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{`Revoke ${confirming?.name ?? 'device'}?`}</AlertDialogTitle>
              <AlertDialogDescription>The device stops at once. To use it again, pair it again.</AlertDialogDescription>
            </AlertDialogHeader>
            {revokeError && (
              <p role="alert" className="text-warn">
                {revokeError}
              </p>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={revoking}>Cancel</AlertDialogCancel>
              {/* Not an AlertDialogAction: the dialog stays open until the revoke answers. */}
              <Button variant="destructive" onClick={() => void revoke()} disabled={revoking} aria-busy={revoking} {...USER_ONLY}>
                {revoking ? <Spinner /> : 'Revoke device'}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>
  )
}

function DeviceRow({ device, onRevoke, onChanged }: { device: Device; onRevoke: () => void; onChanged: () => void }) {
  return (
    <li className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="font-medium">{device.name}</h2>
          <OnlineState device={device} />
        </div>
        <p className="text-muted-foreground">
          {device.model}, app {device.app_version}
        </p>
        <ul aria-label={`What ${device.name} can do`} className="flex flex-wrap gap-1.5">
          {device.capabilities.map((method) => (
            <li key={method} className="rounded-md border border-line px-2 py-0.5 text-xs">
              {METHOD_LABEL[method] ?? method}
            </li>
          ))}
        </ul>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <dt>Expires if not used</dt>
          <dd>{device.expires_at ? dayTime(device.expires_at) : 'Not stated'}</dd>
          <dt>Pairing ends</dt>
          <dd>{device.hard_cap_at ? dayTime(device.hard_cap_at) : 'Not stated'}</dd>
        </dl>
        <FlowQuestions device={device} onChanged={onChanged} />
      </div>
      <div>
        <Button type="button" variant="outline" size="sm" onClick={onRevoke} aria-label={`Revoke ${device.name}`} {...USER_ONLY}>
          Revoke
        </Button>
      </div>
    </li>
  )
}

/** The places a person types, one list: comma or line separated, each trimmed, none empty. */
const parsePlaces = (text: string) => [...new Set(text.split(/[,\n]/).map((one) => one.trim()).filter(Boolean))]

/**
 * #8574 — whether this phone shows and answers the flow questions its owner may answer, and
 * at which places. Off cuts the phone off without unpairing it; Settings › Assistant › Flow answerers' questions
 * turns it off for every phone.
 */
function FlowQuestions({ device, onChanged }: { device: Device; onChanged: () => void }) {
  const ids = useId()
  const [on, setOn] = useState(device.tasks_enabled)
  const [places, setPlaces] = useState(device.places.join(', '))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  // The device as the list last gave it. When a later fetch brings other values (a change made
  // in another tab, or this page's own save), they show here; the places field keeps an edit
  // the person has not saved.
  const listPlaces = device.places.join(', ')
  const [listed, setListed] = useState({ on: device.tasks_enabled, places: listPlaces })
  if (listed.on !== device.tasks_enabled || listed.places !== listPlaces) {
    setListed({ on: device.tasks_enabled, places: listPlaces })
    if (!saving) setOn(device.tasks_enabled)
    if (places === listed.places) setPlaces(listPlaces)
  }

  async function save(patch: DevicePatch, done: string) {
    setSaving(true)
    setError(null)
    setSaved(null)
    try {
      const next = await patchDevice(device.id, patch)
      setOn(next.tasks_enabled)
      setPlaces(next.places.join(', '))
      setSaved(done)
      onChanged()
    } catch (cause) {
      setOn(device.tasks_enabled)
      setError(`Could not save: ${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setSaving(false)
    }
  }

  function savePlaces(event: FormEvent) {
    event.preventDefault()
    void save({ places: parsePlaces(places) }, 'Places saved.')
  }

  return (
    <div className="mt-1 flex flex-col gap-2 border-t border-line pt-3" {...USER_ONLY}>
      <div className="flex items-start gap-3">
        <Switch
          id={`${ids}-on`}
          checked={on}
          disabled={saving}
          aria-describedby={`${ids}-help`}
          onCheckedChange={(next) => {
            setOn(next)
            void save({ tasks_enabled: next }, next ? 'Flow questions are on.' : 'Flow questions are off.')
          }}
        />
        <div className="flex flex-col gap-0.5">
          <label htmlFor={`${ids}-on`} className="font-medium">
            Flow questions
          </label>
          <p id={`${ids}-help`} className="text-xs text-muted-foreground">
            The phone shows the questions your flows ask you, and you answer them on it.
          </p>
        </div>
      </div>
      {on && (
        <form onSubmit={savePlaces} className="flex flex-col gap-1.5 sm:flex-row sm:items-end sm:gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <label htmlFor={`${ids}-places`} className="text-xs">
              Only these places (empty: all)
            </label>
            <Input id={`${ids}-places`} value={places} placeholder="L-7, Bench" onChange={(event) => setPlaces(event.target.value)} disabled={saving} />
          </div>
          <Button type="submit" variant="outline" size="sm" disabled={saving} aria-busy={saving}>
            {saving ? <Spinner /> : 'Save places'}
          </Button>
        </form>
      )}
      {error ? (
        <p role="alert" className="text-xs text-warn">
          {error}
        </p>
      ) : (
        saved && (
          <p role="status" className="text-xs text-muted-foreground">
            {saved}
          </p>
        )
      )}
    </div>
  )
}

/**
 * Online, online with the app behind (it gets no call until the app is in front, #8574), or
 * offline with when the device was last seen.
 */
export function OnlineState({ device }: { device: Device }) {
  const behind = device.online && !device.in_front
  return (
    <span className="flex items-center gap-1.5 text-xs" title={behind ? 'Open the ScadBuddy app on the phone to read or scan from here.' : undefined}>
      <span aria-hidden="true" className={cn('size-2 rounded-full', behind ? 'border border-ok bg-transparent' : device.online ? 'bg-ok' : 'bg-faint')} />
      <span className={cn(device.online && !behind ? 'text-ok' : 'text-muted-foreground')}>
        {behind ? 'Online, app behind' : device.online ? 'Online' : 'Offline'}
        {!device.online && device.last_seen_at && `, last seen ${timeAgo(device.last_seen_at)}`}
        {!device.online && !device.last_seen_at && ', never seen'}
      </span>
    </span>
  )
}
