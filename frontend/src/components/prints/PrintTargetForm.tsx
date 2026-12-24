import { useCallback, useMemo, useRef, useState } from 'react'
import { ApiError, api } from '../../api/client'
import type { LibraryFileSuggestion, ModelSuggestion, PrintTargetRequest } from '../../api/types'
import { isNativeFileId } from '../../lib/associations'
import { useAsync } from '../../lib/useAsync'
import { LibraryFilePicker, type FileCheck } from '../library/LibraryFilePicker'
import type { ChosenFile } from '../library/libraryPick'
import { errorText } from './PrintSourceChoice'
import { Button } from '@/components/ui/button'
import { DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

/** The 404 of an import onto a file that is gone (backend `api/print_imports.py`, #7335). */
const LIBRARY_FILE_GONE = 'https://scadbuddy.dev/problems/print-imports/library-file-gone'

/** The live file a gone-file 404 names, if it names one. */
function replacementOf(caught: ApiError): LibraryFileSuggestion | null {
  return (caught.problem['replacement'] as LibraryFileSuggestion | null | undefined) ?? null
}

const NEW = 'new'
const EXISTING = 'existing'
const FILE = 'file'

/**
 * What an imported print is a print of: a model that exists (the suggested ones first), a new
 * mesh model made from the 3MF, or (#6394, on ScadBuddy's own library) a library file, the
 * files whose name matches the job first. Import print shows it for an archive and, #11567,
 * for a LAN-only printer's print, so both have the same choices.
 */
export function PrintTargetForm({
  printName,
  suggested,
  files,
  readFiles,
  sourceReady,
  newRefusal,
  busy,
  onBusy,
  onSubmit,
}: {
  /** The job's name, a new model's first name. */
  printName: string
  suggested: ModelSuggestion[]
  /** The library files the job's name suggests. */
  files: LibraryFileSuggestion[]
  /** Reads `files` again, once one is found deleted or replaced. */
  readFiles: () => Promise<LibraryFileSuggestion[]>
  /** Whether the print has a source to import from. */
  sourceReady: boolean
  /** Why that source cannot make a new model, when it cannot. */
  newRefusal: string | null
  busy: boolean
  onBusy: (busy: boolean) => void
  /** Links the print; a refusal it throws is shown here. */
  onSubmit: (target: PrintTargetRequest) => Promise<void>
}) {
  const models = useAsync(() => api.listModels(), [])
  // #6394: a library file is a target only on ScadBuddy's own library.
  const settings = useAsync(() => api.getSettings(), [])
  const native = settings.data?.library_backend === 'native'

  const modelChoices = useMemo(() => {
    const first = new Set(suggested.map((m) => m.slug))
    const rest = (models.data ?? []).filter((m) => !first.has(m.slug)).map((m) => ({ slug: m.slug, name: m.name }))
    return [...suggested, ...rest]
  }, [suggested, models.data])
  const [target, setTarget] = useState<string | null>(null)
  const slug = target ?? suggested[0]?.slug ?? ''
  const [mode, setMode] = useState(EXISTING)
  const [name, setName] = useState(printName)
  const [error, setError] = useState<string | null>(null)
  // What the check on focus said of the chosen file. Apart from `error`, so a check that passes clears no import's error.
  const [checkError, setCheckError] = useState<string | null>(null)

  // #7335: files found deleted or replaced since the list was read, and the suggestions read after.
  const [goneIds, setGoneIds] = useState<ReadonlySet<number>>(new Set())
  const [gone, setGone] = useState<{ file: LibraryFileSuggestion; replacement: LibraryFileSuggestion | null } | null>(null)
  const [freshFiles, setFreshFiles] = useState<LibraryFileSuggestion[] | null>(null)
  const suggestedFiles = useMemo(
    () => (freshFiles ?? files).filter((f) => !goneIds.has(f.id)),
    [freshFiles, files, goneIds],
  )
  const [pickedFile, setPickedFile] = useState<LibraryFileSuggestion | null>(null)
  // A gone file is never swapped for the next suggestion: the person chooses again.
  const file = gone ? null : (pickedFile ?? suggestedFiles[0] ?? null)

  // The newest read of the suggestions: a reply of an older one that lands later is dropped.
  const latestRead = useRef(0)

  const markGone = useCallback(
    (lost: LibraryFileSuggestion, replacement: LibraryFileSuggestion | null) => {
      setGoneIds((ids) => new Set(ids).add(lost.id))
      setGone({ file: lost, replacement })
      setPickedFile(null)
      setError(null)
      setCheckError(null)
      // A failed read leaves the list without the gone file.
      const read = ++latestRead.current
      void readFiles().then(
        (again) => {
          if (read === latestRead.current) setFreshFiles(again)
        },
        () => undefined,
      )
    },
    [readFiles],
  )

  function chooseFile(next: LibraryFileSuggestion) {
    setPickedFile(next)
    setGone(null)
    setError(null)
    setCheckError(null)
  }

  // The library may change while the window is away: the picker checks the chosen file when it is back.
  const checkTarget = useCallback(async (chosen: ChosenFile): Promise<FileCheck> => {
    try {
      await api.checkImportTarget(chosen.id)
      return { state: 'ok' }
    } catch (caught) {
      if (caught instanceof ApiError && caught.problem.type === LIBRARY_FILE_GONE) return { state: 'gone', replacement: replacementOf(caught) }
      // A print's own copy stands, but is never a target.
      if (caught instanceof ApiError && caught.status === 422) return { state: 'refused', message: errorText(caught) }
      throw caught
    }
  }, [])
  const onChecked = useCallback(
    (chosen: ChosenFile, result: FileCheck) => {
      if (result.state === 'gone') markGone({ id: chosen.id, filename: chosen.filename, folder_id: chosen.folder_id ?? null }, result.replacement && { ...result.replacement, folder_id: result.replacement.folder_id ?? null })
      else setCheckError(result.state === 'refused' ? result.message : null)
    },
    [markGone],
  )

  const ready =
    sourceReady &&
    (mode === EXISTING ? slug !== '' : mode === FILE ? native && file !== null : name.trim() !== '' && newRefusal === null)

  async function submit() {
    const target: PrintTargetRequest =
      mode === EXISTING
        ? { slug }
        : mode === FILE && file
          ? { library_file_id: file.id }
          : { new_model: { name: name.trim(), description: '' } }
    onBusy(true)
    setError(null)
    setCheckError(null)
    try {
      await onSubmit(target)
    } catch (caught) {
      if (mode === FILE && file && caught instanceof ApiError && caught.problem.type === LIBRARY_FILE_GONE) {
        markGone(file, replacementOf(caught))
      } else {
        setError(errorText(caught))
      }
    } finally {
      onBusy(false)
    }
  }

  return (
    <>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium">What is it a print of?</legend>
        <RadioGroup aria-label="Print of" value={mode} onValueChange={setMode} className="gap-2">
          <label className="flex items-start gap-2 text-sm">
            <RadioGroupItem value={EXISTING} aria-label="A model that exists" className="mt-0.5" />
            <span>A model that exists</span>
          </label>
          {mode === EXISTING && (
            <div className="ml-6 flex flex-col gap-2">
              {suggested.length > 0 && (
                <div className="flex flex-wrap gap-1" aria-label="Suggested models">
                  {suggested.map((m) => (
                    <Button
                      key={m.slug}
                      type="button"
                      size="sm"
                      variant={m.slug === slug ? 'secondary' : 'outline'}
                      aria-pressed={m.slug === slug}
                      onClick={() => setTarget(m.slug)}
                    >
                      {m.name}
                    </Button>
                  ))}
                </div>
              )}
              <Select value={slug} onValueChange={setTarget}>
                <SelectTrigger aria-label="Model to link">
                  <SelectValue placeholder="Choose a model" />
                </SelectTrigger>
                <SelectContent>
                  {modelChoices.map((m) => (
                    <SelectItem key={m.slug} value={m.slug}>
                      {m.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <label className="flex items-start gap-2 text-sm">
            <RadioGroupItem value={NEW} aria-label="A new model from the 3MF" className="mt-0.5" />
            <span>A new model from the 3MF</span>
          </label>
          {mode === NEW && (
            <div className="ml-6 flex flex-col gap-1">
              <Label htmlFor="import-model-name">Name</Label>
              <Input id="import-model-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
              {newRefusal !== null && <span className="text-xs text-warn">{newRefusal}</span>}
            </div>
          )}
          {native && (
            <>
              <label className="flex items-start gap-2 text-sm">
                <RadioGroupItem value={FILE} aria-label="A file in the library" className="mt-0.5" />
                <span>A file in the library</span>
              </label>
              {mode === FILE && (
                <div className="ml-6 flex min-w-0 flex-col gap-2">
                  <LibraryFilePicker
                    suggested={suggestedFiles}
                    chosen={file}
                    onChoose={(next) => chooseFile({ id: next.id, filename: next.filename, folder_id: next.folder_id })}
                    refreshKey={goneIds.size}
                    // A run's per-print copy is never a target: its sweep trashes it (#6394 review).
                    keep={(hit) => isNativeFileId(hit.id) && !hit.per_print && !goneIds.has(hit.id)}
                    emptyHint="No file name matches the job. Find the file by its name."
                    check={checkTarget}
                    onCheck={onChecked}
                    recheck={!busy}
                    gone={gone}
                  />
                </div>
              )}
            </>
          )}
        </RadioGroup>
      </fieldset>

      {(checkError ?? error) && (
        <p className="text-xs text-warn" role="alert">
          {checkError ?? error}
        </p>
      )}
      <DialogFooter>
        <Button type="button" onClick={() => void submit()} disabled={!ready || busy}>
          {busy ? 'Importing…' : 'Import'}
        </Button>
      </DialogFooter>
    </>
  )
}
