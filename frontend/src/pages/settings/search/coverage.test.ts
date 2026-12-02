import { describe, expect, it } from 'vitest'
import { settingDocs } from '../../../mocks/fixtures'
import { AREAS, SECTION_REGISTRY } from '../registry'
import { DEPLOYMENT_ONLY, EDITED_ELSEWHERE, NO_CONTROL } from './coverage'
import { keysOf } from './index'

const docKeys = Object.keys(settingDocs ?? {})
const lists = { DEPLOYMENT_ONLY, EDITED_ELSEWHERE, NO_CONTROL }

describe('settings search coverage', () => {
  it('claims every documented key once: by one section or by one list', () => {
    const wrong: string[] = []
    for (const key of docKeys) {
      const owners = [
        ...SECTION_REGISTRY.filter((s) => keysOf(s).includes(key)).map((s) => `section ${s.id}`),
        ...Object.entries(lists)
          .filter(([, list]) => key in list)
          .map(([name]) => `list ${name}`),
      ]
      if (owners.length !== 1) wrong.push(`${key}: claimed by [${owners.join(', ')}]`)
    }
    expect(wrong).toEqual([])
  })

  it('claims only documented keys', () => {
    for (const section of SECTION_REGISTRY) {
      for (const key of keysOf(section)) {
        expect(docKeys, `section ${section.id} claims ${key}, which has no doc`).toContain(key)
      }
    }
  })

  it('gives each list entry a reason and a documented key', () => {
    for (const [name, list] of Object.entries(lists)) {
      for (const [key, value] of Object.entries(list)) {
        const reason = typeof value === 'string' ? value : value.reason
        expect(reason.trim(), `${name}.${key} has no reason`).not.toBe('')
        expect(docKeys, `${name} names ${key}, which has no doc`).toContain(key)
      }
    }
    for (const [key, entry] of Object.entries(EDITED_ELSEWHERE)) {
      expect(entry.href.startsWith('/'), `${key} href`).toBe(true)
      expect(entry.where.trim(), `${key} where`).not.toBe('')
    }
  })

  it('lists controls for each agent-served section that claims no keys', () => {
    const served = AREAS.filter((a) => a.servedByAgent).map((a) => a.id)
    for (const section of SECTION_REGISTRY) {
      if (!served.includes(section.area) || keysOf(section).length > 0) continue
      expect(section.entries?.length ?? 0, `${section.id} has no keys and no entries`).toBeGreaterThan(0)
    }
  })
})
