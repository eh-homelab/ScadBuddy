import Editor from '@monaco-editor/react'
import type * as Monaco from 'monaco-editor/editor/editor.api'
import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react'
import type { Diagnostic, PinLibraryFix } from '../api/types'
import { connectLanguageServer } from '../lib/languageClient'
import { LEAVE_HINT, letTabLeave } from '../lib/editorExit'
import { definitionFile, definitionLabel, directoryOf, type DefinitionFile } from '../lib/lsp'
import { MARKER_OWNER, pinActions, pinTitle, toMarkers } from '../lib/markers'
import { OPENSCAD_LANGUAGE_ID, monaco, setupMonaco } from '../lib/monaco'
import { editorTheme } from '../lib/openscadLanguage'
import { useLatest } from '../lib/useLatest'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

setupMonaco()

/**
 * #254 — how the agent's `replace_range` reaches the editor: as one Monaco edit between
 * undo stops, so Ctrl+Z takes it back exactly as it would a paste, and `onChange` runs
 * as it does for typing.
 */
export interface SourceEditHandle {
  replace: (
    range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number },
    text: string,
  ) => void
  /** The editor's own element, for the highlight. */
  element: () => HTMLElement | null
}

interface Props {
  value: string
  onChange: (next: string) => void
  /** OpenSCAD's own diagnostics; they become editor markers, squiggles and hovers. */
  errors?: Diagnostic[]
  /**
   * The model's URI, e.g. `file:///models/name-keychain/model.scad`. A real file URI
   * rather than an anonymous buffer so a language server (#95) has something to name.
   */
  uri: string
  /** The openscad-lsp WebSocket path; without one the editor has no completion or hover. */
  languageServer?: string
  /**
   * #185 — reads a file a definition lands in outside the model's source, so
   * go-to-definition can open it read-only. Without it, only this file's are followed.
   */
  readFile?: (file: DefinitionFile) => Promise<string>
  label: string
  readOnly?: boolean
  /** Filled in once the editor mounts; see `SourceEditHandle`. */
  editRef?: RefObject<SourceEditHandle | null>
  /** #997 — what Ctrl/Cmd+S does in the editor: the page's own Save. */
  onSave?: () => void
  /**
   * #8638 — runs a diagnostic's "pin this library" fix. With it, the marker of a missing
   * library file offers the pin as a quick fix (Ctrl/Cmd+. or the light bulb).
   */
  onPinLibrary?: (fix: PinLibraryFix) => void
}

/** A definition's file the editor is showing in place of the model's source. */
interface Viewing {
  /** The model URI it was opened from: a new model is never shown someone else's. */
  from: string
  uri: string
  label: string
}

type Target = Monaco.IRange | Monaco.IPosition

const OPTIONS: Monaco.editor.IStandaloneEditorConstructionOptions = {
  minimap: { enabled: false },
  fontSize: 13,
  tabSize: 2,
  insertSpaces: true,
  automaticLayout: true,
  scrollBeyondLastLine: false,
  smoothScrolling: true,
  renderWhitespace: 'selection',
  wordWrap: 'on',
  padding: { top: 8, bottom: 8 },
}

const READ_ONLY_OPTIONS = { ...OPTIONS, readOnly: true }
const VIEWING_OPTIONS = {
  ...READ_ONLY_OPTIONS,
  readOnlyMessage: { value: 'This file is read-only here. Go back to edit the model.' },
}

function reveal(instance: Monaco.editor.ICodeEditor, target: Target) {
  if ('startLineNumber' in target) {
    instance.setSelection(target)
    instance.revealRangeInCenterIfOutsideViewport(target)
  } else {
    instance.setPosition(target)
    instance.revealPositionInCenterIfOutsideViewport(target)
  }
}

/**
 * The one place that knows an editor is involved. Its props are `value`/`onChange`/
 * `errors`, so swapping the implementation — or bolting a language client onto it —
 * touches nothing else.
 *
 * #185 — go-to-definition into another file (`readFile`) shows that file in this same
 * editor, read-only, under a bar that names it and leads back to the model. The
 * model's own text model is kept as it was, undo stack and all, and gets the value,
 * the markers and the language server throughout.
 */
