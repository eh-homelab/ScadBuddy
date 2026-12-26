import { Suspense, type ReactNode } from 'react'
import { Navigate, Route, Routes } from 'react-router'
import { Skeleton } from '@/components/ui/skeleton'
import { AppShell } from './components/AppShell'
import { inventoryPaths, PARTS_KIND } from './lib/inventoryLinks'
import { lazyRetry } from './lib/lazyRetry'
import { ActivityPage } from './pages/ActivityPage'
import { CataloguePage } from './pages/CataloguePage'
import { FILAMENT_HOME } from './pages/filament/tabs'
import { MovedPurchasing, MovedPurchasingTab } from './pages/inventory/purchasing/moved'
import { MovedPrints } from './pages/movedPrints'

// #2356 — every page but the catalogue is its own chunk, so the shell's entry chunk
// carries no page's dependencies: three.js only loads with a page that draws in 3D.
// The shell's Suspense (`AppShell`) shows while a page's chunk loads: on a first visit.
// A navigation does not blank the page it leaves, as `BrowserRouter` applies a location
// change inside `startTransition` (react-router 8, unless `useTransitions={false}`), so
// React keeps the old page up until the next one's chunk is in. `lazyRetry`, not `lazy`:
// a chunk that failed is imported again on the next visit (#3241).
const AuditLogPage = lazyRetry(async () => ({ default: (await import('./pages/AuditLogPage')).AuditLogPage }))
const CodePage = lazyRetry(async () => ({ default: (await import('./pages/CodePage')).CodePage }))
const CustomerPage = lazyRetry(async () => ({ default: (await import('./pages/CustomerPage')).CustomerPage }))
const CustomersPage = lazyRetry(async () => ({ default: (await import('./pages/CustomersPage')).CustomersPage }))
const CustomizePage = lazyRetry(async () => ({ default: (await import('./pages/CustomizePage')).CustomizePage }))
const EditPage = lazyRetry(async () => ({ default: (await import('./pages/EditPage')).EditPage }))
const SpoolPage = lazyRetry(async () => ({ default: (await import('./pages/filament/SpoolPage')).SpoolPage }))
const TypePage = lazyRetry(async () => ({ default: (await import('./pages/filament/TypePage')).TypePage }))
const PresetPage = lazyRetry(async () => ({ default: (await import('./pages/filament/PresetPage')).PresetPage }))
const LocationPage = lazyRetry(async () => ({ default: (await import('./pages/filament/LocationPage')).LocationPage }))
const LabelsPage = lazyRetry(async () => ({ default: (await import('./pages/filament/LabelsPage')).LabelsPage }))
const SwapPage = lazyRetry(async () => ({ default: (await import('./pages/filament/SwapPage')).SwapPage }))
const ScanPage = lazyRetry(async () => ({ default: (await import('./pages/filament/ScanPage')).ScanPage }))
const DevicesPage = lazyRetry(async () => ({ default: (await import('./pages/DevicesPage')).DevicesPage }))
const FleetPage = lazyRetry(async () => ({ default: (await import('./pages/FleetPage')).FleetPage }))
const FleetSessionPage = lazyRetry(async () => ({ default: (await import('./pages/FleetSessionPage')).FleetSessionPage }))
const FleetDesktopsPage = lazyRetry(async () => ({ default: (await import('./pages/FleetDesktopsPage')).FleetDesktopsPage }))
const FleetDesktopPage = lazyRetry(async () => ({ default: (await import('./pages/FleetDesktopPage')).FleetDesktopPage }))
const FleetShellPage = lazyRetry(async () => ({ default: (await import('./pages/FleetShellPage')).FleetShellPage }))
const SupplierPage = lazyRetry(async () => ({ default: (await import('./pages/inventory/purchasing/SupplierPage')).SupplierPage }))
const InvoicePage = lazyRetry(async () => ({ default: (await import('./pages/inventory/purchasing/InvoicePage')).InvoicePage }))
const PurchasingPage = lazyRetry(async () => ({ default: (await import('./pages/inventory/purchasing/PurchasingPage')).PurchasingPage }))
const FilamentPage = lazyRetry(async () => ({ default: (await import('./pages/filament/FilamentPage')).FilamentPage }))
const InventoryPage = lazyRetry(async () => ({ default: (await import('./pages/inventory/InventoryPage')).InventoryPage }))
const ItemPage = lazyRetry(async () => ({ default: (await import('./pages/inventory/ItemPage')).ItemPage }))
const UnitPage = lazyRetry(async () => ({ default: (await import('./pages/inventory/UnitPage')).UnitPage }))
const LotPage = lazyRetry(async () => ({ default: (await import('./pages/inventory/LotPage')).LotPage }))
const KindsPage = lazyRetry(async () => ({ default: (await import('./pages/inventory/KindsPage')).KindsPage }))
const MoveKindsPage = lazyRetry(async () => ({ default: (await import('./pages/inventory/MoveKindsPage')).MoveKindsPage }))
const FlowPage = lazyRetry(async () => ({ default: (await import('./pages/FlowPage')).FlowPage }))
const HistoryPage = lazyRetry(async () => ({ default: (await import('./pages/HistoryPage')).HistoryPage }))
const LibraryPage = lazyRetry(async () => ({ default: (await import('./pages/LibraryPage')).LibraryPage }))
const OrderPage = lazyRetry(async () => ({ default: (await import('./pages/OrderPage')).OrderPage }))
const OrdersPage = lazyRetry(async () => ({ default: (await import('./pages/OrdersPage')).OrdersPage }))
const ProfitPage = lazyRetry(async () => ({ default: (await import('./pages/ProfitPage')).ProfitPage }))
const PrinterStatusPage = lazyRetry(async () => ({ default: (await import('./pages/PrinterStatusPage')).PrinterStatusPage }))
const PrintersPage = lazyRetry(async () => ({ default: (await import('./pages/PrintersPage')).PrintersPage }))
const PrintDetailPage = lazyRetry(async () => ({ default: (await import('./pages/PrintDetailPage')).PrintDetailPage }))
const RecordingsPage = lazyRetry(async () => ({ default: (await import('./pages/RecordingsPage')).RecordingsPage }))
const RecordingPage = lazyRetry(async () => ({ default: (await import('./pages/RecordingPage')).RecordingPage }))
const QueueItemPage = lazyRetry(async () => ({ default: (await import('./pages/QueueItemPage')).QueueItemPage }))
// Two pages of one module, so one chunk.
const loadPrints = () => import('./pages/PrintsPage')
const PrintsPage = lazyRetry(async () => ({ default: (await loadPrints()).PrintsPage }))
const TemplatePrintsPage = lazyRetry(async () => ({ default: (await loadPrints()).TemplatePrintsPage }))
const SettingsPage = lazyRetry(async () => ({ default: (await import('./pages/SettingsPage')).SettingsPage }))
const StorefrontPage = lazyRetry(async () => ({ default: (await import('./pages/StorefrontPage')).StorefrontPage }))
const StorefrontListingPage = lazyRetry(async () => ({ default: (await import('./pages/StorefrontListingPage')).StorefrontListingPage }))
const VersionsPage = lazyRetry(async () => ({ default: (await import('./pages/VersionsPage')).VersionsPage }))
const StationPage = lazyRetry(async () => ({ default: (await import('./pages/StationPage')).StationPage }))
const WorkflowRunPage = lazyRetry(async () => ({ default: (await import('./pages/WorkflowRunPage')).WorkflowRunPage }))
const WorkflowsPage = lazyRetry(async () => ({ default: (await import('./pages/WorkflowsPage')).WorkflowsPage }))
// #3653 — the component gallery, in the mocked build only: a production bundle has neither
// the route nor the chunk.
const UiGalleryPage =
  import.meta.env.VITE_MOCK_API === '1'
    ? lazyRetry(async () => ({ default: (await import('./pages/UiGalleryPage')).UiGalleryPage }))
    : null

