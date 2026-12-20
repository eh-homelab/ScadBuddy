import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDownIcon, ChevronUpIcon, PanelLeftCloseIcon, PanelLeftOpenIcon } from 'lucide-react'
import type { CustomizerSchema, FontFamily, InstalledFamily, ParamValue } from '../api/types'
import { missingFamiliesOf, type MissingFonts } from '../lib/fonts'
import { diffFromDefaults, extrudersIn, extrudersOf, groupsOf, rangeProblem, type ParamValues } from '../lib/params'
import { ParamWidget } from './widgets/ParamWidget'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'

const GLOBAL_GROUP = 'Global'

interface Props {
  schema: CustomizerSchema
  /** The model being customized; `file` parameters upload against it (#204). */
  slug: string
  /** The revision being customized, if not the current one (#90). */
  version?: string
  values: ParamValues
  fonts: FontFamily[]
  onChange: (name: string, value: ParamValue) => void
  onReset: () => void
  /** Above the group tabs: the preset picker. */
  toolbar?: ReactNode
  /**
   * #254 — a parameter an agent just changed. A new object switches to its tab, so the
   * change happens where the user can see it.
   */
  reveal?: { name: string }
  /**
   * #938 — the latest finished render: the colours it used, in extruder order, and the
   * values it ran with. With it a colour parameter unchanged since is labelled with the
   * extruder it actually got, or as not in the render; without it, by its place among
   * the colour parameters.
   */
  rendered?: { colors: string[]; params: ParamValues }
  /**
   * #971 — on a short stacked window (and #1741 at a phone's width) the page scrolls, so
   * the list takes its full height rather than scrolling in a box. Off where the panel
   * has a height of its own (the full-screen flyout).
   */
  growsWithPage?: boolean
  /**
   * #1286 — the render was refused for font families that are not installed: flagged
   * on their fields. One object per refusal: its identity scopes a field's install error (#2215).
   */
  missingFonts?: MissingFonts
  /** One of them was installed from its field. */
  onFontInstalled?: (installed: InstalledFamily) => void
  /**
   * #1025 — folded away so the preview takes the space: a rail on a wide screen, a bar
   * on a narrow one, that says what changed and names the preset. Folding keeps the
   * values, the preset and the group tab. Without `onCollapsedChange` the panel does not
   * fold (the full-screen flyout closes instead).
   */
  collapsed?: boolean
  onCollapsedChange?: (collapsed: boolean) => void
  /** The preset the picker has selected, named on the folded panel. */
  presetName?: string
}

