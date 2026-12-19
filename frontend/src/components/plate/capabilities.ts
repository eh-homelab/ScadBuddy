/**
 * #6277 — what a host lets `PlateEditor` do (spec
 * `docs/superpowers/specs/2026-11-14-web-bambu-studio-design.md` §4.1, verbatim). Every
 * capability is off unless the host turns it on, and the editor draws only the controls of the
 * ones that are on. A capability opens no route: the server checks the caller on save (§4.5).
 */
export type Capabilities = {
  select?: 'objects' | 'parts' | 'both' | false
  multiSelect?: boolean
  transform?: { move?: boolean; rotate?: boolean; scale?: boolean; layOnFace?: boolean; dropToBed?: boolean; toPlate?: boolean }
  split?: { toObjects?: boolean; toParts?: boolean }
  merge?: boolean
  delete?: boolean
  duplicate?: boolean
  filament?: boolean // change a part's filament slot
  recolour?: boolean // storefront: pick a colour from the allowed list
  settings?: 'object' | 'part' | 'both' | false
  assemblies?: boolean
  order?: boolean // reorder objects (print order for by object)
  layers?: boolean // the cut-at-height slider that PlateScene has today
  toolpath?: boolean // the G-code view that components/print/ToolpathScene.tsx has today
}

/** The read-only hosts' capabilities (§4.1: print history, library file details). */
export const VIEW_AND_SELECT: Capabilities = { select: 'both', multiSelect: true }

/** Whether any capability that edits the plate is on, so the editor draws its undo and redo. */
export function edits(capabilities: Capabilities): boolean {
  const { transform, split } = capabilities
  return Boolean(
    (transform && Object.values(transform).some(Boolean)) ||
      (split && Object.values(split).some(Boolean)) ||
      capabilities.merge ||
      capabilities.delete ||
      capabilities.duplicate ||
      capabilities.filament ||
      capabilities.recolour ||
      capabilities.settings ||
      capabilities.assemblies ||
      capabilities.order,
  )
}
