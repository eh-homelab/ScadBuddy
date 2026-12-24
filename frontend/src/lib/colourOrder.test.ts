import { describe, expect, it } from 'vitest'
import { colourFamily, colourPlace, hexText, sortByColour, type ColourLook } from './colourOrder'

const look = (rgba: string | null, extra?: string[]): ColourLook => ({ rgba, extra })
const order = (rows: ColourLook[], descending = false) => sortByColour(rows, (row) => row, descending).map((row) => [row.rgba, ...(row.extra ?? [])].join('+'))

describe('a colour family', () => {
  it.each([
    ['#C0392B', 'red'],
    ['#C12E1F', 'red'],
    ['#FF6A13', 'orange'],
    ['#FFFF00', 'yellow'],
    ['#F4EE2A', 'yellow'],
    ['#D4AF37', 'yellow'],
    ['#00AE42', 'green'],
    ['#3F8E43', 'green'],
    ['#0A2989', 'blue'],
    ['#00B1B7', 'blue'],
    ['#0086D6', 'blue'],
    ['#5E43B7', 'purple'],
    ['#F5547C', 'pink'],
    ['#F55A74', 'pink'],
    ['#D32941', 'red'],
    ['#9D432C', 'red'],
    ['#6F5034', 'brown'],
    ['#FFFFFF', 'white'],
    ['#F7E6DE', 'white'],
    ['#808080', 'grey'],
    ['#A6A9AA', 'grey'],
    ['#000000', 'black'],
    ['#1A1A1A', 'black'],
  ])('%s is %s', (hex, family) => {
    expect(colourFamily(look(hex))).toBe(family)
  })

  it('has a family of its own for several colours, a clear filament and no colour', () => {
    expect(colourFamily(look('#1B3A8CFF', ['#2E8B57FF']))).toBe('multi')
    expect(colourFamily(look('#FFFFFF10'))).toBe('clear')
    expect(colourFamily(look('#00000000'))).toBe('clear')
    expect(colourFamily(look(null))).toBe('none')
    expect(colourFamily(look('teal'))).toBe('none')
  })

  it('keeps a translucent colour in the family of its hex', () => {
    expect(colourFamily(look('#FF6A1380'))).toBe('orange')
  })

  it('counts an extra colour equal to its own as one colour', () => {
    expect(colourFamily(look('#1B3A8C', ['#1b3a8cff']))).toBe('blue')
  })
})

describe('sorting by colour', () => {
  it('goes by family, then light to dark', () => {
    expect(order([look('#000000'), look('#0A2989'), look('#FFFFFF'), look('#C0392B'), look('#A3D8E1'), look('#00AE42')])).toEqual(['#C0392B', '#00AE42', '#A3D8E1', '#0A2989', '#FFFFFF', '#000000'])
  })

  it('puts equal hexes together, in the order they came, whatever stands between them', () => {
    const rows = [
      { n: 1, rgba: '#0A2989FF' },
      { n: 2, rgba: '#0A2988FF' },
      { n: 3, rgba: '#0a2989' },
      { n: 4, rgba: '#C0392BFF' },
      { n: 5, rgba: '#0A2988FF' },
    ]
    const sorted = sortByColour(rows, (row) => row).map((row) => row.n)
    expect(sorted[0]).toBe(4)
    expect([sorted.slice(1, 3), sorted.slice(3)].sort()).toEqual([[1, 3], [2, 5]])
  })

  it('ends with several colours, clear and none, and keeps none last when reversed', () => {
    const rows = [look(null), look('#FFFFFF10'), look('#1B3A8C', ['#2E8B57']), look('#000000'), look('#C0392B')]
    expect(order(rows)).toEqual(['#C0392B', '#000000', '#1B3A8C+#2E8B57', '#FFFFFF10', ''])
    expect(order(rows, true)).toEqual(['#FFFFFF10', '#1B3A8C+#2E8B57', '#000000', '#C0392B', ''])
  })

  it('names a hex without the alpha of an opaque one', () => {
    expect(colourPlace(look('ff6a13')).colours.map(hexText)).toEqual(['#FF6A13'])
    expect(hexText('#FF6A1380')).toBe('#FF6A1380')
  })
})
