import { describe, expect, it } from 'vitest'
import type { ChatMessage, ChatSender } from '../../../api/fleetChat'
import { channelLabel, channelUrl, dayLabel, mergeMessages, senderName, senderPage, senderPlace, startsRun, textParts } from './chatText'

describe('textParts', () => {
  it('links each owner/repo#n reference and keeps the rest as text', () => {
    expect(textParts('See eh-homelab/ScadBuddy#12, then a/b#3.')).toEqual([
      { text: 'See ' },
      { text: 'eh-homelab/ScadBuddy#12', href: 'https://github.com/eh-homelab/ScadBuddy/issues/12' },
      { text: ', then ' },
      { text: 'a/b#3', href: 'https://github.com/a/b/issues/3' },
      { text: '.' },
    ])
  })

  it('links nothing inside a path, a URL or a longer word', () => {
    for (const text of ['/x/a/b#3', 'https://github.com/a/b#3', 'a/b#3x', 'a/b#0', '#12', '<a href="x">a/b</a>']) {
      expect(textParts(text).some((part) => part.href)).toBe(false)
    }
  })
})

it('links a reference channel to its issue or run, and a plain name to nothing', () => {
  expect(channelUrl('eh-homelab/clusters#1234')).toBe('https://github.com/eh-homelab/clusters/issues/1234')
  expect(channelUrl('eh-homelab/scadbuddy/runs/77')).toBe('https://github.com/eh-homelab/scadbuddy/actions/runs/77')
  expect(channelUrl('agent-fleet')).toBeNull()
})

it('names a channel by its repository and number, and a plain one by its name', () => {
  expect(channelLabel('eh-homelab/scadbuddy#9465')).toBe('scadbuddy #9465')
  expect(channelLabel('eh-homelab/scadbuddy/runs/77')).toBe('scadbuddy run 77')
  expect(channelLabel('agent-fleet')).toBe('agent-fleet')
})

const sender = (handle: string, over: Partial<ChatSender> = {}): ChatSender => ({ handle, session_id: `${handle}-0000-4000-8000-000000000000`, name: null, git_remote: null, cwd: null, ...over })

it('names a sender by its session, and links only one that a machine reported', () => {
  const known = sender('c8b24e1d', { name: 'label-print', git_remote: 'https://github.com/eh-homelab/ScadBuddy' })
  expect([senderName(known), senderPlace(known), senderPage(known)]).toEqual(['label-print', 'ScadBuddy', `/fleet/sessions/${known.session_id}`])
  expect([senderName(sender('f00dcafe')), senderPage(sender('f00dcafe'))]).toEqual(['f00dcafe', null])
  expect(senderPage(sender('github', { session_id: null }))).toBeNull()
  expect(senderPage(sender('c8b24e1d', { cwd: '/srv/x' }))).not.toBeNull()
})

it('marks a day as today, yesterday or its date', () => {
  const now = new Date(2026, 11, 24, 9)
  const at = (...day: [number, number, number, number]) => dayLabel(new Date(...day).toISOString(), now)
  expect(at(2026, 11, 24, 0)).toBe('Today')
  expect(at(2026, 11, 23, 23)).toBe('Yesterday')
  expect(at(2026, 11, 20, 12)).toMatch(/20/)
  expect(at(2025, 11, 20, 12)).toMatch(/2025/)
})

const message = (seq: number, from: string, minute: number, text = `m${seq}`): ChatMessage => ({ seq, from: sender(from), channel: 'ops', to: null, text, sent_at: new Date(Date.UTC(2026, 11, 1, 12, minute)).toISOString() })

it('merges pages by seq, oldest first, the newer copy winning', () => {
  expect(mergeMessages([message(3, 'a', 0), message(1, 'a', 0)], [message(3, 'a', 0, 'new'), message(2, 'b', 0)]).map((m) => [m.seq, m.text])).toEqual([
    [1, 'm1'],
    [2, 'm2'],
    [3, 'new'],
  ])
})

it('starts a run on another sender or after a gap', () => {
  expect(startsRun(undefined, message(1, 'a', 0))).toBe(true)
  expect(startsRun(message(1, 'a', 0), message(2, 'a', 4))).toBe(false)
  expect(startsRun(message(1, 'a', 0), message(2, 'a', 6))).toBe(true)
  expect(startsRun(message(1, 'a', 0), message(2, 'b', 0))).toBe(true)
  expect(startsRun(message(1, 'a', 0), { ...message(2, 'a', 1), channel: 'other' })).toBe(true)
  expect(startsRun(message(1, 'a', 0), { ...message(2, 'a', 1), channel: null, to: sender('b') })).toBe(true)
})