export function ParameterPanel({
  schema,
  slug,
  version,
  values,
  fonts,
  onChange,
  onReset,
  toolbar,
  reveal,
  rendered,
  growsWithPage = false,
  missingFonts,
  onFontInstalled,
  collapsed = false,
  onCollapsedChange,
  presetName,
}: Props) {
  const bodyId = useId()
  const foldable = onCollapsedChange !== undefined
  const folded = foldable && collapsed
  // The button pressed goes away with the fold, so the focus moves to the one that undoes it.
  const showButton = useRef<HTMLButtonElement>(null)
  const hideButton = useRef<HTMLButtonElement>(null)
  const moveFocus = useRef(false)
  useEffect(() => {
    if (!moveFocus.current) return
    moveFocus.current = false
    ;(folded ? showButton : hideButton).current?.focus()
  }, [folded])
  const fold = (next: boolean) => {
    moveFocus.current = true
    onCollapsedChange?.(next)
  }
  const groups = useMemo(() => groupsOf(schema), [schema])
  const tabs = useMemo(() => groups.filter((group) => group.name !== GLOBAL_GROUP), [groups])
  const globalGroup = groups.find((group) => group.name === GLOBAL_GROUP)
  const [active, setActive] = useState(() => tabs[0]?.name ?? GLOBAL_GROUP)
  const [revealed, setRevealed] = useState(reveal)
  // Adjusting state when a prop changes, during render rather than in an effect, so the
  // right tab is in the same commit as the change instead of one frame late:
  // https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes
  if (reveal !== revealed) {
    setRevealed(reveal)
    const home = reveal && tabs.find((group) => group.params.some((param) => param.name === reveal.name))
    if (home) setActive(home.name)
  }
  const current = tabs.find((group) => group.name === active) ?? tabs[0]

  const extruders = useMemo<Map<string, number | null | undefined>>(
    () =>
      rendered ? extrudersIn(schema, values, rendered.colors, rendered.params) : extrudersOf(schema, values),
    [schema, values, rendered],
  )
  const extruderOf = (name: string) => extruders.get(name)
  const missingOf = (name: string, value: ParamValue) =>
    missingFonts ? missingFamiliesOf(missingFonts, name, String(value)) : undefined

  // The font picker previews what will actually be printed, so it needs the model's
  // own text: the first string parameter, which on the keychain is the name.
  const sampleText = useMemo(() => {
    const text = (schema.parameters ?? []).find((param) => param.type === 'string')
    return text ? String(values[text.name] ?? text.initial ?? '') : ''
  }, [schema, values])

  const changed = diffFromDefaults(schema, values).length
  const isDefault = changed === 0
  const summary = `${isDefault ? 'Defaults' : `${changed} changed`}${presetName ? `, preset ${presetName}` : ''}`

  const row = (param: (typeof groups)[number]['params'][number]) => (
    <li key={param.name} data-param={param.name}>
      <ParamWidget
        param={param}
        value={values[param.name] ?? (param.initial as ParamValue)}
        slug={slug}
        version={version}
        fonts={fonts}
        sampleText={sampleText}
        extruder={extruderOf(param.name)}
        missingFonts={missingOf(param.name, values[param.name] ?? (param.initial as ParamValue))}
        fontRefusal={missingFonts}
        onFontInstalled={onFontInstalled}
        onChange={(next) => onChange(param.name, next)}
      />
    </li>
  )

  return (
    <section aria-label="Parameters" className="flex h-full min-h-0 w-full flex-col border-r bg-card">
      {folded && (
        <button
          ref={showButton}
          type="button"
          aria-expanded={false}
          aria-controls={bodyId}
          aria-label={`Show parameters (${summary})`}
          title="Show parameters"
          onClick={() => fold(false)}
          className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-[13px] outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset lg:h-full lg:flex-col lg:gap-3 lg:px-0 lg:py-2.5"
        >
          <PanelLeftOpenIcon aria-hidden="true" className="hidden size-4 shrink-0 text-muted-foreground lg:block" />
          <span className="font-medium lg:rotate-180 lg:[writing-mode:vertical-rl]">Parameters</span>
          <span
            data-testid="parameters-summary"
            className="min-w-0 truncate text-xs text-muted-foreground lg:max-h-[60vh] lg:rotate-180 lg:[writing-mode:vertical-rl]"
          >
            {summary}
          </span>
          <ChevronDownIcon aria-hidden="true" className="ml-auto size-4 shrink-0 text-muted-foreground lg:hidden" />
        </button>
      )}
      <div id={bodyId} hidden={folded} className="contents">
      {foldable && (
        <div className="flex shrink-0 items-center justify-between border-b py-1 pr-1.5 pl-3">
          <h2 className="text-[13px] font-medium">Parameters</h2>
          <Button
            ref={hideButton}
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-expanded={true}
            aria-controls={bodyId}
            aria-label="Hide parameters"
            title="Hide parameters"
            onClick={() => fold(true)}
          >
            <PanelLeftCloseIcon aria-hidden="true" className="hidden lg:block" />
            <ChevronUpIcon aria-hidden="true" className="lg:hidden" />
          </Button>
        </div>
      )}
      {toolbar}
      {/* #968 — Radix's tabs: one Tab stop, the arrows, Home and End moving the selection. */}
      <Tabs value={current?.name ?? ''} onValueChange={setActive} className="flex min-h-0 flex-1 flex-col gap-0">
        {tabs.length > 0 && (
          <TabsList
            variant="line"
            aria-label="Parameter groups"
            // #942 — wrapped onto rows, never scrolled: a template with many groups (Dollhouse
            // Kit has 15) hid most of them past an edge with no scrollbar, fade or arrow.
            // #5121 — the list's height must grow with its rows. A bare `h-auto` lost to the
            // shared list's `group-data-horizontal/tabs:h-8` (the more specific rule), so the
            // list stayed one row tall and the wrapped rows lay over the parameters. The row
            // gap and bottom padding clear the active tab's underline, 5px below the tab.
            className="w-full shrink-0 flex-wrap justify-start gap-x-1 gap-y-2 border-b px-2 pt-1.5 pb-2 group-data-horizontal/tabs:h-auto"
          >
            {tabs.map((group) => {
              // #2444 — a tab holding a value nothing can render is marked, so the field that
              // stops the render can be found from any other tab.
              const flagged = group.params.some((param) => rangeProblem(param, values[param.name]) !== null)
              return (
                <TabsTrigger key={group.name} value={group.name} className="h-7 flex-none px-2">
                  {group.name}
                  {flagged && (
                    <>
                      <Badge
                        aria-hidden="true"
                        data-testid="tab-flagged"
                        variant="destructive"
                        className="size-2 min-w-0 rounded-full bg-destructive p-0"
                      />
                      <span className="sr-only"> (a value to fix)</span>
                    </>
                  )}
                </TabsTrigger>
              )
            })}
          </TabsList>
        )}

        <ScrollArea
          // Radix lays its content out as a table, which grows to the widest row: block keeps
          // the phone-width rule (#362) that nothing pushes the panel wider than the screen.
          className={`min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block! ${growsWithPage ? 'short:flex-none phone:flex-none' : ''}`}>
          {globalGroup && (
            <div className="border-b bg-muted/40">
              <ul className="divide-y">{globalGroup.params.map(row)}</ul>
            </div>
          )}

          {tabs.map((group) => (
            // #2455 — the panel wraps the list: as the <ul>'s own role it replaced the list
            // semantics, and a screen reader lost "list, N items".
            <TabsContent key={group.name} value={group.name}>
              <ul className="divide-y">{group.params.map(row)}</ul>
            </TabsContent>
          ))}
        </ScrollArea>
      </Tabs>

      <footer className="flex shrink-0 items-center justify-between gap-3 border-t px-3 py-2">
        <span className="text-xs text-muted-foreground">
          {isDefault ? 'Defaults' : `${changed} changed from defaults`}
        </span>
        <Button type="button" variant="outline" size="sm" onClick={onReset} disabled={isDefault}>
          Reset to defaults
        </Button>
      </footer>
      </div>
    </section>
  )
}
