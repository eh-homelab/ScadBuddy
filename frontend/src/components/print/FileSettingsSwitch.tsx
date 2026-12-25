import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import type { FileSettings, FileSettingsLeftOut } from '../../api/types'
import { leftOutNote, takenCount } from '../../lib/fileSettings'
import { settingText } from '../../lib/processOverrides'
import { SWITCH_HELP, SWITCH_ROW } from './switchRow'

type Props = {
  checked: boolean
  onChange: (on: boolean) => void
  /** The check's `file_settings`: what the print takes, or would take with the switch on. */
  file: FileSettings
}

const settings = (count: number) => `${count} ${count === 1 ? 'setting' : 'settings'}`

/** A left-out entry's own name: a filament's names its slot. */
const leftOutId = (entry: FileSettingsLeftOut) => `${entry.scope}-${entry.slot ?? 0}-${entry.key}`

/**
 * #11654 — the request's `file_settings`. On (the default), a library file prints with the
 * slicer settings its author changed; off, with the presets alone. Remembered per file, and
 * shown only for a file that changed some. "Show them" lists each with its value, and each
 * one left out with the reason, in Simple too; Advanced's lists show and change them.
 */
export function FileSettingsSwitch({ checked, onChange, file }: Props) {
  const taken = takenCount(file)
  const left = file.left_out ?? []
  const help = [
    !checked
      ? `The file's author changed ${settings(taken + left.length)}. This print uses the presets instead.`
      : taken === 0
        ? 'None of the settings its author changed fits this print.'
        : `This print uses the ${settings(taken)} its author changed.`,
    checked && left.length > 0 ? `${settings(left.length)} left out: the list says why.` : '',
  ]
  return (
    <div className={SWITCH_ROW}>
      <Switch
        id="print-file-settings"
        checked={checked}
        onCheckedChange={onChange}
        aria-describedby="print-file-settings-help"
        data-testid="file-settings"
      />
      <Label htmlFor="print-file-settings">Use the file&rsquo;s settings</Label>
      <span id="print-file-settings-help" className={SWITCH_HELP}>
        {help.filter((line) => line !== '').join(' ')}
      </span>
      <Collapsible className="col-start-2">
        <CollapsibleTrigger asChild>
          <Button type="button" variant="link" size="sm" className="h-auto w-fit px-0 text-xs" data-testid="file-settings-toggle">
            Show them
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="mt-1 grid max-h-72 gap-2 overflow-y-auto text-xs" data-testid="file-settings-list">
            <SettingRows title="The whole print" values={file.process ?? {}} />
            {Object.entries(file.filaments ?? {}).map(([slot, values]) => (
              <SettingRows key={slot} title={`Filament slot ${slot}`} values={values} />
            ))}
            {left.length > 0 && (
              <div className="grid gap-0.5">
                <span className="text-foreground">Left out</span>
                {left.map((entry) => (
                  <span key={leftOutId(entry)} className="text-muted-foreground">
                    <span className="font-mono break-all">
                      {entry.key}
                      {/* A G-code can be pages long: its own row in Advanced shows it. */}
                      {entry.reason !== 'gcode' && ` ${settingText(entry.value)}`}
                    </span>
                    {entry.slot != null && ` (slot ${entry.slot})`}
                    {`. ${leftOutNote(entry, file)}`}
                  </span>
                ))}
              </div>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

function SettingRows({ title, values }: { title: string; values: Record<string, string | string[]> }) {
  const rows = Object.entries(values)
  if (rows.length === 0) return null
  return (
    <div className="grid gap-0.5">
      <span className="text-foreground">{title}</span>
      {rows.map(([key, value]) => (
        <span key={key} className="font-mono break-all text-muted-foreground">
          {`${key} ${settingText(value)}`}
        </span>
      ))}
    </div>
  )
}
