import { PrintersPanel } from '../../../components/settings/Printers'
import { useBambuddyResources } from '../bambuddyResources'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'printers'
export const group: GroupId = 'printers'
export const page = 'printers'
export const title = 'Printers'
export const order = 20

/** #3823 — the printer registry. Each change in the panel applies at once, so it is never dirty. */
export function Component() {
  const { connected } = useBambuddyResources()
  return (
    <Section
      id={id}
      title={title}
      description="One entry per printer, by its serial: the Bambuddy printer it is, and how ScadBuddy reaches it over the LAN. The access code is tested on the printer, stored sealed, and never shown again. Each change applies at once."
    >
      <PrintersPanel bambuddyConfigured={connected} />
    </Section>
  )
}
