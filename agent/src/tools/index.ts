import { activityTools } from './activity.js'
import { analyzerTools } from './analyzers.js'
import { approvalTools } from './approvals.js'
import { arrangeTools } from './arrange.js'
import { authoringTools } from './authoring.js'
import { browserTools } from './browser.js'
import { catalogueTools } from './catalogue.js'
import { customizerTools } from './customizer.js'
import { entityTools } from './entities.js'
import { farmTools } from './farm.js'
import { printerTools } from './printers.js'
import { fileTools } from './files.js'
import { filamentTools } from './filament.js'
import { filamentPurchasingTools } from './filamentPurchasing.js'
import { flowTools } from './flows.js'
import { flowTriggerTools } from './flowTriggers.js'
import { guideTools } from './guide.js'
import { historyTools } from './history.js'
import { hostedPluginTools } from './hostedPlugins.js'
import { inspectTools } from './inspect.js'
import { inventoryTools } from './inventory.js'
import { purchasingTools } from './purchasing.js'
import { libraryTools } from './libraries.js'
import { meshCheckTools } from './meshChecks.js'
import { meshModelTools } from './meshModels.js'
import { deviceTools } from './devices.js'
import { fleetReadTools } from './fleetReads.js'
import { fleetSearchTools } from './fleetSearch.js'
import { fleetDesktopTools } from './fleetDesktops.js'
import { fleetSessionTools } from './fleetSessions.js'
import { nfcTools } from './nfc.js'
import { orderTools } from './orders.js'
import { outputTools } from './outputs.js'
import { printTools } from './print.js'
import { receivingTools } from './receiving.js'
import { printHistoryTools, printMediaTools } from './prints.js'
import { printRecordingTools } from './printRecordings.js'
import { processPresetTools } from './processPresets.js'
import type { Tier } from '../auth/principal.js'
import type { Tool } from './registry.js'
import { sessionTools } from './sessions.js'
import { settingsTools } from './settings.js'
import { observabilityTools } from './observability.js'
import { slicerSettingsTools } from './slicerSettings.js'
import { delegationTools } from './delegation.js'
import { sourceFileTools } from './sourceFiles.js'
import { storeTools } from './store.js'
import { storefrontTools } from './storefront.js'
import { libraryCopyTools } from './libraryCopy.js'
import { makerworldTools } from './makerworld.js'
import { templateTools } from './templates.js'
import { toolCallTools } from './toolCalls.js'
import { printerKProfileTools } from './printerKProfiles.js'
import { printerSlotTools } from './printerSlots.js'
import { printerRefillTools } from './printerRefill.js'
import { traySpoolTools } from './traySpools.js'
import { workspaceTools } from './workspace.js'

// Every ScadBuddy tool, in one list both projections read (spec §5.1, D3).
// Not here yet: the tools in coverage.ts `PENDING_ROUTES`. The browser_*
// tools (#254, browser.ts) are in both projections: /mcp callers reach the
// tab they paired, the harness the tab its session is paired with. The
// session tools (#300) are sessions.ts.

export const ALL_TOOLS: readonly Tool[] = [
  ...activityTools,
  ...catalogueTools,
  ...meshModelTools,
  ...customizerTools,
  ...outputTools,
  ...meshCheckTools,
  ...arrangeTools,
  ...historyTools,
  ...sourceFileTools,
  ...fileTools,
  ...workspaceTools,
  ...templateTools,
  ...authoringTools,
  ...inspectTools,
  ...guideTools,
  ...libraryTools,
  ...settingsTools,
  ...storeTools,
  ...libraryCopyTools,
  ...makerworldTools,
  ...printTools,
  ...printHistoryTools,
  ...printMediaTools,
  ...printRecordingTools,
  ...farmTools,
  ...analyzerTools,
  ...traySpoolTools,
  ...printerSlotTools,
  ...printerRefillTools,
  ...printerKProfileTools,
  ...filamentTools,
  ...processPresetTools,
  ...slicerSettingsTools,
  ...observabilityTools,
  ...filamentPurchasingTools,
  ...nfcTools,
  ...deviceTools,
  ...fleetSearchTools,
  ...fleetReadTools,
  ...fleetSessionTools,
  ...fleetDesktopTools,
  ...receivingTools,
  ...printerTools,
  ...browserTools,
  ...delegationTools,
  ...approvalTools,
  ...sessionTools,
  ...toolCallTools,
  ...flowTools,
  ...flowTriggerTools,
  ...orderTools,
  ...inventoryTools,
  ...purchasingTools,
  ...entityTools,
  ...storefrontTools,
  ...hostedPluginTools,
]

const byName = new Map<string, Tool>()
for (const tool of ALL_TOOLS) {
  if (byName.has(tool.name)) throw new Error(`duplicate tool name ${tool.name}`)
  byName.set(tool.name, tool)
}

const HARNESS_PREFIX = 'mcp__scadbuddy__'

/**
 * A tool's tier from the name the Agent SDK reports (`mcp__scadbuddy__<name>`,
 * https://code.claude.com/docs/en/agent-sdk/custom-tools), for the harness
 * permission seam (#255, PR #354: `runHarness({ mcpServers, tierOf })`).
 * `undefined` for anything that is not a ScadBuddy tool, which that seam
 * treats as `outward` (spec §8.1).
 */
export function tierOf(toolName: string): Tier | undefined {
  return toolName.startsWith(HARNESS_PREFIX) ? byName.get(toolName.slice(HARNESS_PREFIX.length))?.risk : undefined
}
