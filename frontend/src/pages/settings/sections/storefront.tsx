import { RuntimeRows, SavedSection } from '../formParts'
import type { GroupId } from '../registry'
import { useBackendSettings } from '../useBackendSettings'
import { fieldsOf } from '../values'

export const id = 'storefront'
export const group: GroupId = 'shop'
export const page = 'storefront'
export const title = 'Storefront'
export const order = 10

/** #9591 — how long the storefront keeps a visitor's cart, and how many renders visitors may start. */
export function Component() {
  const form = useBackendSettings(id, (s) => fieldsOf(id, s))
  return (
    <SavedSection
      form={form}
      id={id}
      title={title}
      description="How long the storefront keeps an idle cart, and how many renders its visitors may start."
    >
      <RuntimeRows form={form} section={id} />
    </SavedSection>
  )
}
