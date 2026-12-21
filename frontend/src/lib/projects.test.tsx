import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client'
import type { ProjectChoices, ProjectView } from '../api/types'
import { useProjectList } from './projects'

const OLD = { id: 1, name: 'Old' } as ProjectView
const NEW = { id: 9, name: 'New' } as ProjectView
const listOf = (...projects: ProjectView[]) => ({ projects, last_project_id: null }) as ProjectChoices

/** Each call to `getProjects` waits until the test answers it. */
function heldReads() {
  const answers: ((choices: ProjectChoices) => void)[] = []
  vi.spyOn(api, 'getProjects').mockImplementation(
    () => new Promise<ProjectChoices>((resolve) => answers.push(resolve)),
  )
  return answers
}

const ids = (choices: ProjectChoices | null) => (choices?.projects ?? []).map((project) => project.id)

describe('useProjectList', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps a project made while an older read is out (#11198 review)', async () => {
    const answers = heldReads()
    const { result } = renderHook(() => useProjectList())
    await waitFor(() => expect(answers).toHaveLength(1))
    act(() => answers[0]!(listOf(OLD)))
    await waitFor(() => expect(ids(result.current.choices)).toEqual([1]))

    act(() => void result.current.reload())
    await waitFor(() => expect(answers).toHaveLength(2))
    act(() => result.current.add(NEW))
    expect(ids(result.current.choices)).toEqual([9, 1])
    // The read began before the create, so its list cannot name the new project.
    await act(async () => answers[1]!(listOf(OLD)))
    expect(ids(result.current.choices)).toEqual([9, 1])
  })

  it('drops a made project that a read started after it does not list', async () => {
    const answers = heldReads()
    const { result } = renderHook(() => useProjectList())
    await waitFor(() => expect(answers).toHaveLength(1))
    act(() => answers[0]!(listOf(OLD)))
    await waitFor(() => expect(ids(result.current.choices)).toEqual([1]))

    act(() => result.current.add(NEW))
    act(() => void result.current.reload())
    await waitFor(() => expect(answers).toHaveLength(2))
    await act(async () => answers[1]!(listOf(OLD)))
    expect(ids(result.current.choices)).toEqual([1])
  })
})
