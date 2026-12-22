import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { JsonView } from '../../components/assistant/JsonView'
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

  it('folds a list that grows past FOLD_ENTRIES while it streams, and keeps a fold the person chose', async () => {
    const user = userEvent.setup()
    const rows = (n: number) => ({ rows: Array.from({ length: n }, (_, i) => i) })
    const { container, rerender } = render(<pre><JsonTree value={rows(2)} /></pre>)
    expect(container.textContent).toBe(prettyJson(rows(2)))
    rerender(<pre><JsonTree value={rows(FOLD_ENTRIES + 1)} /></pre>)
    expect(container.textContent).toContain(`[ … ${FOLD_ENTRIES + 1} items ]`)
    await user.click(screen.getByRole('button', { name: `Open rows, ${FOLD_ENTRIES + 1} items` }))
    rerender(<pre><JsonTree value={rows(FOLD_ENTRIES + 2)} /></pre>)
    expect(container.textContent).toBe(prettyJson(rows(FOLD_ENTRIES + 2)))
  })

  it('drops a chosen fold when a list turns into an object (#11317)', async () => {
    const user = userEvent.setup()
    const { container, rerender } = render(<pre><JsonTree value={{ x: [1, 2] }} /></pre>)
    await user.click(screen.getByRole('button', { name: 'Fold x, 2 items' }))
    expect(container.textContent).toContain('[ … 2 items ]')
    rerender(<pre><JsonTree value={{ x: { a: 1 } }} /></pre>)
    expect(container.textContent).toBe(prettyJson({ x: { a: 1 } }))
  })

  it('drops a chosen fold when an object turns into a list (#11331)', async () => {
    const user = userEvent.setup()
    const { container, rerender } = render(<pre><JsonTree value={{ x: { a: 1, b: 2 } }} /></pre>)
    await user.click(screen.getByRole('button', { name: 'Fold x, 2 keys' }))
    expect(container.textContent).toContain('{ … 2 keys }')
    rerender(<pre><JsonTree value={{ x: [1] }} /></pre>)
    expect(container.textContent).toBe(prettyJson({ x: [1] }))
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

  it('leaves an unmarked list of numbers, an OpenSCAD vector, as it was written', () => {
    const { container } = render(<Markdown text={'```\n[10, 20, 5]\n```\n\n```\n[[1, 2], [3, 4]]\n```\n\n```json\n[10, 20, 5]\n```'} />)
    expect([...container.querySelectorAll('code')].map((c) => [c.getAttribute('data-lang'), c.textContent])).toEqual([
      [null, '[10, 20, 5]'],
      [null, '[[1, 2], [3, 4]]'],
      ['json', prettyJson([10, 20, 5])],
    ])
  })

  it('leaves a block as written when laying it out again would change it', () => {
    const text = '{"id": 12345678901234567890, "width": 1.0}'
    render(<Markdown text={'```json\n' + text + '\n```'} />)
    expect(screen.getByText(text)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Copy JSON' })).not.toBeInTheDocument()
  })

  it('does not submit the form a block sits in when Copy JSON is pressed', async () => {
    const user = userEvent.setup()
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } })
    const submit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault())
    render(<form onSubmit={submit}><Markdown text={'```json\n{"a": 1}\n```'} /></form>)
    await user.click(screen.getByRole('button', { name: 'Copy JSON' }))
    expect(await screen.findByText('Copied')).toBeInTheDocument()
    expect(submit).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('leaves a block that does not parse, or is not JSON, as it is', () => {
    const { container } = render(<Markdown text={'```json\n{"cut": "sh\n```\n\n```scad\n[1]\n```\n\n```json\n{"open": 1'} />)
    expect(screen.queryByRole('button', { name: 'Copy JSON' })).toBeNull()
    expect([...container.querySelectorAll('code')].map((c) => c.textContent)).toEqual(['{"cut": "sh', '[1]', '{"open": 1'])
  })
})

describe('Copy while a block is folded (#886)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    window.getSelection()?.removeAllRanges()
  })

  /** A frame that may not write the clipboard (Bambuddy's): `writeText` refuses, and the fallback's selection is kept. */
  function refuseClipboard(): () => string | undefined {
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn().mockRejectedValue(new DOMException('denied', 'NotAllowedError')) } })
    let copied: string | undefined
    Object.defineProperty(document, 'execCommand', {
      value: vi.fn(() => {
        copied = window.getSelection()?.getRangeAt(0).toString()
        return true
      }),
      configurable: true,
    })
    return () => copied
  }

  const value = { rows: Array.from({ length: FOLD_ENTRIES + 1 }, (_, i) => i) }

  it("a tool call's result copies the whole JSON through the fallback", async () => {
    const user = userEvent.setup()
    const copied = refuseClipboard()
    render(<JsonView label="Result" value={JSON.stringify(value)} />)
    expect(screen.getByRole('button', { name: `Open rows, ${FOLD_ENTRIES + 1} items` })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Copy result' }))
    expect(await screen.findByText('Copied')).toBeInTheDocument()
    expect(copied()).toBe(prettyJson(value))
  })

  it('says a copy failed and leaves no hidden text selected', async () => {
    const user = userEvent.setup()
    refuseClipboard()
    Object.defineProperty(document, 'execCommand', { value: vi.fn(() => false), configurable: true })
    render(<Markdown text={'```json\n' + JSON.stringify(value) + '\n```'} />)
    await user.click(screen.getByRole('button', { name: 'Copy JSON' }))
    expect(await screen.findByText('Not copied')).toBeInTheDocument()
    expect(window.getSelection()?.rangeCount).toBe(0)
  })

  it('keeps no hidden copy of the JSON in the page, for find-in-page to match', async () => {
    const user = userEvent.setup()
    refuseClipboard()
    const { container } = render(
      <>
        <Markdown text={'```json\n' + JSON.stringify(value) + '\n```'} />
        <JsonView label="Result" value={JSON.stringify(value)} />
      </>,
    )
    expect(container.querySelector('.sr-only')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Copy JSON' }))
    expect(await screen.findByText('Copied')).toBeInTheDocument()
    expect(container.querySelector('.sr-only')).toBeNull()
  })

  it("a message's JSON block copies the whole JSON through the fallback", async () => {
    const user = userEvent.setup()
    const copied = refuseClipboard()
    render(<Markdown text={'```json\n' + JSON.stringify(value) + '\n```'} />)
    await user.click(screen.getByRole('button', { name: 'Copy JSON' }))
    expect(await screen.findByText('Copied')).toBeInTheDocument()
    expect(copied()).toBe(prettyJson(value))
  })
})
