import { RuntimeRows, SavedSection } from '../formParts'
import type { GroupId } from '../registry'
import { useBackendSettings } from '../useBackendSettings'
import { fieldsOf } from '../values'

export const id = 'diagnostics'
export const group: GroupId = 'system'
export const page = 'diagnostics'
export const title = 'Diagnostics'
export const order = 10

/**
 * The server's log level, and every env-seeded field no other section has a control for (#322;
 * `values.ts` `extraSpecs`, which `values.test.ts` keeps empty for the mock settings).
 */
export function Component() {
  const form = useBackendSettings(id, (s) => fieldsOf(id, s))
  return (
    <SavedSection form={form} id={id} title={title}>
      <RuntimeRows form={form} section={id} />
    </SavedSection>
  )
}
