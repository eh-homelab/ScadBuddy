import { describe, expect, it } from 'vitest'
import { channelSegment, type FleetMessage } from '../../api/fleet'
import { channelUrl, mergeMessages, startsRun, textParts } from './chatText'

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

// tools/go/fleetchat/testdata/channel-vectors.json `segments`, and plain names.
it('writes a channel segment as fleetchat does', () => {
  expect(channelSegment('agent-fleet')).toBe('agent-fleet')
  expect(channelSegment('fleet.ops')).toBe('fleet.ops')
  expect(channelSegment('eh-homelab/clusters#1234')).toBe('~ZWgtaG9tZWxhYi9jbHVzdGVycyMxMjM0')
  expect(channelSegment('eh-homelab/scadbuddy#1')).toBe('~ZWgtaG9tZWxhYi9zY2FkYnVkZHkjMQ')
  expect(channelSegment('a/b#1')).toBe('~YS9iIzE')
})

const message = (seq: number, from: string, minute: number, text = `m${seq}`): FleetMessage => ({ seq, from, text, sent_at: new Date(Date.UTC(2026, 11, 1, 12, minute)).toISOString() })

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
})
