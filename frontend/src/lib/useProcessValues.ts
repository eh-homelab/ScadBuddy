import { useEffect, useState } from 'react'
import { api } from '../api/client'
import type { PrintChoices, ProcessValues } from '../api/types'

/**
 * #2998 — every value of the process preset `choices` resolve to on a printer of
 * `printerModel` (the choices view's `printer_model`), read only while
 * `wanted` (a "Slicer settings" list was opened) and again when the choices change.
 * `values` is `null` until read, or when they could not be read (`unread` says why).
 * `partKeys` (#10024) is the keys a part takes, given whether or not the values were
 * read; `null` until the route answers.
 */
export function useProcessValues(wanted: boolean, choices: PrintChoices | null, printerModel?: string) {
  const key = wanted && choices ? JSON.stringify([choices, printerModel]) : null
  const [read, setRead] = useState<{ key: string; answer: ProcessValues | null; error: string | null } | null>(null)
  useEffect(() => {
    if (key === null) return
    let live = true
    const [asked, model] = JSON.parse(key) as [PrintChoices, string | null]
    api
      .processValues(asked, model ?? undefined)
      .then((answer) => live && setRead({ key, answer, error: null }))
      .catch((cause: unknown) =>
        live && setRead({ key, answer: null, error: cause instanceof Error ? cause.message : String(cause) }),
      )
    return () => {
      live = false
    }
  }, [key])
  const current = read !== null && read.key === key ? read : null
  const answer = current?.answer ?? null
  return {
    values: answer?.resolved ? (answer.values ?? {}) : null,
    unread: current === null ? null : (current.error ?? (answer?.resolved ? null : (answer?.reason ?? 'not read'))),
    partKeys: answer?.part_keys ?? null,
    loading: key !== null && current === null,
  }
}