// Monaco is the biggest thing in the bundle and only these two routes want it, so
// they are split out: opening the customizer never downloads an editor. A flow's page
// (#2487) loads the same chunk for its editor and diff only (`FlowPage`'s own lazy imports).
const NewModelPage = lazyRetry(async () => ({
  default: (await import('./pages/NewModelPage')).NewModelPage,
}))
const EditSourcePage = lazyRetry(async () => ({
  default: (await import('./pages/EditSourcePage')).EditSourcePage,
}))
const EditSourceFilePage = lazyRetry(async () => ({
  default: (await import('./pages/EditSourceFilePage')).EditSourceFilePage,
}))

function Editing({ children }: { children: ReactNode }) {
  return (
    <Suspense
      fallback={
        <div role="status" aria-label="Loading the editor" className="flex h-full flex-col gap-3 p-4">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="min-h-0 flex-1 rounded-xl" />
        </div>
      }
    >
      {children}
    </Suspense>
  )
}

export function App() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<CataloguePage />} />
        <Route
          path="new"
          element={
            <Editing>
              <NewModelPage />
            </Editing>
          }
        />
        <Route path="m/:slug" element={<CustomizePage />} />
        <Route
          path="m/:slug/source"
          element={
            <Editing>
              <EditSourcePage />
            </Editing>
          }
        />
        <Route
          path="m/:slug/source/:file"
          element={
            <Editing>
              <EditSourceFilePage />
            </Editing>
          }
        />
        <Route path="m/:slug/history" element={<HistoryPage />} />
        <Route path="m/:slug/versions" element={<VersionsPage />} />
        <Route path="m/:slug/prints" element={<TemplatePrintsPage />} />
        <Route path="history" element={<PrintsPage />} />
        {/* #9561 — an old `/prints…` address opens the same History page, with its path, query and hash. */}
        <Route path="prints/*" element={<MovedPrints />} />
        <Route path="printers" element={<PrintersPage />} />
        {/* #11784: a registry id is a UUID, so no printer's page is at this address. */}
        <Route path="printers/status" element={<PrinterStatusPage />} />
        <Route path="printers/:printerId" element={<PrintersPage />} />
        <Route path="recordings" element={<RecordingsPage />} />
        <Route path="recordings/:recordingId" element={<RecordingPage />} />
        <Route path="scan" element={<ScanPage />} />
        <Route path="devices" element={<DevicesPage />} />
        <Route path="fleet" element={<FleetPage />} />
        <Route path="fleet/sessions/:id" element={<FleetSessionPage />} />
        <Route path="fleet/desktops" element={<FleetDesktopsPage />} />
        <Route path="fleet/desktops/:id" element={<FleetDesktopPage />} />
        <Route path="fleet/shells/:id" element={<FleetShellPage />} />
        <Route path="edit/:outputId" element={<EditPage />} />
        <Route path="history/:archiveId" element={<PrintDetailPage />} />
        <Route path="history/queue/:itemId" element={<QueueItemPage />} />
        <Route path="library/*" element={<LibraryPage />} />
        <Route path="filament" element={<Navigate to={FILAMENT_HOME} replace />} />
        <Route path="filament/spools/:id" element={<SpoolPage />} />
        <Route path="filament/labels" element={<LabelsPage />} />
        {/* The swap wizard (#7168): name a spool, then its new place. */}
        <Route path="filament/swap" element={<SwapPage />} />
        {/* The hand-held Scan mode (#7273) moved to the top level; the old address redirects. */}
        <Route path="filament/scan" element={<Navigate to="/scan" replace />} />
        <Route path="filament/locations/:id" element={<LocationPage />} />
        <Route path="filament/types/:id" element={<TypePage />} />
        <Route path="filament/presets/:id" element={<PresetPage />} />
        {/* #9006 K3 — the purchasing pages moved to the Inventory area; the old paths keep their id, query and hash. */}
        <Route path="filament/suppliers/:id" element={<MovedPurchasing to={inventoryPaths.supplier} />} />
        <Route path="filament/invoices/:id" element={<MovedPurchasing to={inventoryPaths.invoice} />} />
        <Route path="filament/suppliers" element={<MovedPurchasingTab to={inventoryPaths.suppliers} />} />
        <Route path="filament/invoices" element={<MovedPurchasingTab to={inventoryPaths.invoices} />} />
        <Route path="filament/shopping-list" element={<MovedPurchasingTab to={inventoryPaths.shoppingList} />} />
        {/* One literal path per available tab (`pages/filament/tabs.ts`): e2e/page-titles.spec.ts reads these. */}
        <Route path="filament/spools" element={<FilamentPage tab="spools" />} />
        <Route path="filament/types" element={<FilamentPage tab="types" />} />
        <Route path="filament/presets" element={<FilamentPage tab="presets" />} />
        <Route path="filament/tags" element={<FilamentPage tab="tags" />} />
        <Route path="filament/locations" element={<FilamentPage tab="locations" />} />
        <Route path="filament/catalog" element={<FilamentPage tab="catalog" />} />
        <Route path="filament/metrics" element={<FilamentPage tab="metrics" />} />
        <Route path="filament/ledger" element={<FilamentPage tab="ledger" />} />
        {/* #7067 — the Inventory area; a lot opens its item's page at the lot's row. */}
        <Route path="inventory" element={<InventoryPage />} />
        <Route path="inventory/kinds" element={<KindsPage />} />
        <Route path="inventory/move-kinds" element={<MoveKindsPage />} />
        <Route path="inventory/invoices" element={<PurchasingPage tab="invoices" />} />
        <Route path="inventory/invoices/:id" element={<InvoicePage />} />
        <Route path="inventory/suppliers" element={<PurchasingPage tab="suppliers" />} />
        <Route path="inventory/suppliers/:id" element={<SupplierPage />} />
        <Route path="inventory/shopping-list" element={<PurchasingPage tab="shopping-list" />} />
        <Route path="inventory/metrics/purchasing" element={<PurchasingPage tab="metrics" />} />
        <Route path="inventory/items/:id" element={<ItemPage />} />
        <Route path="inventory/units/:id" element={<UnitPage />} />
        <Route path="inventory/lots/:id" element={<LotPage />} />
        <Route path="x/:code" element={<CodePage />} />
        <Route path="orders" element={<OrdersPage />} />
        <Route path="orders/profit" element={<ProfitPage />} />
        {/* #7067, spec §6.11 — the parts page moved into the Inventory, on the parts' kind (`PARTS_KIND`). */}
        <Route path="orders/parts" element={<Navigate to={inventoryPaths.kind(PARTS_KIND)} replace />} />
        <Route path="orders/:id" element={<OrderPage />} />
        <Route path="customers" element={<CustomersPage />} />
        <Route path="customers/:id" element={<CustomerPage />} />
        <Route path="storefront" element={<StorefrontPage />} />
        <Route path="storefront/listings/:id" element={<StorefrontListingPage />} />
        <Route path="station" element={<StationPage />} />
        <Route path="station/:place" element={<StationPage />} />
        <Route path="workflows" element={<WorkflowsPage />} />
        <Route path="workflows/flows" element={<WorkflowsPage tab="flows" />} />
        <Route path="workflows/events" element={<WorkflowsPage tab="events" />} />
        <Route path="workflows/flows/:id" element={<FlowPage />} />
        <Route path="workflows/runs/:id" element={<WorkflowRunPage />} />
        <Route path="activity" element={<ActivityPage />} />
        <Route path="activity/audit" element={<AuditLogPage />} />
        {/* The audit log and the hotend usage left Settings; their old addresses redirect. */}
        <Route path="settings/audits" element={<Navigate to="/activity/audit" replace />} />
        <Route path="settings/access/audit-log" element={<Navigate to="/activity/audit" replace />} />
        <Route path="settings/printers/hotend-usage" element={<Navigate to="/printers#hotend-usage" replace />} />
        <Route path="settings/*" element={<SettingsPage />} />
        {UiGalleryPage && <Route path="ui-gallery" element={<UiGalleryPage />} />}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  )
}
