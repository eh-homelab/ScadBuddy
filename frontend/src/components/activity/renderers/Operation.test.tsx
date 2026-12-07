import { screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Activity } from '../../../api/types'
import { seedActivity } from '../../../mocks/features/activity'
import { resetMockState } from '../../../mocks/handlers'
import { renderPage } from '../../../test/utils'
import { ActivityDrawer } from '../ActivityDrawer'
import { rendererFor } from './index'

const OUTPUT = 'a'.repeat(32)

function opRow(name: string, subject: string, extra: Partial<Activity> = {}): Activity {
  return {
    id: `operation:${name}-1`,
    kind: `operation.${name}`,
    status: 'succeeded',
    title: `Operation ${name}`,
    principal: 'token:t1',
    session: null,
    via_tool: null,
    subject,
    parent_id: null,
    detail: {},
    created_at: '2026-10-02T08:00:00Z',
    updated_at: '2026-10-02T08:00:00Z',
    finished_at: '2026-10-02T08:00:00Z',
    ...extra,
  }
}

async function open(row: Activity) {
  seedActivity([row])
  renderPage(<ActivityDrawer id={row.id} onClose={() => {}} />)
}

describe('the operation renderer', () => {
  beforeEach(() => {
    resetMockState()
    window.localStorage.clear()
  })

  it('reads a bare subject as an output for send and as a model for model_*', () => {
    const thumb = (name: string, subject: string) => rendererFor(`operation.${name}`)?.thumbnail?.(opRow(name, subject))
    expect(thumb('send', OUTPUT)).toBe(`/api/v1/outputs/${OUTPUT}/thumbnail`)
    expect(thumb('output_rename', `output:${OUTPUT}`)).toBe(`/api/v1/outputs/${OUTPUT}/thumbnail`)
    expect(thumb('model_update', 'name-keychain')).toContain('/api/v1/models/name-keychain/thumbnail')
    expect(thumb('output_create', 'name-keychain')).toContain('/api/v1/models/name-keychain/thumbnail')
    expect(thumb('send', 'library:140')).toBe('/api/v1/print/library/140/thumbnail')
    expect(thumb('preview_slice', 'library-140')).toBe('/api/v1/print/library/140/thumbnail')
    // A print archive's thumbnail route asks Bambuddy: the list asks nothing for it (#9624).
    expect(thumb('reprint', 'archive:35')).toBeNull()
    expect(thumb('flow_run', 'flow:abc')).toBeNull()
    expect(thumb('order_item_edit', 'order_item:7')).toBeNull()
    expect(thumb('library_delete', 'library-files')).toBeNull()
    expect(rendererFor('operation.send')).not.toBeNull()
  })

  it('shows an output with its model and a link to it', async () => {
    await open(opRow('send', OUTPUT))
    const img = await screen.findByRole('img', { name: 'The output Reagan' })
    expect(img).toHaveAttribute('src', `/api/v1/outputs/${OUTPUT}/thumbnail`)
    expect(img.closest('a')).toHaveAttribute('href', `/edit/${OUTPUT}`)
    expect(screen.getByRole('link', { name: 'name-keychain' })).toHaveAttribute('href', '/m/name-keychain')
  })

  it('shows a library file with its name and page', async () => {
    await open(opRow('send', 'library:140'))
    expect(await screen.findByText('keychain-reagan.3mf')).toBeInTheDocument()
    const img = screen.getByRole('img', { name: 'The library file keychain-reagan.3mf' })
    expect(img.closest('a')).toHaveAttribute('href', '/library?details=140')
  })

  it('shows a print archive with a link to its page', async () => {
    await open(opRow('reprint', 'archive:35'))
    const link = await screen.findByRole('link', { name: 'Print #35' })
    expect(link).toHaveAttribute('href', '/history/35')
  })

  it('shows a model by its slug', async () => {
    await open(opRow('model_update', 'name-keychain'))
    expect(await screen.findByRole('img', { name: 'The model name-keychain' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'name-keychain' })).toHaveAttribute('href', '/m/name-keychain')
  })

  it('links the order and its line item from the ids on the row', async () => {
    await open(opRow('order_item_edit', 'order_item:i3', { detail: { refs: { order_id: 'o9', item_id: 'i3' } } }))
    expect(await screen.findByRole('link', { name: 'o9' })).toHaveAttribute('href', '/orders/o9')
    expect(screen.getByRole('link', { name: 'i3' })).toHaveAttribute('href', '/orders/o9?item=i3')
  })

  it('links the order of any operation whose row names one', async () => {
    await open(opRow('order_ship', 'fulfilment:f1', { detail: { refs: { order_id: 'o9', fulfilment_id: 'f1' } } }))
    expect(await screen.findByRole('link', { name: 'o9' })).toHaveAttribute('href', '/orders/o9')
    expect(screen.queryByText('Line item')).toBeNull()
  })

  it('names an order line item and shows no link', async () => {
    await open(opRow('order_item_edit', 'order_item:7'))
    expect(await screen.findByText('Line item')).toBeInTheDocument()
    expect(screen.getByText('7')).toBeInTheDocument()
    expect(screen.queryByText(/Order line item/)).toBeNull()
    expect(screen.queryByRole('link', { name: '7' })).toBeNull()
  })

  it('says why when the asset cannot be read', async () => {
    await open(opRow('send', 'f'.repeat(32)))
    expect(await screen.findByText(/^Could not load the output: /)).toBeInTheDocument()
  })

  it('shows no hero for any other subject', async () => {
    await open(opRow('flow_run', 'flow:abc'))
    expect(await screen.findByText('Operation flow_run')).toBeInTheDocument()
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.queryByText(/^Could not load/)).toBeNull()
  })
})
