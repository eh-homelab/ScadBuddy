import { L, spoolId, T } from '../src/mocks/features/filament/seed'
import { INVOICE, SUPPLIER } from '../src/mocks/features/purchasingSeed'
import { INVENTORY } from '../src/mocks/features/inventorySeed'

/**
 * One path per route of App.tsx, with the fixtures the other specs use.
 * `page-titles.spec.ts` "covers every route App.tsx declares" checks that it is complete.
 */
export const PAGES = [
  '/',
  '/new',
  '/m/name-keychain',
  '/m/name-keychain/source',
  '/m/name-keychain/source/helper.scad',
  '/m/name-keychain/history',
  '/m/name-keychain/versions',
  '/m/name-keychain/prints',
  // History (#9561); `/prints…`, its old address, redirects to it with the rest of the path.
  '/history',
  '/prints',
  // The printers and their slots (#8948).
  '/printers',
  // The printer status page (#11784), a Gooey page.
  '/printers/status',
  '/printers/00000000-0000-4000-8000-000000000001',
  // The recordings (#10975), every printer's and one printer's.
  '/recordings',
  '/recordings?printer=00000000-0000-4000-8000-000000000003',
  // One print recording (#7329), the mock's finished print (src/mocks/features/printRecordings.ts).
  '/recordings/20000000-0000-4000-8000-000000000002',
  '/history/35',
  // One queue item (#3744), from src/mocks/features/printQueue.ts: "Bracket.gcode.3mf · ScadBuddy".
  '/history/queue/260',
  '/edit/no-such-output',
  '/library',
  '/workflows',
  '/workflows/flows',
  '/workflows/flows/def-swap',
  '/workflows/events',
  '/workflows/runs/run-done',
  '/settings',
  '/settings/tools/builtin',
  '/activity',
  // The audit log (left Settings), and the old Settings addresses that redirect.
  '/activity/audit',
  '/settings/audits',
  '/settings/access/audit-log',
  '/settings/printers/hotend-usage',
  // Orders (#4249), with the mock's fixtures (src/mocks/features/orders/state.ts).
  '/orders',
  // The profit report (#5329): its tab is "Profit by model · ScadBuddy".
  '/orders/profit',
  // The old parts inventory (#5543) opens the Inventory on the Hardware kind (`PARTS_KIND`, #6949).
  '/orders/parts',
  '/orders/0e5a3c1e-1111-4222-8333-944455556661',
  '/customers',
  '/customers/c1a00000-0000-4000-8000-000000000001',
  // The storefront's listings (#4962): its tab is "Storefront · ScadBuddy".
  '/storefront',
  // A listing's editor (#6157): its tab is the listing's title, "New listing" for a new one.
  '/storefront/listings/new',
  // The Filament section (#6262): each tab, a seeded spool (#3) and a seeded type, from
  // src/mocks/features/filament/seed.ts.
  // `/filament` redirects to the Spools tab.
  '/filament',
  '/filament/spools',
  `/filament/spools/${spoolId(3)}`,
  '/filament/types',
  `/filament/types/${T.JADE}`,
  '/filament/presets',
  // A seeded preset's page (#7204): its tab is the preset's name.
  '/filament/presets/3',
  '/filament/tags',
  // Purchasing's old addresses (#6266) redirect to the pages for every item (#9006 K3), listed below.
  '/filament/suppliers',
  `/filament/suppliers/${SUPPLIER.BAMBU}`,
  '/filament/invoices',
  `/filament/invoices/${INVOICE.CONFIRMED_A}`,
  '/filament/locations',
  // A place's page and a scanned code (#6955): the code names the place, slot 1 of AMS-A, and
  // offers the mocks' flow that takes a place (#9833).
  `/filament/locations/${L.AMS_A1}`,
  '/x/L-4',
  // Flow task stations (#8062): the list of stations, and the Workshop's open tasks.
  '/station',
  `/station/${L.WORKSHOP}`,
  '/filament/catalog',
  '/filament/metrics',
  '/filament/shopping-list',
  '/filament/ledger',
  // Spool labels (#6264): with no spools chosen; page-titles.spec.ts "covers every route App.tsx declares" reads paths, not queries.
  '/filament/labels',
  // The swap wizard (#7168): without Web NFC it keeps the QR code and the pick by hand.
  '/filament/swap',
  // The phone page that reads tags (#7273, the hand-held Scan mode): without Web NFC it shows
  // how to open it on a phone. `/filament/scan`, its old address, redirects to it.
  '/scan',
  '/filament/scan',
  // Paired phones (#7905), with the mock's two devices (src/mocks/features/devices.ts).
  '/devices',
  // The agent fleet (#7994), with the mock's sessions and rotations (src/mocks/features/fleet.ts).
  '/fleet',
  // One fleet session (#9414), the mock's session with stored messages (src/mocks/features/fleetSession.ts).
  '/fleet/sessions/c8b24e1d-2d5f-4b20-a63e-32f21dc29980',
  // One recorded shell of a fleet machine (#11495), the mocked build's own (src/mocks/features/fleetShells.ts).
  '/fleet/shells/5e110000-0000-4000-8000-000000000001',
  // The remote desktops (#11899), and one that is gone: the mock has none open at the start.
  '/fleet/desktops',
  '/fleet/desktops/0-gone',
  // The Inventory area (#7067), with the mock's seeded items (src/mocks/features/inventorySeed.ts).
  '/inventory',
  '/inventory/kinds',
  // The kinds of stock move (#7925), with the mock's built-in kinds (src/mocks/features/inventory.ts).
  '/inventory/move-kinds',
  `/inventory/items/${INVENTORY.HOOK}`,
  `/inventory/units/${INVENTORY.NOZZLE_UNIT}`,
  // A lot opens its item's page, which names the tab.
  `/inventory/lots/${INVENTORY.HOOK_LOT}`,
  // Purchasing for every item (#9006 K3): a seeded supplier and a seeded invoice, from
  // src/mocks/features/purchasingSeed.ts.
  '/inventory/suppliers',
  `/inventory/suppliers/${SUPPLIER.BAMBU}`,
  '/inventory/invoices',
  `/inventory/invoices/${INVOICE.CONFIRMED_A}`,
  '/inventory/shopping-list',
  '/inventory/metrics/purchasing',
  // The component gallery (#3653): in the mocked build only, which the specs that import this list run on.
  '/ui-gallery',
]
