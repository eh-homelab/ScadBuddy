import { useCallback, useEffect, useRef, useState } from 'react'
import { readRemoteFolders, type RemoteFolder } from '../../api/fleetRemoteFolders'
import { isMoving } from './remoteFolders'

/** How often the page reads the folders again while fleetd is about to report one. */
export const FOLDERS_POLL_MS = 3_000

/** How many such reads show no change before the page leaves it to its own slower read: an old fleetd reports nothing. */
export const FOLDERS_POLL_READS = 40

/**
 * #11805 — the Remote Control folders of every machine. A failed read keeps what is on screen, and a core
 * that does not serve them shows no control (`folders` stays undefined). Only the newest read lands, and a
 * change the person just made supersedes every read begun before it.
 */
export function useRemoteFolders() {
  const [folders, setFolders] = useState<readonly RemoteFolder[]>()
  const seq = useRef(0)

  const load = useCallback(async () => {
    const mine = ++seq.current
    try {
      const read = await readRemoteFolders()
      if (mine === seq.current) setFolders(read.folders)
    } catch {
      // Kept as it was.
    }
  }, [])

  const saved = useCallback((folder: RemoteFolder) => {
    seq.current++
    setFolders((shown = []) => (shown.some((known) => known.id === folder.id) ? shown.map((known) => (known.id === folder.id ? folder : known)) : [...shown, folder]))
  }, [])

  const removed = useCallback((id: string) => {
    seq.current++
    setFolders((shown) => shown?.filter((known) => known.id !== id))
  }, [])

  // A change of what moves starts the count again.
  const moving = (folders ?? []).filter(isMoving).map((folder) => `${folder.id} ${folder.state}`).join()
  useEffect(() => {
    if (!moving) return
    let reads = 0
    const timer = setInterval(() => {
      if (document.hidden) return
      void load()
      if (++reads >= FOLDERS_POLL_READS) clearInterval(timer)
    }, FOLDERS_POLL_MS)
    return () => clearInterval(timer)
  }, [moving, load])

  return { folders, load, saved, removed }
}
