import { act, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { recheckAiAvailability } from '../../agent/chat/availability'
import { credentialEntry, setCredentials } from '../../mocks/features/aiCredential'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { AiCredentialSection } from './AiCredentialSection'

const base = '/api/v1/ai/credentials'
const entries = `${base}/entries`
const KEY = 'credential 1 (Anthropic API key ••••Q7xA)'
const GATEWAY = 'credential 2 (Gateway ••••GW99)'

/** Resolves once msw has answered the credential list read. */
function listRead(): Promise<void> {
  return new Promise((resolve) => {
    server.events.on('response:mocked', ({ request }) => {
      if (request.method === 'GET' && new URL(request.url).pathname === entries) resolve()
    })
  })
}

/** The JSON bodies of the requests matching method and path, as they are sent. */
function bodiesOf(method: string, path: string): unknown[] {
  const bodies: unknown[] = []
  server.events.on('request:start', ({ request }) => {
    if (request.method === method && new URL(request.url).pathname === path) {
      void request.clone().json().then((body) => bodies.push(body))
    }
  })
  return bodies
}

const rows = () => screen.getAllByTestId('ai-credential')

/**
 * A clock the cooldown tests move by hand: timers and `Date` are fake, so the component's
 * timer and the mock's read-time expiry see the same time. It still runs on with real time,
 * so Testing Library's waits and msw keep working.
 */
function fakeClock() {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  return { userEventOptions: { advanceTimers: vi.advanceTimersByTime } }
}

/** Moves the fake clock on, running the timers that fall due and what they start. */
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

afterEach(() => {
  server.events.removeAllListeners()
  vi.useRealTimers()
})

describe('AiCredentialSection (#1000, #1093)', () => {
  it('lists the credentials in the order they are tried, with their status, never a secret', async () => {
    renderPage(<AiCredentialSection />)
    await screen.findAllByTestId('ai-credential')
    const [first, second] = rows()
    expect(first).toHaveTextContent('1.Anthropic API key')
    expect(within(first!).getByTestId('ai-credential-last4')).toHaveTextContent('ending in Q7xA')
    expect(first).toHaveTextContent('Active')
    expect(second).toHaveTextContent('2.Gateway')
    expect(second).toHaveTextContent('at https://gateway.example/anthropic')
    expect(second).toHaveTextContent(/Rate limited until/)
    expect(second).toHaveTextContent('rate_limit_error: 429')
    expect(screen.getByLabelText('Anthropic API key')).toHaveValue('')
    expect(screen.getByLabelText('Anthropic API key')).toHaveAttribute('type', 'password')
  })

  it('moves a credential up, sending the whole order', async () => {
    const orders = bodiesOf('PUT', `${base}/order`)
    const { user } = renderPage(<AiCredentialSection />)
    expect(await screen.findByRole('button', { name: `Move ${KEY} up` })).toBeDisabled()
    expect(screen.getByRole('button', { name: `Move ${GATEWAY} down` })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: `Move ${GATEWAY} up` }))
    await waitFor(() => expect(rows()[0]).toHaveTextContent('1.Gateway'))
    expect(orders).toEqual([{ ids: ['c2', 'default'] }])
  })

  it('shows a stale order refused and reads the list again', async () => {
    server.use(
      http.put(`${base}/order`, () => HttpResponse.json({ detail: 'the list changed, read it again' }, { status: 409 }), {
        once: true,
      }),
    )
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Move ${GATEWAY} up` }))
    expect(await screen.findByRole('alert')).toHaveTextContent('the list changed, read it again')
    expect(rows()[0]).toHaveTextContent('1.Anthropic API key')
  })

  it('resets a rate-limited or disabled credential, and only those', async () => {
    const { user } = renderPage(<AiCredentialSection />)
    await screen.findAllByTestId('ai-credential')
    expect(screen.queryByRole('button', { name: `Reset ${KEY}` })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: `Reset ${GATEWAY}` }))
    expect(await screen.findByRole('status')).toHaveTextContent(`${GATEWAY} is active again.`)
    await waitFor(() => expect(rows()[1]).toHaveTextContent('Active'))
    expect(rows()[1]).not.toHaveTextContent('rate_limit_error')
  })

  it('shows a disabled credential with why, and says when none is usable', async () => {
    setCredentials([
      credentialEntry({
        id: 'default',
        last4: 'Q7xA',
        status: 'disabled',
        last_error: 'authentication_error: invalid x-api-key',
      }),
    ])
    renderPage(<AiCredentialSection />)
    const row = (await screen.findAllByTestId('ai-credential'))[0]!
    expect(row).toHaveTextContent('Disabled')
    expect(row).toHaveTextContent('authentication_error: invalid x-api-key')
    expect(screen.getByTestId('ai-credentials-none-usable')).toHaveTextContent('each one needs a reset or a new key')
  })

  it('lists the fleet’s credentials read-only, with their scope and account (#7983)', async () => {
    setCredentials([
      credentialEntry({
        id: 'l1',
        kind: 'claude_login',
        scope: 'fleet',
        agent_uses: false,
        last4: 'AAAA',
        email: 'ops@example.com',
        subscription_type: 'max',
        usable: false,
      }),
      credentialEntry({ id: 'f1', last4: 'FFFF', scope: 'fleet', agent_uses: false }),
      credentialEntry({ id: 'b1', last4: 'BBBB', scope: 'both', status: 'disabled', last_error: 'refused' }),
    ])
    renderPage(<AiCredentialSection />)
    const [login, fleet, both] = await screen.findAllByTestId('ai-credential')
    expect(login).toHaveTextContent('1.Claude login')
    expect(login).toHaveTextContent('ops@example.com')
    expect(login).toHaveTextContent('max plan')
    expect(login).not.toHaveTextContent('cannot decrypt')
    for (const row of [login!, fleet!]) {
      expect(within(row).getByTestId('ai-credential-scope')).toHaveTextContent('Fleet only')
      expect(within(row).queryByRole('button', { name: /^Test / })).toBeNull()
      expect(within(row).queryByRole('button', { name: /^Replace the key/ })).toBeNull()
      // The API refuses Settings every change to a fleet row: it is the fleet's to manage.
      for (const name of [/^Delete /, /^Rename /, /^Reset /, /^Move /]) {
        expect(within(row).queryByRole('button', { name })).toBeNull()
      }
      expect(within(row).getByTestId('ai-credential-fleet-note')).toHaveTextContent('Managed by the fleet')
    }
    expect(within(both!).getByTestId('ai-credential-scope')).toHaveTextContent('Shared with the fleet')
    expect(within(both!).getByRole('button', { name: /^Test / })).toBeInTheDocument()
    // #8610: the API refuses a new key and a delete on a shared row. The other controls stay on.
    expect(within(both!).getByRole('button', { name: /^Replace the key/ })).toBeDisabled()
    expect(within(both!).getByRole('button', { name: /^Delete / })).toBeDisabled()
    expect(within(both!).getByRole('button', { name: /^Reset / })).toBeEnabled()
    expect(within(both!).queryByTestId('ai-credential-fleet-note')).toBeNull()
    // The fleet's rows do not count: the assistant's only one is refused.
    expect(screen.getByTestId('ai-credentials-none-usable')).toHaveTextContent('each one needs a reset or a new key')
  })

  it('keeps Replace key and Delete off on a row shared with the fleet, and says why (#8610)', async () => {
    const renames = bodiesOf('PUT', `${entries}/b1/name`)
    setCredentials([
      credentialEntry({ id: 'a1', last4: 'AAAA' }),
      credentialEntry({ id: 'b1', last4: 'BBBB', scope: 'both' }),
    ])
    const { user } = renderPage(<AiCredentialSection />)
    const [own, both] = await screen.findAllByTestId('ai-credential')
    const note = within(both!).getByTestId('ai-credential-shared-note')
    expect(note).toHaveTextContent("Shared with the fleet. Replace its key or delete it where the fleet's credentials are managed.")
    for (const name of [/^Replace the key/, /^Delete /]) {
      const button = within(both!).getByRole('button', { name })
      expect(button).toBeDisabled()
      expect(button).toHaveAccessibleDescription(note.textContent!)
    }
    for (const name of [/^Test /, /^Rename /, /^Move .* up$/]) {
      expect(within(both!).getByRole('button', { name })).toBeEnabled()
    }
    // The assistant's own row keeps every control and shows no note.
    expect(within(own!).queryByTestId('ai-credential-shared-note')).toBeNull()
    expect(within(own!).getByRole('button', { name: /^Replace the key/ })).toBeEnabled()
    expect(within(own!).getByRole('button', { name: /^Delete / })).toBeEnabled()

    // A rename of the shared row goes through: the API allows it.
    await user.click(within(both!).getByRole('button', { name: /^Rename / }))
    await user.type(screen.getByLabelText('Name'), 'Team')
    await user.click(screen.getByRole('button', { name: 'Save name' }))
    await waitFor(() => expect(within(rows()[1]!).getByTestId('ai-credential-name')).toHaveTextContent('Team'))
    expect(renames).toEqual([{ name: 'Team' }])
  })

  it('keeps Reset on a shared row that is not active, and points a shared key it cannot decrypt at the fleet (#8680)', async () => {
    setCredentials([
      credentialEntry({ id: 'b1', last4: 'BBBB', scope: 'both', status: 'disabled', last_error: 'refused' }),
      credentialEntry({ id: 'b2', last4: 'CCCC', scope: 'both', usable: false }),
      credentialEntry({ id: 'a1', last4: 'AAAA', usable: false }),
    ])
    renderPage(<AiCredentialSection />)
    const [refused, undecryptable, own] = await screen.findAllByTestId('ai-credential')
    expect(within(refused!).getByRole('button', { name: /^Reset / })).toBeEnabled()
    expect(within(refused!).getByRole('button', { name: /^Replace the key/ })).toBeDisabled()
    expect(within(refused!).getByRole('button', { name: /^Delete / })).toBeDisabled()
    // Replace key is off on a shared row, so its warning sends the user to the fleet's side.
    expect(undecryptable).toHaveTextContent("cannot decrypt this key (it was saved under another encryption key, or in an old format). Replace it where the fleet's credentials are managed.")
    expect(own).toHaveTextContent('in an old format). Replace it.')
    expect(own).not.toHaveTextContent("where the fleet's credentials are managed")
  })

  it('names the fleet in the no-key-encryption-key warning of a shared row (#8680)', async () => {
    setCredentials([credentialEntry({ id: 'b2', last4: 'CCCC', scope: 'both', usable: false })], false)
    renderPage(<AiCredentialSection />)
    const [row] = await screen.findAllByTestId('ai-credential')
    expect(row).toHaveTextContent(
      "Mount it, then replace the key where the fleet's credentials are managed if it still cannot be decrypted.",
    )
  })

  it('moves the assistant’s credentials past the fleet’s, which keep their places (#7983)', async () => {
    const orders = bodiesOf('PUT', `${base}/order`)
    setCredentials([
      credentialEntry({ id: 'a1', last4: 'AAAA' }),
      credentialEntry({ id: 'f1', last4: 'FFFF', scope: 'fleet', agent_uses: false }),
      credentialEntry({ id: 'b1', last4: 'BBBB', scope: 'both' }),
    ])
    const { user } = renderPage(<AiCredentialSection />)
    const down = await screen.findByRole('button', { name: /^Move credential 1 .*AAAA\) down$/ })
    expect(screen.getByRole('button', { name: /^Move credential 3 .*BBBB\) down$/ })).toBeDisabled()
    await user.click(down)
    await waitFor(() => expect(rows()[0]).toHaveTextContent('BBBB'))
    expect(orders).toEqual([{ ids: ['b1', 'a1'] }])
    expect(rows().map((r) => r.textContent?.match(/([A-Z])\1{3}/)?.[0])).toEqual(['BBBB', 'FFFF', 'AAAA'])
  })

  it('names the first rate-limited one by its name when it has one (#3710)', async () => {
    setCredentials([
      credentialEntry({ id: 'n1', name: 'Work', last4: 'Q7xA', status: 'cooling_down', cooldown_until: '2099-01-01T12:30:00Z' }),
    ])
    renderPage(<AiCredentialSection />)
    expect(await screen.findByTestId('ai-credentials-none-usable')).toHaveTextContent(
      /The first rate-limited one, “Work”, is usable again at/,
    )
  })

  it('names the first rate-limited one when its time and the list’s are one instant in two formats (#5779)', async () => {
    server.use(
      http.get(entries, () =>
        HttpResponse.json({
          credentials: [
            credentialEntry({ id: 'n1', name: 'Work', last4: 'Q7xA', status: 'cooling_down', cooldown_until: '2099-01-01T12:30:00Z' }),
          ],
          usable_now: false,
          recovers_at: '2099-01-01T13:30:00.000+01:00',
          can_save: true,
          cannot_save_reason: null,
        }),
      ),
    )
    renderPage(<AiCredentialSection />)
    expect(await screen.findByTestId('ai-credentials-none-usable')).toHaveTextContent(
      /The first rate-limited one, “Work”, is usable again at/,
    )
  })

  it('leaves the name out when the list’s time is another instant in an offset form (#5781)', async () => {
    server.use(
      http.get(entries, () =>
        HttpResponse.json({
          credentials: [
            credentialEntry({ id: 'n1', name: 'Work', last4: 'Q7xA', status: 'cooling_down', cooldown_until: '2099-01-01T12:30:00Z' }),
          ],
          usable_now: false,
          recovers_at: '2099-01-01T12:30:00.000+01:00',
          can_save: true,
          cannot_save_reason: null,
        }),
      ),
    )
    renderPage(<AiCredentialSection />)
    const notice = await screen.findByTestId('ai-credentials-none-usable')
    expect(notice).toHaveTextContent(/The first rate-limited one is usable again at/)
    expect(notice).not.toHaveTextContent('Work')
  })

  it('names a credential in its test result by its name (#3710)', async () => {
    setCredentials([credentialEntry({ id: 'n1', name: 'Personal Max', last4: 'Q7xA' })])
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: 'Test credential 1 “Personal Max” (Anthropic API key ••••Q7xA)' }))
    expect(await screen.findByTestId('ai-credential-test')).toHaveTextContent(/^Personal Max: Works/)
  })

  it('says when the first rate-limited one is usable again', async () => {
    setCredentials([
      credentialEntry({ id: 'default', last4: 'Q7xA', status: 'cooling_down', cooldown_until: '2099-01-01T12:30:00Z' }),
    ])
    renderPage(<AiCredentialSection />)
    expect(await screen.findByTestId('ai-credentials-none-usable')).toHaveTextContent(
      /The first rate-limited one is usable again at/,
    )
  })

  it('replaces one credential’s key, keeping its kind and base URL', async () => {
    const saves = bodiesOf('PUT', `${entries}/c2`)
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Replace the key of ${GATEWAY}` }))
    const field = screen.getByLabelText('New gateway token')
    expect(field).toHaveAttribute('type', 'password')
    await user.type(field, 'gw-token-new-NEW1')
    await user.click(screen.getByRole('button', { name: 'Save key' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved a new key for credential 2 (Gateway ••••NEW1).')
    await waitFor(() => expect(within(rows()[1]!).getByTestId('ai-credential-last4')).toHaveTextContent('ending in NEW1'))
    expect(rows()[1]).toHaveTextContent('Active')
    expect(screen.queryByLabelText('New gateway token')).not.toBeInTheDocument()
    expect(saves).toEqual([{ kind: 'gateway', base_url: 'https://gateway.example/anthropic', secret: 'gw-token-new-NEW1' }])
  })

  it('keeps the replace form open when the agent refuses the key', async () => {
    server.use(
      http.put(`${entries}/default`, () =>
        HttpResponse.json({ detail: 'secret must not contain whitespace' }, { status: 400 }),
      ),
    )
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Replace the key of ${KEY}` }))
    await user.type(screen.getByLabelText('New API key'), 'sk-ant-new')
    await user.click(screen.getByRole('button', { name: 'Save key' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('secret must not contain whitespace')
    expect(screen.getByLabelText('New API key')).toBeInTheDocument()
  })

  it('adds a gateway last, sending base URL and token once', async () => {
    const creates = bodiesOf('POST', entries)
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('radio', { name: 'Gateway (base URL and token)' }))
    const add = screen.getByRole('button', { name: 'Add' })
    await user.type(screen.getByLabelText('Gateway token'), 'gw-token-ZZ12')
    expect(add).toBeDisabled()
    await user.type(screen.getByLabelText('Base URL'), 'https://other.example/anthropic/')
    await user.click(add)

    expect(await screen.findByRole('status')).toHaveTextContent('Added last')
    await waitFor(() => expect(rows()).toHaveLength(3))
    expect(rows()[2]).toHaveTextContent('3.Gateway')
    expect(rows()[2]).toHaveTextContent('at https://other.example/anthropic')
    expect(screen.getByLabelText('Gateway token')).toHaveValue('')
    expect(creates).toEqual([{ kind: 'gateway', base_url: 'https://other.example/anthropic/', secret: 'gw-token-ZZ12' }])
  })

  it('adds a Claude Code OAuth token with no base URL', async () => {
    const creates = bodiesOf('POST', entries)
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('radio', { name: 'Claude Code OAuth token' }))
    expect(screen.queryByLabelText('Base URL')).not.toBeInTheDocument()
    expect(screen.getByText(/claude setup-token/)).toBeInTheDocument()
    await user.type(screen.getByLabelText('OAuth token'), 'sk-ant-oat01-ZZ34abcd')
    await user.click(screen.getByRole('button', { name: 'Add' }))

    expect(await screen.findByRole('status')).toHaveTextContent('Added last')
    await waitFor(() => expect(rows()).toHaveLength(3))
    expect(rows()[2]).toHaveTextContent('3.Claude Code OAuth token')
    expect(within(rows()[2]!).getByTestId('ai-credential-last4')).toHaveTextContent('ending in abcd')
    expect(creates).toEqual([{ kind: 'claude_oauth_token', secret: 'sk-ant-oat01-ZZ34abcd' }])
  })

  it('adds a credential with a name, shown as its title with the kind beside it (#3710)', async () => {
    const creates = bodiesOf('POST', entries)
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('radio', { name: 'Claude Code OAuth token' }))
    const name = screen.getByLabelText('Name (optional)')
    expect(name).toHaveAttribute('maxLength', '60')
    await user.type(name, '  Personal Max ')
    await user.type(screen.getByLabelText('OAuth token'), 'sk-ant-oat01-ZZ34GwAA')
    await user.click(screen.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(rows()).toHaveLength(3))
    expect(within(rows()[2]!).getByTestId('ai-credential-name')).toHaveTextContent('Personal Max')
    expect(rows()[2]).toHaveTextContent('3.Personal MaxClaude Code OAuth token')
    expect(
      screen.getByRole('button', { name: 'Test credential 3 “Personal Max” (Claude Code OAuth token ••••GwAA)' }),
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Name (optional)')).toHaveValue('')
    expect(creates).toEqual([{ kind: 'claude_oauth_token', name: 'Personal Max', secret: 'sk-ant-oat01-ZZ34GwAA' }])
  })

  it('keeps the name typed when the kind changes, as it is not secret (#3710)', async () => {
    const { user } = renderPage(<AiCredentialSection />)
    await user.type(await screen.findByLabelText('Name (optional)'), 'Work')
    await user.click(screen.getByRole('radio', { name: 'Gateway (base URL and token)' }))
    expect(screen.getByLabelText('Name (optional)')).toHaveValue('Work')
  })

  it('renames a credential without its key, and clears the name (#3710)', async () => {
    const renames = bodiesOf('PUT', `${entries}/default/name`)
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Rename ${KEY}` }))
    const field = screen.getByLabelText('Name')
    expect(field).toHaveValue('')
    expect(field).toHaveAttribute('maxLength', '60')
    await user.type(field, 'Work API')
    await user.click(screen.getByRole('button', { name: 'Save name' }))
    await waitFor(() => expect(within(rows()[0]!).getByTestId('ai-credential-name')).toHaveTextContent('Work API'))
    expect(rows()[0]).toHaveTextContent('1.Work APIAnthropic API key')
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
    const named = 'credential 1 “Work API” (Anthropic API key ••••Q7xA)'
    expect(await screen.findByRole('status')).toHaveTextContent(`Renamed ${named}.`)

    await user.click(screen.getByRole('button', { name: `Rename ${named}` }))
    expect(screen.getByLabelText('Name')).toHaveValue('Work API')
    await user.clear(screen.getByLabelText('Name'))
    await user.click(screen.getByRole('button', { name: 'Save name' }))
    await waitFor(() => expect(within(rows()[0]!).queryByTestId('ai-credential-name')).not.toBeInTheDocument())
    expect(rows()[0]).toHaveTextContent('1.Anthropic API key')
    expect(renames).toEqual([{ name: 'Work API' }, { name: null }])
  })

  it('keeps the rename form open when the agent refuses the name (#3710)', async () => {
    server.use(
      http.put(`${entries}/default/name`, () =>
        HttpResponse.json({ detail: 'name must be one line of plain text' }, { status: 400 }),
      ),
    )
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Rename ${KEY}` }))
    await user.type(screen.getByLabelText('Name'), 'x')
    await user.click(screen.getByRole('button', { name: 'Save name' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('name must be one line of plain text')
    expect(screen.getByLabelText('Name')).toHaveValue('x')
  })

  it('shows a stored name as text, never as markup (#3710)', async () => {
    setCredentials([credentialEntry({ id: 'n1', name: '<b>Team</b>', last4: 'AB12' })])
    renderPage(<AiCredentialSection />)
    expect(await screen.findByTestId('ai-credential-name')).toHaveTextContent('<b>Team</b>')
    expect(rows()[0]!.querySelector('b')).toBeNull()
  })

  it('warns, without blocking, when a secret looks like the other Anthropic kind', async () => {
    const { user } = renderPage(<AiCredentialSection />)
    await user.type(await screen.findByLabelText('Anthropic API key'), 'sk-ant-oat01-ZZ34')
    expect(screen.getByTestId('ai-credential-kind-warning')).toHaveTextContent('looks like a Claude Code OAuth token')
    expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled()

    await user.click(screen.getByRole('radio', { name: 'Claude Code OAuth token' }))
    expect(screen.queryByTestId('ai-credential-kind-warning')).not.toBeInTheDocument()
    await user.type(screen.getByLabelText('OAuth token'), 'sk-ant-api03-ZZ34')
    expect(screen.getByTestId('ai-credential-kind-warning')).toHaveTextContent('looks like an Anthropic API key')
  })

  it('warns when a replacement looks like the other Anthropic kind', async () => {
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Replace the key of ${KEY}` }))
    await user.type(screen.getByLabelText('New API key'), 'sk-ant-oat01-ZZ34abcd')
    expect(screen.getByTestId('ai-credential-replace-kind-warning')).toHaveTextContent(
      'looks like a Claude Code OAuth token',
    )
    await user.clear(screen.getByLabelText('New API key'))
    await user.type(screen.getByLabelText('New API key'), 'sk-ant-api03-ZZ34abcd')
    expect(screen.queryByTestId('ai-credential-replace-kind-warning')).not.toBeInTheDocument()
  })

  it('opens the delete dialog without an earlier action\'s error, and shows a failed delete once', async () => {
    server.use(
      http.post(`${entries}/default/test`, () =>
        HttpResponse.json({ detail: 'a connection test ran moments ago' }, { status: 429, headers: { 'Retry-After': '7' } }),
      ),
      http.delete(`${entries}/default`, () =>
        HttpResponse.json({ detail: 'the AI database is unreachable' }, { status: 503 }),
      ),
    )
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Test ${KEY}` }))
    expect(await screen.findByRole('alert')).toHaveTextContent('moments ago')
    await user.click(screen.getByRole('button', { name: `Delete ${KEY}` }))
    const dialog = await screen.findByRole('alertdialog')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Delete credential' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('the AI database is unreachable')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
  })

  it('replaces an OAuth token as an OAuth token', async () => {
    setCredentials([credentialEntry({ id: 'default', kind: 'claude_oauth_token', last4: 'ZZ34' })])
    const saves = bodiesOf('PUT', `${entries}/default`)
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: 'Replace the key of credential 1 (Claude Code OAuth token ••••ZZ34)' }))
    await user.type(screen.getByLabelText('New OAuth token'), 'sk-ant-oat01-NEW0wxyz')
    await user.click(screen.getByRole('button', { name: 'Save key' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved a new key for credential 1')
    expect(saves).toEqual([{ kind: 'claude_oauth_token', base_url: null, secret: 'sk-ant-oat01-NEW0wxyz' }])
  })

  it('saves the first credential when there is none, and shows a short key without a last four', async () => {
    setCredentials([])
    const { user } = renderPage(<AiCredentialSection />)
    expect(await screen.findByText(/No credential saved/)).toBeInTheDocument()
    await user.type(screen.getByLabelText('Anthropic API key'), 'sk-short')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved. Use Test to check it works.')
    const row = (await screen.findAllByTestId('ai-credential'))[0]!
    expect(row).toHaveTextContent('Anthropic API key')
    expect(within(row).queryByText(/••••/)).not.toBeInTheDocument()
  })

  it('tests one credential, and shows the wait when rate-limited', async () => {
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Test ${KEY}` }))
    expect(await within(rows()[0]!).findByTestId('ai-credential-test')).toHaveTextContent('Works (claude-sonnet-5-5)')

    await user.click(screen.getByRole('button', { name: `Test ${GATEWAY}` }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/try again shortly \(wait \d+ s\)\./)
  })

  it('shows a failed test with its reason, on that credential', async () => {
    server.use(
      http.post(`${entries}/c2/test`, () =>
        HttpResponse.json({ ok: false, detail: 'authentication_error', duration_ms: 500, model: null }),
      ),
    )
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Test ${GATEWAY}` }))
    expect(await within(rows()[1]!).findByTestId('ai-credential-test')).toHaveTextContent('Failed: authentication_error')
  })

  it('says a test is already running', async () => {
    // The first test stays in flight until the assertion is done, whatever the load.
    let finish: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      finish = resolve
    })
    let running = false
    server.use(
      http.post(`${entries}/:id/test`, async () => {
        if (running) {
          return HttpResponse.json(
            { detail: 'a connection test is already running' },
            { status: 429, headers: { 'Retry-After': '10' } },
          )
        }
        running = true
        await held
        return HttpResponse.json({ ok: true, detail: 'ok', duration_ms: 1, model: null })
      }),
    )
    const { user } = renderPage(<AiCredentialSection />)
    const test = await screen.findByRole('button', { name: `Test ${KEY}` })
    const first = fetch(`${entries}/c2/test`, { method: 'POST' })
    await waitFor(() => expect(running).toBe(true))
    await user.click(test)
    expect(await screen.findByRole('alert')).toHaveTextContent('a connection test is already running (wait 10 s).')
    finish()
    await first
  })

  it('deletes one credential only after a confirmation, and the next moves up', async () => {
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Delete ${KEY}` }))
    const dialog = await screen.findByRole('alertdialog', { name: `Delete ${KEY}?` })
    // The gateway behind it is rate limited, so nothing else is usable now.
    expect(dialog).toHaveTextContent('No other credential is usable now, so the assistant stops working')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(rows()).toHaveLength(2)

    await user.click(screen.getByRole('button', { name: `Delete ${KEY}` }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete credential' }))
    expect(await screen.findByText(`Deleted ${KEY}.`)).toBeInTheDocument()
    expect(screen.getByTestId('ai-credentials-none-usable')).toBeInTheDocument()
    await waitFor(() => expect(rows()).toHaveLength(1))
    expect(rows()[0]).toHaveTextContent('1.Gateway')
  })

  it('names two credentials of one kind with no last four apart (#1162)', async () => {
    setCredentials([
      credentialEntry({ id: 'g1', kind: 'gateway', base_url: 'https://one.example', last4: '' }),
      credentialEntry({ id: 'g2', kind: 'gateway', base_url: 'https://two.example', last4: '' }),
    ])
    const { user } = renderPage(<AiCredentialSection />)
    await screen.findAllByTestId('ai-credential')
    const deletes = screen.getAllByRole('button', { name: /^Delete / })
    expect(deletes.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Delete credential 1 (Gateway)',
      'Delete credential 2 (Gateway)',
    ])
    await user.click(deletes[1]!)
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent('Delete credential 2 (Gateway)?')
    expect(dialog).toHaveTextContent('The assistant keeps using credential 1 (Gateway).')
  })

  it.each([
    ['one behind the one in use', 'c3', `The assistant keeps using ${KEY}.`],
    ['the one in use, with a usable one behind it', 'default', 'The assistant falls back to credential 1 (Anthropic API key ••••BBBB).'],
  ])('says what deleting %s does', async (_, id, message) => {
    setCredentials([
      credentialEntry({ id: 'default', last4: 'Q7xA' }),
      credentialEntry({ id: 'c3', last4: 'BBBB' }),
    ])
    const { user } = renderPage(<AiCredentialSection />)
    const name = id === 'default' ? KEY : 'credential 2 (Anthropic API key ••••BBBB)'
    await user.click(await screen.findByRole('button', { name: `Delete ${name}` }))
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(message)
  })

  it('forgets a failed test once the key is replaced', async () => {
    server.use(
      http.post(`${entries}/default/test`, () =>
        HttpResponse.json({ ok: false, detail: 'authentication_error', duration_ms: 500, model: null }),
      ),
    )
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Test ${KEY}` }))
    expect(await within(rows()[0]!).findByTestId('ai-credential-test')).toHaveTextContent('Failed')
    await user.click(screen.getByRole('button', { name: `Replace the key of ${KEY}` }))
    await user.type(screen.getByLabelText('New API key'), 'sk-ant-replaced-1234')
    await user.click(screen.getByRole('button', { name: 'Save key' }))
    expect(await screen.findByText(/Saved a new key for credential 1/)).toBeInTheDocument()
    expect(within(rows()[0]!).queryByTestId('ai-credential-test')).not.toBeInTheDocument()
  })

  it('shows a credential deleted elsewhere refused, and drops it on the next read', async () => {
    const { user } = renderPage(<AiCredentialSection />)
    await screen.findAllByTestId('ai-credential')
    // Another tab deletes the gateway.
    setCredentials([credentialEntry({ id: 'default', last4: 'Q7xA' })])
    await user.click(screen.getByRole('button', { name: `Reset ${GATEWAY}` }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(`${GATEWAY} was deleted elsewhere; the list has been read again.`)
    expect(alert).not.toHaveTextContent('c2')
    await waitFor(() => expect(rows()).toHaveLength(1))
    // A test that never ran starts no cooldown (agent `lastTestEnded`).
    await user.click(screen.getByRole('button', { name: `Test ${KEY}` }))
    expect(await within(rows()[0]!).findByTestId('ai-credential-test')).toHaveTextContent('Works')
  })

  it('reads the list again when a cooldown ends, so the status is not left stale', async () => {
    fakeClock()
    setCredentials([
      credentialEntry({
        id: 'default',
        last4: 'Q7xA',
        status: 'cooling_down',
        cooldown_until: new Date(Date.now() + 1000).toISOString(),
      }),
    ])
    renderPage(<AiCredentialSection />)
    expect(await screen.findByTestId('ai-credentials-none-usable')).toBeInTheDocument()
    expect(rows()[0]).toHaveTextContent(/Rate limited until/)
    // The cooldown ends at +1 s; the list is read again half a second later.
    await tick(1500)
    await waitFor(() => expect(rows()[0]).toHaveTextContent('Active'))
    expect(screen.queryByTestId('ai-credentials-none-usable')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: `Reset ${KEY}` })).not.toBeInTheDocument()
  })

  it('backs off when the agent still reports a cooldown this clock says has ended', async () => {
    fakeClock()
    let reads = 0
    const past = new Date(Date.now() - 60_000).toISOString()
    server.use(
      http.get(entries, () => {
        reads += 1
        return HttpResponse.json({
          credentials: [
            credentialEntry({ id: 'default', last4: 'Q7xA', status: 'cooling_down', cooldown_until: past }),
          ],
          usable_now: false,
          recovers_at: past,
          can_save: true,
          cannot_save_reason: null,
        })
      }),
    )
    renderPage(<AiCredentialSection />)
    await screen.findAllByTestId('ai-credential')
    expect(reads).toBe(1)
    // Read again after 1 s, then 2 s, then 4 s: the wait doubles.
    await tick(1000)
    await waitFor(() => expect(reads).toBe(2))
    await tick(2000)
    await waitFor(() => expect(reads).toBe(3))
    await tick(3800)
    expect(reads).toBe(3)
    await tick(200)
    await waitFor(() => expect(reads).toBe(4))
  })

  it('shows the date of a cooldown that ends on another day', async () => {
    setCredentials([
      credentialEntry({ id: 'default', last4: 'Q7xA', status: 'cooling_down', cooldown_until: '2099-01-02T12:30:00Z' }),
    ])
    renderPage(<AiCredentialSection />)
    expect((await screen.findAllByTestId('ai-credential'))[0]).toHaveTextContent(/Rate limited until .*2099/)
    expect(screen.getByTestId('ai-credentials-none-usable')).toHaveTextContent(/2099/)
  })

  it('keeps the row actions off while a credential is being added', async () => {
    let finish: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      finish = resolve
    })
    server.use(
      http.post(entries, async () => {
        await held
        return HttpResponse.json(credentialEntry({ id: 'c9', last4: 'NEW9' }), { status: 201 })
      }),
    )
    const { user } = renderPage(<AiCredentialSection />)
    await user.type(await screen.findByLabelText('Anthropic API key'), 'sk-ant-adding-NEW9')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(screen.getByRole('button', { name: `Move ${GATEWAY} up` })).toBeDisabled())
    expect(screen.getByRole('button', { name: `Test ${KEY}` })).toBeDisabled()
    expect(screen.getByRole('button', { name: `Delete ${KEY}` })).toBeDisabled()
    finish()
    expect(await screen.findByText(/Added last/)).toBeInTheDocument()
  })

  it('keeps the delete dialog open with the error when the delete fails', async () => {
    server.use(
      http.delete(`${entries}/default`, () =>
        HttpResponse.json({ detail: 'the AI database is unreachable' }, { status: 503 }),
      ),
    )
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Delete ${KEY}` }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Delete credential' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('the AI database is unreachable')
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(rows()).toHaveLength(2)
  })

  it('clears what was typed when the kind changes, so a secret is never sent as another kind', async () => {
    const creates = bodiesOf('POST', entries)
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('radio', { name: 'Gateway (base URL and token)' }))
    await user.type(screen.getByLabelText('Base URL'), 'https://other.example/anthropic')
    await user.type(screen.getByLabelText('Gateway token'), 'gw-token-SECRET')
    await user.click(screen.getByRole('radio', { name: 'Anthropic API' }))
    expect(screen.getByLabelText('Anthropic API key')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()
    await user.click(screen.getByRole('radio', { name: 'Gateway (base URL and token)' }))
    expect(screen.getByLabelText('Base URL')).toHaveValue('')
    expect(screen.getByLabelText('Gateway token')).toHaveValue('')
    expect(creates).toEqual([])
  })

  it('re-reads the list when Test finds the credential deleted elsewhere', async () => {
    const { user } = renderPage(<AiCredentialSection />)
    await screen.findAllByTestId('ai-credential')
    setCredentials([credentialEntry({ id: 'default', last4: 'Q7xA' })])
    await user.click(screen.getByRole('button', { name: `Test ${GATEWAY}` }))
    expect(await screen.findByRole('alert')).toHaveTextContent(`${GATEWAY} was deleted elsewhere`)
    await waitFor(() => expect(rows()).toHaveLength(1))
  })

  it('closes the delete dialog when the credential was already deleted elsewhere', async () => {
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Delete ${GATEWAY}` }))
    const dialog = await screen.findByRole('alertdialog')
    setCredentials([credentialEntry({ id: 'default', last4: 'Q7xA' })])
    await user.click(within(dialog).getByRole('button', { name: 'Delete credential' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(screen.getByRole('status')).toHaveTextContent('Already deleted elsewhere.')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await waitFor(() => expect(rows()).toHaveLength(1))
  })

  it('keeps the delete dialog open on Escape while the delete runs', async () => {
    let finish: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      finish = resolve
    })
    server.use(
      http.delete(`${entries}/default`, async () => {
        await held
        return HttpResponse.json({ detail: 'the AI database is unreachable' }, { status: 503 })
      }),
    )
    const { user } = renderPage(<AiCredentialSection />)
    await user.click(await screen.findByRole('button', { name: `Delete ${KEY}` }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Delete credential' }))
    await user.keyboard('{Escape}')
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    finish()
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('the AI database is unreachable')
  })

  it('offers no Reset on a key the agent cannot decrypt', async () => {
    setCredentials([credentialEntry({ id: 'default', last4: 'Q7xA', usable: false, status: 'disabled' })])
    renderPage(<AiCredentialSection />)
    expect(await screen.findByText(/cannot decrypt this key/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: `Reset ${KEY}` })).not.toBeInTheDocument()
    expect(screen.getByTestId('ai-credentials-none-usable')).toHaveTextContent(
      'the agent cannot decrypt them, so each key needs saving again',
    )
  })

  it('names both fixes when one credential is refused and one cannot be decrypted', async () => {
    setCredentials([
      credentialEntry({ id: 'default', last4: 'Q7xA', status: 'disabled', last_error: 'authentication_error' }),
      credentialEntry({ id: 'c2', kind: 'gateway', base_url: 'https://gateway.example/anthropic', last4: 'GW99', usable: false }),
    ])
    renderPage(<AiCredentialSection />)
    expect(await screen.findByTestId('ai-credentials-none-usable')).toHaveTextContent(
      'a refused one needs a reset or a new key, and one the agent cannot decrypt needs its key saved again',
    )
  })

  it('promises no recovery from a cooldown on a key the agent cannot decrypt', async () => {
    setCredentials([
      credentialEntry({
        id: 'default',
        last4: 'Q7xA',
        usable: false,
        status: 'cooling_down',
        cooldown_until: '2099-01-01T00:00:00Z',
      }),
    ])
    renderPage(<AiCredentialSection />)
    const banner = await screen.findByTestId('ai-credentials-none-usable')
    expect(banner).not.toHaveTextContent('usable again')
    expect(banner).toHaveTextContent('cannot decrypt')
  })

  it('refuses a credential past the 100 the agent stores, keeping what was typed', async () => {
    setCredentials(Array.from({ length: 100 }, (_, i) => credentialEntry({ id: `k${i}`, last4: `K${String(i).padStart(3, '0')}` })))
    const { user } = renderPage(<AiCredentialSection />)
    await waitFor(() => expect(rows()).toHaveLength(100))
    // Pasted, and the button found by its text: with 100 rows each keystroke re-renders
    // all of them, and a role query computes a style for every element; together they
    // took this test past 15 s on a loaded host (#1485).
    await user.click(screen.getByLabelText('Anthropic API key'))
    await user.paste('sk-ant-api03-one-too-many')
    await user.click(screen.getByText('Add', { selector: 'button' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('at most 100 Claude credentials can be stored')
    expect(rows()).toHaveLength(100)
    expect(screen.getByLabelText('Anthropic API key')).toHaveValue('sk-ant-api03-one-too-many')
  }, 15_000)

  it('says so when the list cannot be read again after an add, and reads it on Retry', async () => {
    let failing = false
    server.use(
      http.get(entries, () => (failing ? HttpResponse.json({ detail: 'database not ready' }, { status: 503 }) : undefined)),
    )
    const { user } = renderPage(<AiCredentialSection />)
    await screen.findAllByTestId('ai-credential')
    failing = true
    await user.type(screen.getByLabelText('Anthropic API key'), 'sk-ant-api03-added-1234')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(await screen.findByTestId('ai-credentials-stale')).toHaveTextContent('may be out of date')
    expect(rows()).toHaveLength(2)
    failing = false
    await user.click(within(screen.getByTestId('ai-credentials-stale')).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(rows()).toHaveLength(3))
    expect(screen.queryByTestId('ai-credentials-stale')).not.toBeInTheDocument()
  })

  it('keeps reading after a cooldown when an action overtakes the timed read and fails', async () => {
    const clock = fakeClock()
    const until = new Date(Date.now() + 400).toISOString()
    setCredentials([
      credentialEntry({ id: 'default', last4: 'Q7xA', status: 'cooling_down', cooldown_until: until }),
      credentialEntry({ id: 'c2', kind: 'gateway', base_url: 'https://gateway.example/anthropic', last4: 'GW99', status: 'disabled' }),
    ])
    let reads = 0
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get(entries, async () => {
        reads += 1
        // 2: the timed read, held until the reset's read has failed. 3: the reset's read.
        if (reads === 2) await held
        if (reads === 3) return HttpResponse.json({ detail: 'Bad Gateway' }, { status: 502 })
        return undefined
      }),
    )
    const { user } = renderPage(<AiCredentialSection />, clock)
    await screen.findAllByTestId('ai-credential')
    await tick(1000)
    await waitFor(() => expect(reads).toBe(2))
    await user.click(screen.getByRole('button', { name: `Reset ${GATEWAY}` }))
    expect(await screen.findByTestId('ai-credentials-stale')).toBeInTheDocument()
    release()
    // The failed read is tried again after the 1 s back-off.
    await tick(1000)
    await waitFor(() => expect(rows()[0]).toHaveTextContent('Active'))
    expect(screen.queryByTestId('ai-credentials-stale')).not.toBeInTheDocument()
  })

  it('tries again when the read after a cooldown fails', async () => {
    fakeClock()
    const until = new Date(Date.now() + 500).toISOString()
    setCredentials([credentialEntry({ id: 'default', last4: 'Q7xA', status: 'cooling_down', cooldown_until: until })])
    let reads = 0
    server.use(
      http.get(entries, () => {
        reads += 1
        // The first timed read (the second read in all) fails, as if the agent were restarting.
        return reads === 2 ? HttpResponse.json({ detail: 'Bad Gateway' }, { status: 502 }) : undefined
      }),
    )
    renderPage(<AiCredentialSection />)
    expect((await screen.findAllByTestId('ai-credential'))[0]).toHaveTextContent(/Rate limited until/)
    // The timed read at +1 s fails; the next comes 1 s later.
    await tick(1000)
    await waitFor(() => expect(reads).toBe(2))
    expect(rows()[0]).toHaveTextContent(/Rate limited until/)
    await tick(1000)
    await waitFor(() => expect(rows()[0]).toHaveTextContent('Active'))
    expect(reads).toBe(3)
  })

  it('waits for the cooldown again after an action answers with the list, even after a failed read', async () => {
    const clock = fakeClock()
    setCredentials([
      credentialEntry({ id: 'default', last4: 'Q7xA' }),
      credentialEntry({
        id: 'c2',
        kind: 'gateway',
        base_url: 'https://gateway.example/anthropic',
        last4: 'GW99',
        status: 'cooling_down',
        cooldown_until: new Date(Date.now() + 60_000).toISOString(),
      }),
      credentialEntry({ id: 'c3', last4: 'K333', status: 'disabled' }),
    ])
    let failing = false
    let reads = 0
    server.use(
      http.get(entries, () => {
        reads += 1
        return failing ? HttpResponse.json({ detail: 'Bad Gateway' }, { status: 502 }) : undefined
      }),
    )
    const { user } = renderPage(<AiCredentialSection />, clock)
    await screen.findAllByTestId('ai-credential')
    failing = true
    await user.click(screen.getByRole('button', { name: 'Reset credential 3 (Anthropic API key ••••K333)' }))
    expect(await screen.findByTestId('ai-credentials-stale')).toBeInTheDocument()
    failing = false
    await user.click(screen.getByRole('button', { name: 'Move credential 3 (Anthropic API key ••••K333) up' }))
    await waitFor(() => expect(screen.queryByTestId('ai-credentials-stale')).not.toBeInTheDocument())
    const after = reads
    // Backing off would read again after 1 s; the cooldown has a minute left.
    await tick(30_000)
    expect(reads).toBe(after)
    await tick(31_000)
    await waitFor(() => expect(reads).toBe(after + 1))
  })

  it('badges a key the agent cannot decrypt as such, not Active', async () => {
    setCredentials([credentialEntry({ id: 'default', last4: 'Q7xA', usable: false })])
    renderPage(<AiCredentialSection />)
    const [row] = await screen.findAllByTestId('ai-credential')
    expect(row).toHaveTextContent('Cannot decrypt')
    expect(row).not.toHaveTextContent('Active')
    expect(row).toHaveTextContent('Replace it.')
  })

  it('says why it cannot save, and disables Add and Replace', async () => {
    setCredentials([credentialEntry({ id: 'default', last4: 'Q7xA' })], false)
    const { user } = renderPage(<AiCredentialSection />)
    expect(await screen.findByText(/Saving is not possible: no key-encryption key/)).toBeInTheDocument()
    // Nothing to paste a key into that could never be sent.
    expect(screen.getByLabelText('Anthropic API key')).toBeDisabled()
    expect(screen.getByRole('radio', { name: 'Gateway (base URL and token)' })).toBeDisabled()
    await user.type(screen.getByLabelText('Anthropic API key'), 'sk-ant-abcd')
    expect(screen.getByLabelText('Anthropic API key')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()
    expect(screen.getByRole('button', { name: `Replace the key of ${KEY}` })).toBeDisabled()
  })

  it('says the key-encryption key is the fix when none is mounted', async () => {
    setCredentials([credentialEntry({ id: 'default', last4: 'Q7xA', usable: false })], false)
    renderPage(<AiCredentialSection />)
    expect(await screen.findByTestId('ai-credentials-none-usable')).toHaveTextContent(
      'until its key-encryption key is mounted',
    )
    expect(rows()[0]).toHaveTextContent('no key-encryption key is mounted')
    expect(rows()[0]).not.toHaveTextContent('Replace it.')
  })

  it('warns about a key the agent cannot decrypt', async () => {
    setCredentials([credentialEntry({ id: 'default', last4: 'Q7xA', usable: false })])
    renderPage(<AiCredentialSection />)
    expect(await screen.findByText(/cannot decrypt this key/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: `Test ${KEY}` })).toBeDisabled()
  })

  it('is for the user only, the dialog’s confirm button too', async () => {
    const { user } = renderPage(<AiCredentialSection />)
    const add = await screen.findByRole('button', { name: 'Add' })
    expect(add.closest('[data-agent-user-only]')).not.toBeNull()
    await user.click(screen.getByRole('button', { name: `Delete ${KEY}` }))
    const confirm = within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete credential' })
    expect(confirm.closest('[data-agent-user-only]')).not.toBeNull()
  })

  it('shows a loading row until the read answers', async () => {
    renderPage(<AiCredentialSection />)
    expect(screen.getByRole('heading', { name: 'Claude credentials' })).toBeInTheDocument()
    expect(screen.getByText('Loading')).toBeInTheDocument()
    expect(await screen.findAllByTestId('ai-credential')).toHaveLength(2)
  })

  it.each([
    ['nothing routes /api/v1/ai: the SPA fallback answers', () =>
      new HttpResponse('<!doctype html><html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })],
    ['a proxy answers 404', () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })],
    ['no agent database', () =>
      HttpResponse.json(
        { detail: 'AI features need the database: SCADBUDDY_DATABASE_URL is not set (spec §9)', code: 'no_database' },
        { status: 503 },
      )],
  ])('is hidden when the agent is not deployed (%s)', async (_, answer) => {
    server.use(http.get(entries, answer))
    const answered = listRead()
    renderPage(<AiCredentialSection />)
    await answered
    await waitFor(() => expect(screen.queryByText('Loading')).not.toBeInTheDocument())
    expect(screen.queryByRole('heading', { name: 'Claude credentials' })).not.toBeInTheDocument()
  })

  it('shows a malformed JSON answer with a Retry, rather than hiding', async () => {
    server.use(
      http.get(
        entries,
        () => new HttpResponse('{"credentials": [', { status: 200, headers: { 'Content-Type': 'application/json' } }),
        { once: true },
      ),
    )
    const { user } = renderPage(<AiCredentialSection />)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findAllByTestId('ai-credential')).toHaveLength(2)
  })

  it('shows a 503 without the no_database code, even with the same text', async () => {
    server.use(
      http.get(entries, () =>
        HttpResponse.json(
          { detail: 'AI features need the database: SCADBUDDY_DATABASE_URL is not set (spec §9)' },
          { status: 503 },
        ),
      ),
    )
    renderPage(<AiCredentialSection />)
    expect(await screen.findByRole('alert')).toHaveTextContent('AI features need the database')
  })

  it('shows any other failed read with a Retry', async () => {
    server.use(
      http.get(
        entries,
        () =>
          HttpResponse.json(
            { detail: 'the AI database is unreachable or its migrations have not applied; see /healthz' },
            { status: 503 },
          ),
        { once: true },
      ),
    )
    const { user } = renderPage(<AiCredentialSection />)
    expect(await screen.findByRole('alert')).toHaveTextContent('migrations have not applied')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findAllByTestId('ai-credential')).toHaveLength(2)
  })

  it('reads again when the agent changes state after a failed read', async () => {
    server.use(
      http.get(entries, () => HttpResponse.json({ detail: 'the AI database is unreachable' }, { status: 503 }), {
        once: true,
      }),
    )
    renderPage(<AiCredentialSection />)
    expect(await screen.findByRole('alert')).toHaveTextContent('the AI database is unreachable')
    // The agent's first answer leaves `checking` and is no change: wait for it first.
    await act(() => recheckAiAvailability())
    server.use(
      http.get('/api/v1/ai/status', () =>
        HttpResponse.json({ available: false, state: 'disabled', ai: 'disabled', reason: 'no credential' }),
      ),
    )
    await act(() => recheckAiAvailability({ force: true }))
    expect(await screen.findAllByTestId('ai-credential')).toHaveLength(2)
  })
})
