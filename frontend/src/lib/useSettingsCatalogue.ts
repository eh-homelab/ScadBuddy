import { useEffect, useState } from 'react'
import { loadSettingsCatalogue, type SettingsCatalogue } from '../api/settingsCatalogue'

/**
 * #6281 — Bambu Studio's settings catalogue, read once `enabled` is first true. Null until it
 * is read, where core does not serve it, and after a failed read: a settings list then shows
 * each key as it is, and every key stays editable.
 */
export function useSettingsCatalogue(enabled: boolean): SettingsCatalogue | null {
  const [catalogue, setCatalogue] = useState<SettingsCatalogue | null>(null)
  useEffect(() => {
    if (!enabled) return
    let live = true
    loadSettingsCatalogue().then(
      (read) => {
        if (live) setCatalogue(read)
      },
      () => {},
    )
    return () => {
      live = false
    }
  }, [enabled])
  return catalogue
}
