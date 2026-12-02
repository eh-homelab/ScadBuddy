import { NavLink } from 'react-router'
import { tabsListVariants } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { InvoicesTab } from './InvoicesTab'
import { PurchasingMetrics } from './PurchasingMetrics'
import { ShoppingListTab } from './ShoppingListTab'
import { SuppliersTab } from './SuppliersTab'

export type PurchasingTab = 'invoices' | 'suppliers' | 'shopping-list' | 'metrics'

/** The purchasing tabs, each a page of its own (`App.tsx` has one literal route for each). */
const PURCHASING_TABS: readonly { id: PurchasingTab; title: string; path: string; intro: string }[] = [
  { id: 'invoices', title: 'Invoices', path: inventoryPaths.invoices, intro: 'Invoices for every kind of item, and the stock each one added.' },
  { id: 'suppliers', title: 'Suppliers', path: inventoryPaths.suppliers, intro: 'Where you buy filament, parts, consumables and tools.' },
  { id: 'shopping-list', title: 'Shopping list', path: inventoryPaths.shoppingList, intro: 'What to buy next, of any kind.' },
  { id: 'metrics', title: 'Metrics', path: inventoryPaths.purchasingMetrics, intro: 'What each item costs over time, and what you spend.' },
]

const tabClass = ({ isActive }: { isActive: boolean }) =>
  cn(
    'inline-flex h-full items-center justify-center rounded-md border border-transparent px-3 text-sm font-medium whitespace-nowrap transition-all focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none',
    isActive
      ? 'bg-background text-foreground shadow-sm dark:border-input dark:bg-input/30'
      : 'text-foreground/60 hover:text-foreground dark:text-muted-foreground dark:hover:text-foreground',
  )

/**
 * #9006 K3 — Purchasing, in the Inventory area: invoices, suppliers, the shopping list and the
 * purchasing metrics for items of every kind, filament included. One tab per page.
 */
export function PurchasingPage({ tab }: { tab: PurchasingTab }) {
  const current = PURCHASING_TABS.find((one) => one.id === tab)!
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6">
        <div className="mb-4">
          <h1 className="text-lg font-semibold tracking-tight">Purchasing</h1>
          <p className="mt-0.5 text-[13px] text-muted-foreground">{current.intro}</p>
        </div>
        <nav aria-label="Purchasing" className={cn(tabsListVariants(), 'mb-4 h-9 max-w-full justify-start overflow-x-auto')}>
          {PURCHASING_TABS.map((one) => (
            <NavLink key={one.id} to={one.path} className={tabClass}>
              {one.title}
            </NavLink>
          ))}
          <NavLink to={inventoryPaths.list} end className={tabClass}>
            Items
          </NavLink>
        </nav>
        {tab === 'invoices' && <InvoicesTab />}
        {tab === 'suppliers' && <SuppliersTab />}
        {tab === 'shopping-list' && <ShoppingListTab />}
        {tab === 'metrics' && <PurchasingMetrics />}
      </div>
    </div>
  )
}
