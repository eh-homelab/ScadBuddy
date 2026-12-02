import { lazy, Suspense, useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { api, ApiError } from '../api/client'
import type { FlowDefinition, FlowRegister, FlowScriptProblem, FlowVersion } from '../api/types'
import { Markdown } from '../agent/chat/Markdown'
import { FlowActions } from '../components/flows/FlowActions'
import { CommitFields, commitMessage, EditFlowDetails } from '../components/flows/FlowDetails'
import { FlowScript } from '../components/flows/FlowScript'
import { StartRun } from '../components/flows/StartRun'
import { FlowTriggers } from '../components/flows/Triggers'
import { Spinner } from '../components/ui/spinner'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { parseSchemaText, schemaText } from '../lib/flowInputs'
import { timeAgo } from '../lib/format'
import { actorText, flowPath, FLOWS_PATH, flowStateText, flowTitle } from '../lib/flows'
import { useAsync } from '../lib/useAsync'
import { useDebounced } from '../lib/useDebounced'
import { PHONE_QUERY, useMediaQuery } from '../lib/useMediaQuery'

// Monaco's lazy chunk, as the source page loads it (App.tsx): opening a flow on a phone,
// where it is read only, never downloads an editor.
const FlowEditor = lazy(async () => ({ default: (await import('../components/flows/FlowEditor')).FlowEditor }))
const SourceDiff = lazy(async () => ({ default: (await import('../components/SourceDiff')).SourceDiff }))

const NO_PROBLEMS: FlowScriptProblem[] = []
const INPUTS_FILE = 'inputs.json'

/** How long typing settles before the script is checked. */
export const FLOW_CHECK_DEBOUNCE_MS = 500

const errorText = (caught: unknown) => (caught instanceof ApiError ? caught.detail : String(caught))

/** A refusal's `problems` (the backend's `flow-script` 422), if it carries any. */
function refusedProblems(caught: unknown): FlowScriptProblem[] | null {
  if (!(caught instanceof ApiError)) return null
  const problems = caught.problem['problems']
  return Array.isArray(problems) ? (problems as FlowScriptProblem[]) : null
}

/** A version's approval timeout as `POST /workflows` takes it: stored 0 is "never". */
function approvalTimeout(seconds: number | null | undefined): Pick<FlowRegister, 'approval_timeout'> {
  if (seconds == null) return {}
  return { approval_timeout: seconds === 0 ? 'never' : seconds }
}

/**
 * #2350 — one registered flow version (`/workflows/flows/:id`): who registered it, its
 * name's other versions, its script, and Start run, which goes to the run.
 *
 * #2487 — the script in an editor (desktop and tablet) that type-checks as you type;
 * Save registers a new version, one commit in the flow's git history (#2503), and
 * nothing is edited in place. Any two versions diff, and Restore makes an older one the
 * newest, again as a new version. On a phone the script and the diff are read only.
 *
 * #2485 — Archive (undone by Unarchive) and Delete, each confirmed first. An archived or
 * deleted flow's runs never start; a deleted one's versions are still read from its
 * history, and Restore brings back the version viewed as its next.
 *
 * #3186 — the flow's display name heads the page (its name, the slug, beside it), with
 * its Markdown description; Edit details changes both, one commit of `flow.json`. Save
 * takes a commit message (and body), and the versions and the compare picker show each
 * version's message.
 */
export function FlowPage() {
  const { id = '' } = useParams()
  const navigate = useNavigate()
  const phone = useMediaQuery(PHONE_QUERY)
  const flow = useAsync(() => api.getFlow(id), [id])
  const name = flow.data?.name
  const versions = useAsync(() => (name ? api.listFlowVersions(name) : Promise.resolve([])), [name, id])
  const [error, setError] = useState<string>()
  const [restoring, setRestoring] = useState(false)
  const viewed = versions.data?.find((v) => v.id === id)
  const state = flow.data ? flowStateText(flow.data) : null
  const deleted = flow.data?.deleted_at != null

  async function restore(flowName: string, version: FlowVersion) {
    setRestoring(true)
    setError(undefined)
    try {
      const restored = await api.restoreFlowVersion(flowName, version.commit)
      void navigate(flowPath(restored.id))
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setRestoring(false)
    }
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6">
        <div className="mb-5 flex flex-wrap items-baseline gap-2">
          <Link to="/workflows" className="text-[12px] text-muted-foreground hover:text-foreground">
            Workflows
          </Link>
          <span className="text-muted-foreground">/</span>
          <Link to={FLOWS_PATH} className="text-[12px] text-muted-foreground hover:text-foreground">
            Flows
          </Link>
          <span className="text-muted-foreground">/</span>
          <h1 className="text-[13px] font-medium">{flow.data ? `${flowTitle(flow.data)} v${flow.data.version}` : id}</h1>
          {flow.data?.display_name && (
            <code className="font-mono text-[12px] text-muted-foreground">{flow.data.name}</code>
          )}
        </div>
        {flow.error ? (
          <p role="alert" className="text-[13px] text-destructive">
            {flow.error instanceof ApiError && flow.error.status === 404 ? 'No such flow.' : flow.error.message}
          </p>
        ) : !flow.data ? (
          <div role="status" aria-label="Loading" className="flex flex-col gap-4 md:flex-row-reverse">
            <Skeleton className="h-40 md:w-60" />
            <Skeleton className="h-[28rem] flex-1 rounded-xl" />
          </div>
        ) : (
          <div className="flex flex-col gap-4 md:flex-row-reverse md:items-start">
            <aside className="flex flex-col gap-4 md:w-60 md:shrink-0">
              <div className="flex flex-wrap gap-2">
                <StartRun
                  flowId={id}
                  name={flow.data.name}
                  schema={flow.data.inputs_schema ?? null}
                  disabled={state !== null}
                  // #2481: a grant is approved as sent: the user's own button.
                  withGrant
                />
                {!phone && !deleted && viewed && !viewed.current && (
                  <Button
                    variant="outline"
                    onClick={() => void restore(flow.data!.name, viewed)}
                    disabled={restoring}
                    aria-busy={restoring}
                  >
                    {restoring && <Spinner />}
                    {`Restore v${viewed.version}`}
                  </Button>
                )}
              </div>
              {error && (
                <p role="alert" className="text-[13px] text-destructive">
                  {error}
                </p>
              )}
              {state && (
                <Card size="sm" className="px-3 text-[12.5px] text-muted-foreground">
                  {state}, {timeAgo((flow.data.deleted_at ?? flow.data.archived_at)!)}.{' '}
                  {deleted
                    ? 'Its versions stay in its history: restore one to run it again.'
                    : 'Unarchive it to run it again.'}
                </Card>
              )}
              {!deleted && <EditFlowDetails flow={flow.data} onSaved={() => flow.refresh()} />}
              <FlowActions
                flow={flow.data}
                onChanged={() => flow.refresh()}
                onRestored={(restored) => void navigate(flowPath(restored.id))}
                restore={viewed ? { commit: viewed.commit, version: viewed.version } : null}
              />
              <p className="text-[12.5px] text-muted-foreground">
                Registered by {actorText(flow.data.created_by)}, {timeAgo(flow.data.created_at)}.
              </p>
              <section aria-label="Versions">
                <h2 className="mb-1.5 text-[13px] font-medium">Versions</h2>
                {versions.data ? (
                  <ul className="flex flex-col gap-0.5">
                    {versions.data.map((v) => (
                      <li key={v.id}>
                        <Link
                          to={flowPath(v.id)}
                          aria-current={v.id === id ? 'page' : undefined}
                          className="flex items-baseline gap-2 rounded-md px-2 py-1 text-[12px] leading-snug hover:bg-muted aria-[current=page]:bg-muted"
                        >
                          <span className="text-[13px] font-medium">v{v.version}</span>{' '}
                          <span className="flex min-w-0 flex-col">
                            {/* #3186: the version's commit message, its body on hover. */}
                            <span className="truncate" title={v.body ?? undefined}>
                              {v.message}
                            </span>{' '}
                            <span className="truncate text-muted-foreground">{actorText(v.created_by)}</span>
                          </span>{' '}
                          <span className="ml-auto shrink-0 text-muted-foreground">{timeAgo(v.created_at)}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div role="status" aria-label="Loading the versions" className="flex flex-col gap-1.5">
                    <Skeleton className="h-6" />
                    <Skeleton className="h-6" />
                  </div>
                )}
              </section>
            </aside>
            <div className="flex min-w-0 flex-1 flex-col gap-5">
              {flow.data.description && (
                <section aria-label="Description" className="text-[13px]">
                  <Markdown text={flow.data.description} />
                </section>
              )}
              <section aria-label="Flow script">
                <h2 className="mb-1 text-[13px] font-medium">Script</h2>
                {phone ? (
                  <>
                    <FlowScript script={flow.data.script} />
                    {flow.data.inputs_schema && (
                      <>
                        <h2 className="mt-3 mb-1 text-[13px] font-medium">Inputs</h2>
                        <FlowScript script={schemaText(flow.data.inputs_schema)} label="Inputs" />
                      </>
                    )}
                  </>
                ) : (
                  <ScriptEditor key={flow.data.id} flow={flow.data} onSaved={(saved) => void navigate(flowPath(saved.id))} />
                )}
              </section>
              {/* #2484: its schedules and event triggers, each pinned to a version. */}
              <FlowTriggers
                name={flow.data.name}
                definitionId={flow.data.id}
                schema={flow.data.inputs_schema ?? null}
                disabled={state !== null}
              />
              {versions.data && versions.data.length > 0 && (
                <Compare
                  key={`${id}:${versions.data.length}`}
                  name={flow.data.name}
                  versions={versions.data}
                  viewed={id}
                  sideBySide={!phone}
                />
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function ScriptEditor({ flow, onSaved }: { flow: FlowDefinition; onSaved: (saved: FlowDefinition) => void }) {
  const [draft, setDraft] = useState(flow.script)
  // #2483: the inputs schema, edited as JSON beside the script and saved in its commit.
  const savedSchema = schemaText(flow.inputs_schema)
  const [schemaDraft, setSchemaDraft] = useState(savedSchema)
  // What the check and Save send: both texts, as one, so either edit checks again.
  const both = `${schemaDraft}\u0000${draft}`
  const checked = useDebounced(both, FLOW_CHECK_DEBOUNCE_MS)
  // The last answer and the texts it was for: kept while the next check runs, so the
  // markers do not flicker as you type.
  const [checkResult, setCheckResult] = useState<{ script: string; problems: FlowScriptProblem[] } | null>(null)
  const problems = checkResult?.problems ?? null
  const [checkError, setCheckError] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string>()
  // #3186: what the new version's commit is called, and its longer notes.
  const [message, setMessage] = useState('Update script')
  const [body, setBody] = useState('')
  // #2651: completion for the schema as last checked, so `inputs()` and `FlowInputs`
  // follow the draft; a schema that is not JSON keeps what was completed before it.
  const [helpSchema, setHelpSchema] = useState(savedSchema)
  useEffect(() => {
    const schemaPart = checked.split('\u0000')[0] ?? ''
    if (parseSchemaText(schemaPart).error === undefined) setHelpSchema(schemaPart)
  }, [checked])
  const help = useAsync(() => api.getFlowHostFunctions(parseSchemaText(helpSchema).schema), [helpSchema])
  const dirty = draft !== flow.script || schemaDraft !== savedSchema
  const scriptProblems = problems?.filter((p) => p.file !== INPUTS_FILE) ?? NO_PROBLEMS

  // Leaving the page (a reload, a closed tab) asks first while an edit is unsaved.
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  useEffect(() => {
    const [schemaPart = '', script = ''] = checked.split('\u0000')
    const parsed = parseSchemaText(schemaPart)
    if (parsed.error !== undefined) {
      // Not JSON: nothing the server could check it against.
      setCheckResult({ script: checked, problems: [{ line: null, message: parsed.error, file: INPUTS_FILE }] })
      setCheckError(undefined)
      return
    }
    const controller = new AbortController()
    api
      .checkFlowScript(script, controller.signal, parsed.schema)
      .then((result) => {
        setCheckResult({ script: checked, problems: result.problems })
        setCheckError(undefined)
      })
      .catch((caught: unknown) => {
        if (!controller.signal.aborted) setCheckError(errorText(caught))
      })
    return () => controller.abort()
  }, [checked])

  async function save() {
    if (!dirty || saving) return
    const parsed = parseSchemaText(schemaDraft)
    if (parsed.error !== undefined) {
      setSaveError(parsed.error)
      return
    }
    setSaving(true)
    setSaveError(undefined)
    try {
      const saved = await api.registerFlow({
        name: flow.name,
        script: draft,
        ...approvalTimeout(flow.approval_timeout_s),
        ...(parsed.schema ? { inputs_schema: parsed.schema } : {}),
        ...commitMessage(message, body),
      })
      // The next save is described afresh, not with this one's message.
      setMessage('Update script')
      setBody('')
      onSaved(saved)
    } catch (caught) {
      const refused = refusedProblems(caught)
      if (refused) setCheckResult({ script: both, problems: refused })
      setSaveError(errorText(caught))
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <Suspense fallback={<Skeleton role="status" aria-label="Loading the editor" className="h-[28rem] w-full rounded-xl" />}>
        <FlowEditor
          version={flow.id}
          name={flow.name}
          initialValue={flow.script}
          onChange={setDraft}
          problems={scriptProblems}
          hostFunctions={help.data}
          onSave={() => void save()}
          label="Script"
        />
      </Suspense>
      <Label htmlFor={`${flow.id}-inputs`} className="mt-1">
        Inputs (JSON Schema)
      </Label>
      <Textarea
        id={`${flow.id}-inputs`}
        className="min-h-24 font-mono text-[12px]"
        rows={schemaDraft ? Math.min(16, schemaDraft.split('\n').length + 1) : 3}
        spellCheck={false}
        placeholder='{"type": "object", "properties": {"slug": {"type": "string"}}, "required": ["slug"]}'
        aria-describedby={`${flow.id}-inputs-help`}
        value={schemaDraft}
        onChange={(event) => setSchemaDraft(event.target.value)}
      />
      <p id={`${flow.id}-inputs-help`} className="text-[12px] text-muted-foreground">
        Optional, saved as inputs.json beside the script. Each property is a string, integer, number, boolean or an
        array of one, with an optional default and description. The script reads them with <code>inputs()</code>;
        blank, its runs take none.
      </p>
      <div className="mt-1 max-w-xl">
        <CommitFields message={message} body={body} onMessage={setMessage} onBody={setBody} placeholder="Update script" />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => void save()} disabled={!dirty || saving} aria-busy={saving}>
          {saving && <Spinner />}
          Save
        </Button>
        <span className="text-[12.5px] text-muted-foreground">{dirty ? 'Unsaved changes' : `v${flow.version}, as saved`}</span>
        <span role="status" className="text-[12.5px] text-muted-foreground">
          {checkError
            ? `Could not check: ${checkError}`
            : !checkResult || checkResult.script !== both
              ? 'Checking…'
              : checkResult.problems.length === 0
                ? 'No problems'
                : `${checkResult.problems.length} ${checkResult.problems.length === 1 ? 'problem' : 'problems'}`}
        </span>
      </div>
      <p className="text-[12px] text-muted-foreground">Saving adds a new version; this one never changes.</p>
      {saveError && (
        <p role="alert" className="text-[13px] text-destructive">
          {saveError}
        </p>
      )}
      {problems && problems.length > 0 && (
        <ul aria-label="Problems" className="flex flex-col gap-1.5">
          {problems.map((problem, i) => (
            <li key={i} className="rounded-lg bg-card px-3 py-2 text-card-foreground ring-1 ring-foreground/10">
              <span className="mr-2 text-[12px] font-medium text-destructive">
                {problem.file === INPUTS_FILE ? 'Inputs' : problem.line != null ? `Line ${problem.line}` : 'Script'}
              </span>
              <span className="whitespace-pre-wrap font-mono text-[11.5px]">{problem.message}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function Compare({
  name,
  versions,
  viewed,
  sideBySide,
}: {
  name: string
  versions: FlowVersion[]
  viewed: string
  sideBySide: boolean
}) {
  const at = Math.max(
    0,
    versions.findIndex((v) => v.id === viewed),
  )
  const [base, setBase] = useState(versions[Math.min(at + 1, versions.length - 1)]!.commit)
  const [head, setHead] = useState(versions[at]!.commit)
  const [shown, setShown] = useState<{ base: string; head: string } | null>(null)
  const label = (commit: string) => `v${versions.find((v) => v.commit === commit)?.version ?? '?'}`
  const versionSelect = (which: string, value: string, onChange: (next: string) => void, text: string) => (
    <div className="flex flex-col gap-1">
      <Label htmlFor={`compare-${which}`} className="text-[12px] font-normal text-muted-foreground">
        {text}
      </Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id={`compare-${which}`} size="sm" className="min-w-20">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {versions.map((v) => (
            <SelectItem key={v.commit} value={v.commit}>
              {/* #3186: the version's commit message beside its number. */}
              <span className="max-w-64 truncate">
                v{v.version} <span className="text-muted-foreground">{v.message}</span>
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )

  return (
    <section aria-label="Compare versions" className="flex flex-col gap-2">
      <h2 className="text-[13px] font-medium">Compare versions</h2>
      <div className="flex flex-wrap items-end gap-2">
        {versionSelect('base', base, setBase, 'From')}
        {versionSelect('head', head, setHead, 'To')}
        <Button variant="outline" size="sm" onClick={() => setShown({ base, head })}>
          Compare
        </Button>
        {shown && (
          <Button variant="ghost" size="sm" onClick={() => setShown(null)}>
            Close
          </Button>
        )}
      </div>
      {shown && (
        <VersionDiff name={name} base={shown.base} head={shown.head} title={`${label(shown.base)} → ${label(shown.head)}`} sideBySide={sideBySide} />
      )}
    </section>
  )
}

function VersionDiff({
  name,
  base,
  head,
  title,
  sideBySide,
}: {
  name: string
  base: string
  head: string
  title: string
  sideBySide: boolean
}) {
  const sources = useAsync(
    () => Promise.all([api.getFlowVersionSource(name, base), api.getFlowVersionSource(name, head)]),
    [name, base, head],
  )
  return (
    <Card size="sm" className="gap-2 pb-0">
      <h3 className="px-3 text-[12.5px] font-medium">{title}</h3>
      {sources.error ? (
        <p role="alert" className="px-3 pb-3 text-[13px] text-destructive">
          {sources.error.message}
        </p>
      ) : !sources.data ? (
        <Skeleton role="status" aria-label="Loading the diff" className="mx-3 mb-3 h-40" />
      ) : (
        <Suspense fallback={<Skeleton role="status" aria-label="Loading the diff" className="mx-3 mb-3 h-40" />}>
          <SourceDiff original={sources.data[0]} modified={sources.data[1]} language="python" sideBySide={sideBySide} />
        </Suspense>
      )}
    </Card>
  )
}
