import { CheckIcon, PlusIcon, RefreshCwIcon } from 'lucide-react'
import { type FormEvent, useEffect, useId, useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../../api/client'
import { getSpool, getType } from '../../../api/filament'
import { filamentLinks } from '../../../lib/filamentLinks'
import { entityApi, type PropertyValue } from '../../entities/api'
import { HandWay } from '../IdentifySpool'
import { type KeyChoice, PROPERTY_KEY, choiceFor, holds, keyChoices, keyLabel, valueWith } from './saveCodeKeys'
import { type ScanSpool, useScanSpool } from './scanSpool'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

interface Facts {
  choices: KeyChoice[]
  values: Record<string, PropertyValue>
  type: { id: string; number: number } | null
}

interface Saved {
  text: string
  to: string
  where: string
}

function reasonOf(cause: unknown, fallback: string): string {
  return cause instanceof ApiError ? cause.detail : fallback
}

/**
 * #8470 — under a scanned code that names nothing: "Add `<code>` to Spool #N as …", onto the
 * spool the Scan page has open (`useScanSpool`), with the keys a code is saved as. A code of 8 to
 * 14 digits can go onto the spool's type as its GTIN too, since every spool of the type shares
 * it. With no spool open, it offers the picker. Outside the Scan page it shows nothing.
 */
export function SaveCode({ text }: { text: string }) {
  const page = useScanSpool()
  const [picking, setPicking] = useState(false)
  if (!page) return null
  const { spool, open } = page
  if (picking || !spool) {
    return (
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        {picking ? (
          <>
            <p className="font-medium">Choose the spool to add {text} to</p>
            <HandWay
              onIdentified={(chosen) => {
                if (chosen) open({ id: chosen.id, number: chosen.number })
                setPicking(false)
              }}
            />
            <Button type="button" variant="ghost" className="h-11 self-start" onClick={() => setPicking(false)}>
              Cancel
            </Button>
          </>
        ) : (
          <>
            <p className="text-muted-foreground">Add this code to a spool, so that the next scan of it opens the spool.</p>
            <Button type="button" variant="outline" className="h-11 self-start" onClick={() => setPicking(true)}>
              <PlusIcon /> Choose a spool
            </Button>
          </>
        )}
      </div>
    )
  }
  return <SaveOnto key={spool.id} text={text} spool={spool} onChange={() => setPicking(true)} />
}

function SaveOnto({ text, spool, onChange }: { text: string; spool: ScanSpool; onChange: () => void }) {
  const entity = `spool:${spool.id}`
  const gtin = /^\d{8,14}$/.test(text.trim())
  const [facts, setFacts] = useState<Facts | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<Saved | null>(null)
  const [another, setAnother] = useState(false)
  const [newKey, setNewKey] = useState('')
  const keyId = useId()

  useEffect(() => {
    let alive = true
    Promise.all([getSpool(spool.id), entityApi.entityPropertySchema(entity), entityApi.propertySchema('spool_type'), entityApi.properties(entity)]).then(
      async ([row, own, types, properties]) => {
        let type: Facts['type'] = null
        if (gtin && row.type_id) {
          try {
            type = { id: row.type_id, number: (await getType(row.type_id)).number }
          } catch {
            // A type that cannot be read is not offered; the spool still is.
          }
        }
        if (!alive) return
        setFacts({ choices: keyChoices(own.schema, types.schema), values: Object.fromEntries(properties.map((one) => [one.key, one.value])), type })
      },
      (cause: unknown) => {
        if (alive) setError(`The spool's keys could not be read: ${reasonOf(cause, 'try again')}.`)
      },
    )
    return () => {
      alive = false
    }
  }, [spool.id, entity, gtin])

  const code = text.trim()
  const spoolName = `Spool #${spool.number}`

  /** Reads the entity's value of `choice.key` now, then saves the code onto it. */
  async function save(target: string, choice: KeyChoice, where: string, to: string) {
    setBusy(`${target}:${choice.key}`)
    setError(null)
    try {
      const now = await entityApi.properties(target)
      const value = valueWith(now.find((one) => one.key === choice.key)?.value, code, choice.list)
      const after = await entityApi.setProperties(target, { [choice.key]: value })
      if (target === entity) setFacts((was) => (was ? { ...was, values: Object.fromEntries(after.map((one) => [one.key, one.value])) } : was))
      setSaved({ text: `Added ${code} to ${where} as ${keyLabel(choice.key)}.`, to, where })
      setAnother(false)
    } catch (cause) {
      setError(`${code} was not added: ${reasonOf(cause, 'try again')}.`)
    } finally {
      setBusy(null)
    }
  }

  function submitKey(event: FormEvent) {
    event.preventDefault()
    const key = newKey.trim()
    if (!PROPERTY_KEY.test(key)) {
      setError('A key starts with a lower-case letter and has only lower-case letters, digits and _.')
      return
    }
    void save(entity, choiceFor(key, facts?.choices ?? []), spoolName, filamentLinks.spool(spool.id))
  }

  return (
    <section aria-label={`Add ${code} to ${spoolName}`} className="flex flex-col gap-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <p className="font-medium">
          Add <span className="break-all">{code}</span> to {spoolName} as
        </p>
        <Button type="button" variant="link" className="h-11 px-0" onClick={onChange}>
          <RefreshCwIcon /> Other spool
        </Button>
      </div>
      {!facts && !error && <p className="text-muted-foreground">Reading the spool's keys…</p>}
      {facts && (
        <div className="flex flex-wrap gap-2">
          {facts.choices.map((choice) => {
            const now = facts.values[choice.key]
            const has = holds(now, code)
            const replaces = !choice.list && typeof now === 'string' && now.trim() !== '' && !has ? now : null
            return (
              <Button
                key={choice.key}
                type="button"
                variant="outline"
                className="h-11"
                disabled={busy !== null || has}
                onClick={() => void save(entity, choice, spoolName, filamentLinks.spool(spool.id))}
              >
                {has && <CheckIcon />}
                {keyLabel(choice.key)}
                {replaces && (
                  <>
                    {' '}
                    <span className="font-normal text-muted-foreground">(replaces {replaces})</span>
                  </>
                )}
                {has && (
                  <>
                    {' '}
                    <span className="font-normal text-muted-foreground">(has it)</span>
                  </>
                )}
              </Button>
            )
          })}
          {!another && (
            <Button type="button" variant="ghost" className="h-11" disabled={busy !== null} onClick={() => setAnother(true)}>
              <PlusIcon /> Another key
            </Button>
          )}
        </div>
      )}
      {facts && another && (
        <form onSubmit={submitKey} className="flex flex-wrap items-end gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <label htmlFor={keyId} className="text-muted-foreground">
              Key
            </label>
            <Input id={keyId} value={newKey} onChange={(event) => setNewKey(event.target.value)} placeholder="such as batch" autoComplete="off" className="h-11 text-base" />
          </div>
          <Button type="submit" className="h-11" disabled={busy !== null || !newKey.trim()}>
            Add
          </Button>
        </form>
      )}
      {facts?.type && (
        <div className="flex flex-col gap-1">
          <p className="text-muted-foreground">Every spool of Type T-{facts.type.number} shares its GTIN.</p>
          <Button
            type="button"
            variant="outline"
            className="h-11 self-start"
            disabled={busy !== null}
            onClick={() => void save(`spool_type:${facts.type!.id}`, { key: 'gtin', list: true }, `Type T-${facts.type!.number}`, filamentLinks.type(facts.type!.id))}
          >
            Add to Type T-{facts.type.number} as GTIN
          </Button>
        </div>
      )}
      {saved && (
        <p role="status" className="flex flex-wrap items-center gap-x-2">
          <CheckIcon className="size-4 text-primary" aria-hidden="true" />
          {saved.text}
          <Link to={saved.to} className="text-primary underline-offset-2 hover:underline">
            Open {saved.where}
          </Link>
        </p>
      )}
      {error && (
        <p role="alert" className="text-warn">
          {error}
        </p>
      )}
    </section>
  )
}
