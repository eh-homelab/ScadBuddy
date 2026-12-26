import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import type { SessionFile } from '../../../api/fleetSession'
import { SessionFiles } from './SessionFiles'

const file = (path: string, kind: SessionFile['kind'] = 'file'): SessionFile => ({
  path,
  kind,
  media_type: 'text/plain',
  machine_id: 'm',
  generation: 1,
  uploaded_bytes: 4,
  file_sha256: null,
  updated_at: '2026-12-23T07:00:00Z',
})
const transcript = file('transcript.jsonl', 'transcript')
const NONE = 'No file beside the transcript was uploaded for this session.'

it('counts the files of a session that has only installed packages, and does not call it empty', () => {
  render(<SessionFiles sessionId="s" files={[transcript, file('scratchpad/node_modules/a/index.js'), file('scratchpad/node_modules/b/index.js')]} />)
  expect(screen.getByText('2 files of installed packages or build output are stored and not listed.')).toBeInTheDocument()
  expect(screen.queryByText(NONE)).not.toBeInTheDocument()
  expect(screen.queryByRole('list', { name: 'Session files' })).not.toBeInTheDocument()
})

it('counts one such file as one', () => {
  render(<SessionFiles sessionId="s" files={[transcript, file('scratchpad/node_modules/a/index.js')]} />)
  expect(screen.getByText('1 file of installed packages or build output is stored and not listed.')).toBeInTheDocument()
})

it('says when a session has no file beside its transcript', () => {
  render(<SessionFiles sessionId="s" files={[transcript]} />)
  expect(screen.getByText(NONE)).toBeInTheDocument()
  expect(screen.queryByText(/not listed/)).not.toBeInTheDocument()
})
