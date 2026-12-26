import { useMemo, useRef, useState } from 'react'
import { Gooey, wasmTransport } from '@wonderforgelabs/gooey-react'
import { useAgentHandlers } from '../agent/useAgentHandlers'
import { Alert, AlertAction, AlertDescription } from '../components/ui/alert'
import { Button } from '../components/ui/button'
import { program } from './program'

/**
 * One of ScadBuddy's Gooey pages, and the way an agent changes it while it is open (#11905):
 * Gooey's control plane for the page, behind the tab's agent bridge. So the bridge decides who
 * may: the assistant of a chat the person started in this tab, or an agent they paired with it.
 *
 * A change is this tab's alone and nothing keeps it. The page says that it was changed, because
 * new markup can say anything and can put any of the page's commands on any button. So a page
 * whose commands do more than open and read needs its own answer to who may change it.
 */
export function GooeyPage({ surface }: { surface: string }) {
  const transport = useMemo(() => wasmTransport({ surface, program }), [surface])
  const [opened, setOpened] = useState(0)
  const [changed, setChanged] = useState(false)
  const resets = useRef(0)
  const { control } = transport

  /** Opens the page again, which is the program's own then. */
  const reset = () => {
    resets.current += 1
    setOpened((n) => n + 1)
    setChanged(false)
  }

  /** Makes a change and says so, unless the page was put back while it was made. */
  const change = async (made: () => Promise<unknown>) => {
    const before = resets.current
    await made()
    if (resets.current === before) setChanged(true)
    return { changed: resets.current === before }
  }

  useAgentHandlers(
    'gooey',
    {
      get_gooey_page: async () => ({
        surface,
        changed,
        markup: await control.getMarkup(),
        values: await control.listValues(),
      }),
      set_gooey_value: ({ name, value }) => change(() => control.setProperty(name, value)),
      change_gooey_page: ({ markup, element }) =>
        change(() => (element === undefined ? control.swapMarkup(markup) : control.patchMarkup(element, markup))),
      reset_gooey_page: () => {
        reset()
        return { changed: false }
      },
    },
    () => ({ surface, changed }),
  )

  return (
    <>
      {changed && (
        <Alert role="status" className="mb-4 border-warn/40 bg-warn/10">
          <AlertDescription>An agent changed this page in this tab. Nothing is saved.</AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" onClick={reset}>
              Put it back
            </Button>
          </AlertAction>
        </Alert>
      )}
      <Gooey key={opened} transport={transport} client="scadbuddy-web" />
    </>
  )
}
