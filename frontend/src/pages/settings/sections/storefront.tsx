import { RuntimeRows, SavedSection } from '../formParts'
import type { GroupId } from '../registry'
import { useBackendSettings } from '../useBackendSettings'
import { fieldsOf } from '../values'

export const id = 'storefront'
export const group: GroupId = 'shop'
export const page = 'storefront'
export const title = 'Storefront'
export const order = 10

/** #9591 — what the storefront's visitors may do: ask for a design, keep a cart, and render. */
export function Component() {
  const form = useBackendSettings(id, (s) => fieldsOf(id, s))
  return (
    <SavedSection
      form={form}
      id={id}
      title={title}
      description="What visitors to the storefront may do, and how many renders they may start."
    >
      <RuntimeRows form={form} section={id} />
    </SavedSection>
  )
}