export function SourceEditor({
  value,
  onChange,
  errors = [],
  uri,
  languageServer,
  readFile,
  label,
  readOnly = false,
  editRef,
  onSave,
  onPinLibrary,
}: Props) {
  const editor = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const [textModel, setTextModel] = useState<Monaco.editor.ITextModel | null>(null)
  const [viewing, setViewing] = useState<Viewing | null>(null)
  // Where to put the cursor once the editor shows the model a jump switched to.
  const landing = useRef<Target | null>(null)
  const latest = useLatest({ uri, onChange, onSave, errors, onPinLibrary })
  // Monaco's commands are global: one id per editor, so two editors never run each other's.
  const pinCommand = `scadbuddy.pinLibrary.${useId()}`
  // A new model ends any definition view, rather than hiding it until that model comes
  // back: by then the file's model has gone with the old session, and the view would
  // reopen on an empty one. Reset while rendering, React's way to follow a prop.
  const [viewingFor, setViewingFor] = useState(uri)
  if (viewingFor !== uri) {
    setViewingFor(uri)
    setViewing(null)
  }
  const shown = viewing?.from === uri ? viewing : null

  const ownModel = useCallback(() => monaco.editor.getModel(monaco.Uri.parse(uri)), [uri])

  const applyMarkers = useCallback(() => {
    const model = editor.current ? ownModel() : null
    if (!model) return
    monaco.editor.setModelMarkers(model, MARKER_OWNER, toMarkers(errors, model.getValue()))
  }, [errors, ownModel])

  useEffect(applyMarkers, [applyMarkers])

  // #8638 — a missing library file's marker offers its pin as a quick fix.
  const pins = onPinLibrary !== undefined
  useEffect(() => {
    if (!pins) return
    const command = monaco.editor.registerCommand(pinCommand, (_accessor: unknown, fix: PinLibraryFix) =>
      latest.current.onPinLibrary?.(fix),
    )
    const provider = monaco.languages.registerCodeActionProvider(OPENSCAD_LANGUAGE_ID, {
      provideCodeActions(model, _range, context) {
        const own = model.uri.toString() === monaco.Uri.parse(latest.current.uri).toString()
        const found = own ? pinActions(context.markers, latest.current.errors, model.getValue()) : []
        return {
          actions: found.map(({ marker, fix }) => ({
            title: pinTitle(fix),
            kind: 'quickfix',
            diagnostics: [marker],
            isPreferred: true,
            command: { id: pinCommand, title: pinTitle(fix), arguments: [fix] },
          })),
          dispose: () => {},
        }
      },
    })
    return () => {
      provider.dispose()
      command.dispose()
    }
  }, [pins, pinCommand, latest])

  useEffect(
    () => () => {
      if (editRef) editRef.current = null
    },
    [editRef],
  )

  // `path` puts @monaco-editor/react in multi-model mode: it creates a text model per
  // URI and leaves the lifecycle to us. Without this, every model opened in a session
  // keeps its content, undo stack and tokenizer state alive for the life of the tab.
  useEffect(
    () => () => {
      monaco.editor.getModel(monaco.Uri.parse(uri))?.dispose()
      // A jump into the old model's definitions is not one into the new model's.
      landing.current = null
    },
    [uri],
  )

  // One server session per open model: a new URI is a new document, and the old
  // session goes with the model it was about.
  useEffect(() => {
    if (!textModel || !languageServer) return
    const client = connectLanguageServer(textModel, languageServer, readFile)
    return () => client.dispose()
  }, [textModel, languageServer, readFile])

  // Go-to-definition into a file the language client opened, and back: Monaco asks
  // this whenever a jump leaves the model the editor shows.
  useEffect(() => {
    const opener = monaco.editor.registerEditorOpener({
      openCodeEditor(source, resource, selectionOrPosition) {
        if (source !== editor.current) return false
        const from = latest.current.uri
        // Both as Monaco spells them (`builtin:x` is `builtin%3Ax`), as the client does.
        const own = monaco.Uri.parse(from).toString()
        const target = resource.toString()
        landing.current = selectionOrPosition ?? null
        if (target === own) {
          if (source.getModel()?.uri.toString() === own) {
            // Already showing the model ("Open Definition to the Side" in a single
            // editor): no switch will run the landing effect, so move the cursor here.
            landing.current = null
            if (selectionOrPosition) reveal(source, selectionOrPosition)
          } else {
            setViewing(null)
          }
          return true
        }
        const file = definitionFile(target, directoryOf(own))
        if (!file || !monaco.editor.getModel(resource)) return false
        setViewing({ from, uri: target, label: definitionLabel(file) })
        return true
      },
    })
    return () => opener.dispose()
  }, [latest])

  // After @monaco-editor/react has switched models for `path` (a child's effect, so
  // it has run by now): the cursor goes where the jump pointed.
  useEffect(() => {
    const at = landing.current
    landing.current = null
    if (at && editor.current) reveal(editor.current, at)
  }, [shown])

  const back = () => {
    landing.current = null
    setViewing(null)
  }

  const fileName = uri.slice(uri.lastIndexOf('/') + 1)

  return (
    <div className="flex h-full min-h-0 flex-col">
      {shown && (
        <div
          data-testid="definition-bar"
          className="flex shrink-0 items-center justify-between gap-3 border-b bg-muted/60 px-3 py-1"
        >
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            <span className="sb-num text-foreground">{shown.label}</span> — read-only
          </span>
          <Button type="button" size="sm" variant="ghost" onClick={back}>
            ← Back to {fileName}
          </Button>
        </div>
      )}
      <div className="min-h-0 flex-1">
        <Editor
          path={shown?.uri ?? uri}
          language={OPENSCAD_LANGUAGE_ID}
          theme={editorTheme()}
          // Held back while a definition is shown: the wrapper writes `value` into
          // whichever model the editor has, and that is not the model's source then.
          value={shown ? undefined : value}
          onChange={(next) => onChange(next ?? '')}
          onMount={(instance) => {
            editor.current = instance
            if (editRef) {
              editRef.current = {
                replace: (range, text) => {
                  const own = monaco.editor.getModel(monaco.Uri.parse(latest.current.uri))
                  if (own && instance.getModel() !== own) {
                    // Showing a definition: the edit is still the model's, one undo
                    // step on its own stack, and the editor goes back to show it.
                    own.pushStackElement()
                    own.pushEditOperations([], [{ range, text, forceMoveMarkers: true }], () => null)
                    own.pushStackElement()
                    latest.current.onChange(own.getValue())
                    landing.current = range
                    setViewing(null)
                    return
                  }
                  instance.pushUndoStop()
                  instance.executeEdits('scadbuddy-agent', [{ range, text, forceMoveMarkers: true }])
                  instance.pushUndoStop()
                  instance.revealRangeInCenterIfOutsideViewport(range)
                },
                element: () => instance.getDomNode(),
              }
            }
            letTabLeave(instance, label)
            instance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => latest.current.onSave?.())
            applyMarkers()
            setTextModel(instance.getModel())
            // Only the model's own source: a definition shown read-only has no session.
            instance.onDidChangeModel(() => {
              const next = instance.getModel()
              if (next && next.uri.toString() === monaco.Uri.parse(latest.current.uri).toString()) {
                setTextModel(next)
              }
            })
          }}
          options={shown ? VIEWING_OPTIONS : readOnly ? READ_ONLY_OPTIONS : OPTIONS}
          loading={
            <div role="status" aria-label="Loading the editor" className="size-full p-3">
              <Skeleton className="size-full rounded-lg" />
            </div>
          }
        />
      </div>
      {/* Read as part of the editor's name (#1672), so hidden here from screen readers. */}
      <p aria-hidden="true" className="shrink-0 border-t px-3 py-0.5 text-[11px] text-muted-foreground">
        {LEAVE_HINT}
      </p>
    </div>
  )
}
