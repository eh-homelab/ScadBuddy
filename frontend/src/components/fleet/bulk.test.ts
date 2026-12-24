import { http, HttpResponse } from 'msw'
import { expect, it, onTestFinished, vi } from 'vitest'
import { FLEET_SESSIONS, LAPTOP } from '../../mocks/features/fleet'
import { server } from '../../mocks/server'
import { BULK_AT_ONCE, QUEUE_TRIES, QUEUE_WAIT_MS, planBulk, runBulk, runningRow, senderOf, type BulkTarget } from './bulk'

const target = (key: string): BulkTarget => ({ key, name: key, sessionId: key, machineId: LAPTOP.id })
const nothing = { onCommand: () => {}, onPush: () => {}, onMark: () => {} }

it('runs a few at once and goes on past a failure', async () => {
  let now = 0
  let most = 0
  const progress: number[] = []
  const failed = await runBulk(
    Array.from({ length: 10 }, (_, i) => target(String(i))),
    async ({ key }) => {
      most = Math.max(most, ++now)
      await new Promise((resolve) => setTimeout(resolve, 1))
      now--
      if (key === '3') throw new Error('no')
    },
    (done) => progress.push(done),
  )
  expect(most).toBe(BULK_AT_ONCE)
  expect(progress).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(failed).toEqual([{ key: '3', name: '3', why: 'no' }])
})

it('types into a session only where it has a pane on a machine the person may command', () => {
  const session = FLEET_SESSIONS[1]!
  const [laptop, builder] = session.hosts.map((host) => host.machine.id)
  const panes = [laptop!, builder!].map((machine_id) => ({ machine_id, session_id: session.session_id, pane: '%1' }))
  const tmux = { spawn: true, send: true, terminal: true, commandable: [laptop!], machines: [], panes, commands: [], remote_control: [] }
  const rows = [runningRow(session)]
  expect(planBulk('type', rows, tmux).targets.map((each) => each.machineId)).toEqual([laptop])
  expect(planBulk('type', rows, { ...tmux, commandable: [laptop!, builder!] }).targets.map((each) => each.name)).toEqual(['c8b24e1d on newoldboy', 'c8b24e1d on builder-01'])
  expect(planBulk('type', rows, { ...tmux, commandable: [] }).skipped).toEqual([{ key: session.session_id, name: 'c8b24e1d', why: 'Not your machine' }])
  expect(planBulk('type', rows, { ...tmux, send: false })).toMatchObject({ sessions: 0, skipped: [{ why: 'Typing is off in Settings' }] })
  expect(planBulk('type', rows, undefined).skipped[0]!.why).toBe('Terminals not read yet')
})

it('gives up on a machine whose queue stays full, and then does not wait for its other texts', async () => {
  let tries = 0
  server.use(
    http.post('/api/v1/fleet/sessions/:sessionId/tmux-send', () => {
      tries++
      return HttpResponse.json({ status: 409, detail: 'full', reason: 'too-many-commands' }, { status: 409, headers: { 'Content-Type': 'application/problem+json' } })
    }),
  )
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => void vi.useRealTimers())
  const send = senderOf('type', 'hi', nothing)
  const first = expect(send(target('a'))).rejects.toThrow('full')
  for (let i = 1; i <= QUEUE_TRIES; i++) {
    await vi.waitFor(() => expect(tries).toBe(i))
    await vi.advanceTimersByTimeAsync(QUEUE_WAIT_MS)
  }
  await first
  expect(tries).toBe(QUEUE_TRIES)
  await expect(send(target('b'))).rejects.toThrow('full')
  expect(tries).toBe(QUEUE_TRIES + 1)
})
