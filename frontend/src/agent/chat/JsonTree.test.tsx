import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FOLD_DEPTH, FOLD_ENTRIES, JsonTree } from './JsonTree'
import { type Json, prettyJson } from './json'
import { Markdown } from './Markdown'

describe('JsonTree (#886)', () => {
  it('lays a value out as prettyJson prints it, keys and values apart', () => {
    const value = { a: 'b', n: 2, list: [1, true, null], empty: {}, none: [] }
    const { container } = render(<pre><JsonTree value={value} /></pre>)
    expect(container.textContent).toBe(prettyJson(value))
    expect([...container.querySelectorAll('[data-token="key"]')].map((e) => e.textContent)).toEqual(['"a"', '"n"', '"list"', '"empty"', '"none"'])
  })

  it('starts a long list folded and opens it on a click', async () => {
    const user = userEvent.setup()
    const value = { rows: Array.from({ length: FOLD_ENTRIES + 1 }, (_, i) => i) }
    const { container } = render(<pre><JsonTree value={value} /></pre>)
    const fold = screen.getByRole('button', { name: `Open rows, ${FOLD_ENTRIES + 1} items` })
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    expect(container.textContent).toContain(`[ … ${FOLD_ENTRIES + 1} items ]`)
    await user.click(fold)
    expect(container.textContent).toBe(prettyJson(value))
    await user.click(screen.getByRole('button', { name: `Fold rows, ${FOLD_ENTRIES + 1} items` }))
    expect(container.textContent).toContain(`[ … ${FOLD_ENTRIES + 1} items ]`)
  })

  it('starts a value this deep folded, and never the top one', () => {
    let value: { [key: string]: Json } = { leaf: 1 }
    for (let i = 0; i < FOLD_DEPTH; i++) value = { [`d${FOLD_DEPTH - 1 - i}`]: value }
    const top = Object.fromEntries(Array.from({ length: FOLD_ENTRIES + 1 }, (_, i) => [`k${i}`, i]))
    render(<pre><JsonTree value={{ ...value, ...top }} /></pre>)
    expect(screen.getAllByRole('button', { expanded: false }).map((b) => b.getAttribute('aria-label'))).toEqual(['Open d2, 1 key'])
    expect(screen.getByRole('button', { name: /^Fold object/ })).toHaveAttribute('aria-expanded', 'true')
  })
})

describe('Markdown JSON blocks (#886)', () => {
  it('lays out a json block, and an unmarked one that parses, with Copy', () => {
    const { container } = render(<Markdown text={'```json\n{"a":[1,2]}\n```\n\n```\n[{"b":null}]\n```'} />)
    const blocks = container.querySelectorAll('code[data-lang="json"]')
    expect(blocks).toHaveLength(2)
    expect(blocks[0]!.textContent).toBe('{\n  "a": [\n    1,\n    2\n  ]\n}')
    expect(blocks[1]!.querySelector('[data-token="key"]')).toHaveTextContent('"b"')
    expect(screen.getAllByRole('button', { name: 'Copy JSON' })).toHaveLength(2)
  })

  it('leaves a block that does not parse, or is not JSON, as it is', () => {
    const { container } = render(<Markdown text={'```json\n{"cut": "sh\n```\n\n```scad\n[1]\n```\n\n```json\n{"open": 1'} />)
    expect(screen.queryByRole('button', { name: 'Copy JSON' })).toBeNull()
    expect([...container.querySelectorAll('code')].map((c) => c.textContent)).toEqual(['{"cut": "sh', '[1]', '{"open": 1'])
  })
})
