import { describe, expect, it } from 'vitest'
import type { TmuxCommand } from '../../api/fleetTmux'
import { commandText, SEND_TEXT_MAX, sendTextLength, sendTextProblem } from './TmuxControls'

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

// Every reason fleetd's runner reports (`tools/go/fleetd/internal/tmuxcmd`) reads as words.
describe('a failed command', () => {
  const failed = (reason: string): TmuxCommand => ({
    id: '00000000-0000-4000-8000-000000000001',
    machine_id: 'm',
    kind: 'send',
    session_id: null,
    dir: null,
    tmux_session: null,
    text_length: 3,
    requested_at: '2026-12-02T12:00:00Z',
    state: 'failed',
    claimed_at: null,
    done_at: null,
    reason,
  })

  it.each([
    ['no-text', 'the send reached fleetd with no text or no session'],
    ['no-dir', 'the session reached fleetd with no directory or no name'],
    ['unknown-kind', 'the service on this machine is too old for this. Try again once it has updated itself'],
  ])('says %s in words', (reason, words) => {
    expect(commandText(failed(reason)).text).toBe(`3 characters: not done, ${words}`)
  })

  it.each([
    ['not-ended', 'Not opened: it had not closed after 15 seconds. If it closes later, run on the machine: claude --resume 3c9bebac-e652-4625-a8da-5b721515d93c'],
    ['end-refused', 'Not opened: the machine did not let fleetd close it, so it was left as it is'],
  ])('says of an adopt that ended with %s what became of the session', (reason, text) => {
    const adopt = { ...failed(reason), kind: 'adopt', session_id: '3c9bebac-e652-4625-a8da-5b721515d93c', text_length: null } as const
    expect(commandText(adopt)).toEqual({ text, tone: 'warn' })
  })
})
