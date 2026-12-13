/**
 * #10287 — whether the slice under way waits for the file's mesh repair: the print
 * repairs the mesh, the request that starts the slice has not answered (the repair is
 * taken there, before a slicer has the file: `usePreviewSlice` `starting`), and the
 * check of the choices on screen says that the file's repair still runs
 * (`usePrintCheck` `current`, `meshRepairPending`). A check of older choices does not
 * count: its repair can be over. A read of a running slice says nothing of the repair
 * (`SlicePreview.preparing` is the slicer's own step, after the repair).
 */
export function sliceWaitsForRepair({
  repairs,
  starting,
  checkCurrent,
  repairPending,
}: {
  repairs: boolean
  starting: boolean
  checkCurrent: boolean
  repairPending: boolean
}): boolean {
  return repairs && starting && checkCurrent && repairPending
}
