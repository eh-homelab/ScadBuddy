import { describe, expect, it } from 'vitest'
import { SEND_TEXT_MAX, sendTextLength, sendTextProblem } from './TmuxControls'

// Core counts a send's limit in runes (`tools/go/core/internal/crud` `lengthIssue`), so the page
// counts code points: an emoji is two UTF-16 units but one character.
describe('the send text limit', () => {
  it.each([
    ['emoji', '😀'],
    ['CJK', '漢'],
    ['ASCII', 'x'],
  ])('takes exactly the limit in %s and refuses one more', (_name, char) => {
    const atLimit = char.repeat(SEND_TEXT_MAX)
    expect(sendTextLength(atLimit)).toBe(SEND_TEXT_MAX)
    expect(sendTextProblem(atLimit)).toBeUndefined()
    expect(sendTextProblem(atLimit + char)).toBe(`The text is longer than ${SEND_TEXT_MAX} characters.`)
  })

  it('counts an emoji as one character', () => {
    expect('😀'.length).toBe(2)
    expect(sendTextLength('a😀漢')).toBe(3)
  })
})
