import { MachineRates } from '../../../components/orders/MachineRates'
import { DepositPolicyEditor } from '../../../components/settings/DepositPolicyEditor'
import { CustomerMessaging } from '../../../components/settings/CustomerMessaging'
import { ShippingOptionsEditor } from '../../../components/settings/ShippingOptionsEditor'
import { RuntimeRows, SavedSection } from '../formParts'
import type { GroupId } from '../registry'
import { useBackendSettings } from '../useBackendSettings'
import { fieldsOf } from '../values'

export const id = 'orders'
export const group: GroupId = 'shop'
export const page = 'orders'
export const title = 'Orders'
export const order = 40
export const keys = ['orders_deposit_policy', 'storefront_shipping_options', 'orders_customer_messaging'] as const
export const fieldIds = {
  orders_deposit_policy: 'deposit-policy',
  storefront_shipping_options: 'shipping-options',
  orders_customer_messaging: 'customer-messaging',
} as const

/** #4249, #4250 — what a new order records and how a quote is priced; #5281 — tax, deposits and shipping. */
export function Component() {
  const form = useBackendSettings(id, (s) => fieldsOf(id, s))
  return (
    <SavedSection
      form={form}
      id={id}
      title={title}
      description="What a new order records, how a quote is priced, and the tax, deposits and shipping options an order takes (#4249, #4250, #5281). A recorded quote keeps the rates it was priced at."
    >
      <RuntimeRows form={form} section="orders" />
      {/* #6262 Task 16 — the price book's filaments are on the Filament section's Types tab. */}
      {/* #4625 — each printer's machine rate, from its inputs, saved on its own. */}
      <MachineRates />
      {/* #5281 — the deposit policy and the shipping options, each saved on its own. */}
      <DepositPolicyEditor />
      <ShippingOptionsEditor />
      {/* #5660 — the messaging plugin tool that sends customer messages, saved on its own. */}
      <CustomerMessaging />
    </SavedSection>
  )
}
