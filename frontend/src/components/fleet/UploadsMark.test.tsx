import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { UPLOADS_OLD_MS, uploadsState, type SessionUploads } from '../../api/fleetUploads'
import { UploadsBadge, UploadsNote } from './UploadsMark'

/** #11588 — what the badge and the sentence say of each count, and never "uploaded" when it is not known. */

const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const HOUR = 3_600_000
const counts = (over: Partial<SessionUploads> = {}): SessionUploads => ({ counted_at: ago(1_000), files: null, unsent: 0, held: 0, ...over })

const says = (uploads: SessionUploads, endedAt?: string) => {
  const { container, unmount } = render(<UploadsBadge uploads={uploads} hostname="spark" endedAt={endedAt} />)
  const badge = container.textContent
  unmount()
  const note = render(<UploadsNote uploads={uploads} hostname="spark" endedAt={endedAt} />)
  const sentence = note.container.textContent
  note.unmount()
  return [badge, sentence]
}

it('says how many files still wait, and which ones will not go', () => {
  expect(says(counts({ files: 12, unsent: 3 }))).toEqual(['3 not uploaded', '3 of its 12 files are not uploaded yet, only on spark.'])
  expect(says(counts({ files: 1, unsent: 1 }))).toEqual(['1 not uploaded', 'Its one file is not uploaded yet, only on spark.'])
  expect(says(counts({ files: 80_000, unsent: 74_089, held: 1 }))).toEqual([
    '74,088 not uploaded',
    '74,088 of its 80,000 files are not uploaded yet, only on spark. 1 more will not be uploaded: too large, refused, or deleted here by the retention.',
  ])
  expect(says(counts({ files: 12, unsent: 2, held: 2 }))).toEqual([
    '2 won’t upload',
    '2 of its 12 files are only on spark and will not be uploaded: too large, refused, or deleted here by the retention.',
  ])
})

it('shows no badge once every file is in ScadBuddy, or for counts core did not send', () => {
  expect(says(counts())).toEqual(['', 'Every file is in ScadBuddy.'])
  for (const none of [undefined, null]) {
    const { container } = render(<UploadsBadge uploads={none} hostname="spark" />)
    expect(container).toBeEmptyDOMElement()
  }
})

it('says that it is not known when the machine never told, or not lately', () => {
  expect(says(counts({ counted_at: null }))).toEqual(['Uploads not known', 'spark has not said which files it uploaded. Its fleetd may be old or stopped, or uploads are off.'])
  expect(says(counts({ counted_at: ago(2 * HOUR) }))).toEqual(['Uploads not known', 'spark last said what it uploaded 2 hours ago, so newer files may be only there.'])
  // What was left then is still left, since only the machine sends it.
  expect(says(counts({ counted_at: ago(2 * HOUR), files: 12, unsent: 3 }))).toEqual([
    '3 not uploaded, as of 2 hours ago',
    '3 of its 12 files were not uploaded yet when spark last said, 2 hours ago.',
  ])
})

it('trusts an old count of a session that ended before it', () => {
  const old = counts({ counted_at: ago(2 * UPLOADS_OLD_MS) })
  expect(uploadsState(old, ago(3 * UPLOADS_OLD_MS))).toBe('sent')
  expect(uploadsState(old, ago(UPLOADS_OLD_MS))).toBe('unknown')
  expect(uploadsState({ ...old, files: 2, unsent: 2, held: 2 }, ago(3 * UPLOADS_OLD_MS))).toBe('held')
})

it('names the machine on a session with more than one', () => {
  render(<UploadsBadge uploads={counts({ files: 12, unsent: 3 })} hostname="spark" many />)
  expect(screen.getByText('3 not uploaded on spark')).toHaveAttribute('title', '3 of its 12 files are not uploaded yet, only on spark.')
})
