import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { USER_ONLY } from '../../agent/dom'
import { api, ApiError, mayHaveRun, newRequestId } from '../../api/client'
import type { MakerWorldImported, MakerWorldImportRequest, MakerWorldResolved } from '../../api/types'
import { Spinner } from '../ui/spinner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'

/** One print profile of a design, read from MakerWorld's own record as Bambuddy passed it on. */
interface MakerWorldProfile {
  profileId: number
  title: string
  /** How many filaments the profile prints with, when MakerWorld says. */
  colours: number | null
  needsAms: boolean
  /** The printer the profile was made for, when MakerWorld names one. */
  printer: string | null
}

type Fields = { [key: string]: unknown }

function text(record: Fields | undefined, key: string): string | null {
  const value = record?.[key]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function count(record: Fields | undefined, key: string): number | null {
  const value = record?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** The profiles an import can take: each instance with a `profileId`, in MakerWorld's order. */
function profilesOf(resolved: MakerWorldResolved): MakerWorldProfile[] {
  const profiles: MakerWorldProfile[] = []
  for (const instance of resolved.instances as Fields[]) {
    const profileId = count(instance, 'profileId')
    if (profileId === null || !Number.isInteger(profileId) || profileId < 1) continue
    if (profiles.some((profile) => profile.profileId === profileId)) continue
    const compatibility = instance.compatibility as Fields | undefined
    profiles.push({
      profileId,
      title: text(instance, 'title') ?? `Profile ${profileId}`,
      colours: count(instance, 'materialCnt'),
      needsAms: instance.needAms === true,
      printer: text(compatibility, 'devProductName'),
    })
  }
  return profiles
}

/** The profile picked first: the one the link names, else MakerWorld's first. */
function firstPick(resolved: MakerWorldResolved, profiles: MakerWorldProfile[]): number | null {
  const linked = resolved.profile_id ?? null
  if (linked !== null && profiles.some((profile) => profile.profileId === linked)) return linked
  return profiles[0]?.profileId ?? null
}

function profileNotes(profile: MakerWorldProfile): string {
  const notes: string[] = []
  if (profile.colours !== null) notes.push(profile.colours === 1 ? '1 filament' : `${profile.colours} filaments`)
  if (profile.needsAms) notes.push('needs an AMS')
  if (profile.printer) notes.push(`made for the ${profile.printer}`)
  return notes.join(', ')
}

function failure(caught: unknown): string {
  return caught instanceof ApiError ? caught.detail : String(caught)
}

interface Props {
  open: boolean
  onClose: () => void
  /** The folder the page shows, which the file goes into; null at the top level. */
  folder: { id: number; label: string } | null
  /** Told once an import ended, so the page lists the file. */
  onImported: (imported: MakerWorldImported) => void
}

type Step =
  | { kind: 'link' }
  | { kind: 'pick'; resolved: MakerWorldResolved; profiles: MakerWorldProfile[] }
  | { kind: 'done'; imported: MakerWorldImported }

/**
 * #8585 — import a MakerWorld model into the library: a link, then the design and its
 * print profiles, then the import, which Bambuddy downloads with its Bambu Cloud sign-in
 * and the server follows as an operation until the file is in the library.
 */
export function MakerWorldImportDialog({ open, onClose, folder, onImported }: Props) {
  const [url, setUrl] = useState('')
  const [step, setStep] = useState<Step>({ kind: 'link' })
  const [picked, setPicked] = useState<number | null>(null)
  const [busy, setBusy] = useState<'resolving' | 'importing' | null>(null)
  const [error, setError] = useState<string | null>(null)
  // One key per pick of a profile, kept after a failure only when that import may still
  // have run (`mayHaveRun`): the next Import press then follows it instead of starting a
  // second one. Any other failure gets a new key, so the next press starts a new import.
  const [key, setKey] = useState(newRequestId)
  // Each open and each lookup takes a new number; a lookup's answer is shown only while its
  // number is the newest, so a lookup that answers after a reopen or a later lookup is dropped.
  const lookup = useRef(0)

  useEffect(() => {
    if (!open) return
    lookup.current += 1
    setUrl('')
    setStep({ kind: 'link' })
    setPicked(null)
    setBusy(null)
    setError(null)
    setKey(newRequestId())
  }, [open])

  async function resolve(event: FormEvent) {
    event.preventDefault()
    const link = url.trim()
    if (!link || busy) return
    const mine = ++lookup.current
    setBusy('resolving')
    setError(null)
    // The design on screen is the last link's; a new lookup takes it away, so Import never
    // imports a design the link field no longer names.
    setStep({ kind: 'link' })
    setPicked(null)
    try {
      const resolved = await api.makerworldResolve(link)
      if (mine !== lookup.current) return
      const profiles = profilesOf(resolved)
      setStep({ kind: 'pick', resolved, profiles })
      setPicked(firstPick(resolved, profiles))
      setKey(newRequestId())
    } catch (caught) {
      if (mine === lookup.current) setError(failure(caught))
    } finally {
      if (mine === lookup.current) setBusy(null)
    }
  }

  function editLink(next: string) {
    setUrl(next)
    if (step.kind !== 'pick') return
    setStep({ kind: 'link' })
    setPicked(null)
    setError(null)
  }

  async function importPicked() {
    if (step.kind !== 'pick' || picked === null || busy) return
    const body: MakerWorldImportRequest = { model_id: step.resolved.model_id, profile_id: picked }
    // The page's folders are the library `library` names: ScadBuddy's own on native, else Bambuddy's.
    if (folder) {
      if (step.resolved.library === 'native') body.folder_id = folder.id
      else body.bambuddy_folder_id = folder.id
    }
    setBusy('importing')
    setError(null)
    try {
      const imported = await api.makerworldImport(body, key)
      setStep({ kind: 'done', imported })
      onImported(imported)
    } catch (caught) {
      setError(failure(caught))
      if (!mayHaveRun(caught)) setKey(newRequestId())
    } finally {
      setBusy(null)
    }
  }

  function pick(profileId: number) {
    setPicked(profileId)
    setKey(newRequestId())
  }

  function close() {
    if (busy === 'importing') return
    onClose()
  }

  const destination = (library: MakerWorldResolved['library']) =>
    folder ? folder.label : library === 'native' ? 'a MakerWorld folder at the top level' : "Bambuddy's MakerWorld folder"

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent className="sm:max-w-lg" data-testid="makerworld-import">
        <DialogHeader>
          <DialogTitle>Import from MakerWorld</DialogTitle>
          <DialogDescription>
            Bambuddy downloads the print profile you pick with its Bambu Cloud sign-in, and the file goes into the
            library.
          </DialogDescription>
        </DialogHeader>

        {step.kind !== 'done' && (
          <form onSubmit={resolve} className="flex items-end gap-2">
            <div className="grid min-w-0 flex-1 gap-1.5">
              <Label htmlFor="makerworld-link">MakerWorld link</Label>
              <Input
                id="makerworld-link"
                type="text"
                inputMode="url"
                placeholder="https://makerworld.com/en/models/…"
                value={url}
                disabled={busy !== null}
                onChange={(event) => editLink(event.target.value)}
              />
            </div>
            <Button type="submit" variant={step.kind === 'link' ? 'default' : 'outline'} disabled={!url.trim() || busy !== null}>
              {busy === 'resolving' && <Spinner />}
              Look up
            </Button>
          </form>
        )}

        {step.kind === 'pick' && (
          <div className="grid gap-3" data-testid="makerworld-design">
            <div className="grid gap-0.5">
              <p className="font-medium">{text(step.resolved.design, 'title') ?? `Model ${step.resolved.model_id}`}</p>
              {text(step.resolved.design.designCreator as Fields | undefined, 'name') && (
                <p className="text-sm text-muted-foreground">
                  by {text(step.resolved.design.designCreator as Fields | undefined, 'name')}
                </p>
              )}
            </div>
            {step.resolved.already_imported_library_ids.length > 0 && (
              <p className="text-sm text-muted-foreground" data-testid="makerworld-earlier">
                An earlier import of this model is in the library:{' '}
                {step.resolved.already_imported_library_ids.map((id, at) => (
                  <span key={id}>
                    {at > 0 && ', '}
                    <Link
                      to={`/library?file=${id}`}
                      className="text-primary underline underline-offset-4 aria-disabled:pointer-events-none aria-disabled:opacity-60"
                      aria-disabled={busy === 'importing' || undefined}
                      tabIndex={busy === 'importing' ? -1 : undefined}
                      onClick={(event) => {
                        // The dialog stays open while a download runs, as Cancel and Escape do.
                        if (busy === 'importing') event.preventDefault()
                        else onClose()
                      }}
                    >
                      file {id}
                    </Link>
                  </span>
                ))}
                . A profile imported before downloads nothing again.
              </p>
            )}
            {step.profiles.length === 0 ? (
              <p role="alert" className="text-sm text-destructive">
                MakerWorld lists no print profile for this model, so there is nothing to import.
              </p>
            ) : (
              <fieldset className="grid gap-1.5">
                <legend className="mb-1 text-sm font-medium">Print profile</legend>
                <RadioGroup
                  value={picked === null ? '' : String(picked)}
                  onValueChange={(value) => pick(Number(value))}
                  disabled={busy !== null}
                  className="max-h-64 gap-1 overflow-y-auto"
                >
                  {step.profiles.map((profile) => {
                    const id = `makerworld-profile-${profile.profileId}`
                    const notes = profileNotes(profile)
                    return (
                      <div key={profile.profileId} className="flex items-start gap-2.5 rounded-md px-2 py-1.5 has-[[data-state=checked]]:bg-muted">
                        <RadioGroupItem id={id} value={String(profile.profileId)} className="mt-0.5" />
                        <Label htmlFor={id} className="grid gap-0.5 font-normal">
                          <span>{profile.title}</span>
                          {notes && <span className="text-xs text-muted-foreground">{notes}</span>}
                        </Label>
                      </div>
                    )
                  })}
                </RadioGroup>
              </fieldset>
            )}
            <p className="text-sm text-muted-foreground">Into {destination(step.resolved.library)}.</p>
          </div>
        )}

        {step.kind === 'done' && (
          <div className="grid gap-1" role="status" data-testid="makerworld-imported">
            <p className="font-medium">
              {step.imported.was_existing ? 'Already in the library' : 'Imported'}: {step.imported.filename}
            </p>
            {step.imported.was_existing && (
              <p className="text-sm text-muted-foreground">Nothing new was downloaded or stored.</p>
            )}
          </div>
        )}

        {busy === 'importing' && (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> Downloading from MakerWorld. This can take a few minutes.
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        <DialogFooter>
          {step.kind === 'done' ? (
            <>
              <Button variant="outline" onClick={onClose}>
                Done
              </Button>
              <Button asChild>
                <Link to={`/library?file=${step.imported.library_file_id}`} onClick={onClose}>
                  Open the file
                </Link>
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={close} disabled={busy === 'importing'}>
                Cancel
              </Button>
              {step.kind === 'pick' && step.profiles.length > 0 && (
                <Button {...USER_ONLY} onClick={importPicked} disabled={picked === null || busy !== null}>
                  {busy === 'importing' && <Spinner />}
                  Import
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
