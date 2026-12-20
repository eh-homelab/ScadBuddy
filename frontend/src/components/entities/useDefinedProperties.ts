import { useEffect, useState } from 'react'
import { entityApi, type PropertyValue } from './api'

type Values = Record<string, PropertyValue | undefined>

/**
 * An entity's own property values for a form that edits them (#7703): `defined` is the form's,
 * `definedBefore` the stored ones a save compares with. `ref` null (a new entity) reads nothing.
 * A key typed before the read answers keeps what was typed (#7951); a failed read sets `error`
 * from `failed` and leaves the form open. A new `ref`, or a new `resetKey` (a new form for the
 * same `ref`, such as a new entity copied from another), starts again from nothing.
 */
export function useDefinedProperties(ref: string | null, failed: (cause: unknown) => string, resetKey = '') {
  const [defined, setDefined] = useState<Values>({})
  const [definedBefore, setDefinedBefore] = useState<Values>({})
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setDefined({})
    setDefinedBefore({})
    setError(null)
    if (ref !== null)
      entityApi.properties(ref).then(
        (own) => {
          if (!live) return
          const values = Object.fromEntries(own.map((p) => [p.key, p.value]))
          setDefined((typed) => ({ ...values, ...typed }))
          setDefinedBefore(values)
        },
        (cause: unknown) => live && setError(failed(cause)),
      )
    return () => {
      live = false
    }
    // `failed` only words the error: a new function each render must not read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, resetKey])
  return { defined, setDefined, definedBefore, setDefinedBefore, error }
}
