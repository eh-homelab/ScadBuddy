import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError } from '../api/client'
import type { ProjectChoices, ProjectView } from '../api/types'

/** The project list, fetched once and shared by every picker given it (#317). */
export interface ProjectList {
  choices: ProjectChoices | null
  loading: boolean
  error: string | null
  /**
   * Re-reads the list. It never reports `last_project_id`: the value already belongs to
   * the parent, and the remembered id may predate a choice whose `PUT` has not landed.
   */
  reload: () => Promise<void>
  /**
   * #1045 — reads the list again after a failed read. Until one read has succeeded (or
   * a project was created and chosen) it also reports `last_project_id`, as the first
   * read would have, since the parent never got it; after that it is {@link reload}.
   */
  retry: () => void
  /**
   * Re-reads the list because `projectId` is not in it, once per id for every picker
   * sharing the list, so two pickers noticing the same missing project (together, or
   * one mounted later) fetch it once, and a project deleted in Bambuddy does not
   * re-fetch forever.
   */
  rereadFor: (projectId: number) => void
  /** A project just created, put at the head of the list without re-reading it. */
  add: (project: ProjectView) => void
  /**
   * #4601 — asks for the first read of a `lazy` list: what a picker calls as it opens.
   * Nothing once asked, and nothing for a list read on its own.
   */
  request: () => void
}

/**
 * Fetches the project list once and reports the Settings default project through
 * `onLoaded`, so the parent can seed its value. `enabled` false fetches nothing, for a
 * picker handed a list by its parent. `native` (#3818, plan 2026-10-18 D6) reads
 * ScadBuddy's own library folders instead, with no projects, and asks Bambuddy nothing.
 * `lazy` (#4601) reads nothing until `request()`: on the hot path's backends Bambuddy's
 * projects are asked for when a picker opens (or the agent names one), never by a page load. Not loading until then: a list
 * nobody asked for is shown as no list, not as one on its way.
 */
export function useProjectList(
  onLoaded?: (projectId: number | null) => void,
  enabled = true,
  native = false,
  lazy = false,
): ProjectList {
  const [choices, setChoices] = useState<ProjectChoices | null>(null)
  // Only `request()` sets it: a list that turns lazy once Settings answer must not read
  // because it started out eager.
  const [wanted, setWanted] = useState(false)
  const [loading, setLoading] = useState(enabled && !lazy)
  const [error, setError] = useState<string | null>(null)

  /**
   * Held in a ref because it is a notification, not an input to the load: a parent that
   * passes an inline arrow would otherwise change `fetchList`'s identity on every render
   * and re-fetch the list forever.
   */
  const report = useRef(onLoaded)
  useEffect(() => {
    report.current = onLoaded
  })

  /**
   * Whether the parent's value is settled: a read reported `last_project_id`, or a
   * project was created (`add`) and chosen. Either way a later read must not seed it.
   */
  const seeded = useRef(false)
  /** The newest read: an older one (say, before `native` flipped) lands as nothing. */
  const reads = useRef(0)
  /**
   * The projects `add` put in, each with the newest read when it was added. A read that
   * started before the add cannot list it, so its answer keeps the project; a read that
   * started after it is the server's word.
   */
  const added = useRef<{ project: ProjectView; read: number }[]>([])
  const fetchList = useCallback(async (seed: boolean) => {
    const mine = ++reads.current
    if (seed) setLoading(true)
    setError(null)
    try {
      const next = native ? await api.getProjects({ native: true }) : await api.getProjects()
      if (mine !== reads.current) return
      added.current = added.current.filter((entry) => entry.read >= mine)
      const listed = new Set((next.projects ?? []).map((project) => project.id))
      const kept = added.current.map((entry) => entry.project).filter((project) => !listed.has(project.id))
      setChoices(kept.length ? { ...next, projects: [...kept, ...(next.projects ?? [])] } : next)
      // A create while this read was in flight already chose the value (#1045 review).
      if (seed && !seeded.current) report.current?.(next.last_project_id ?? null)
      seeded.current = true
    } catch (cause) {
      if (mine !== reads.current) return
      setError(cause instanceof ApiError ? cause.detail : 'Could not list the projects.')
    } finally {
      if (mine === reads.current) setLoading(false)
    }
  }, [native])

  useEffect(() => {
    if (enabled && (wanted || !lazy)) void fetchList(true)
  }, [enabled, wanted, lazy, fetchList])
  // A no-op on an eager list: flipping `wanted` there would read it again.
  const request = useCallback(() => {
    if (lazy) setWanted(true)
  }, [lazy])

  /** A re-read in flight, which a second caller joins rather than starting another. */
  const inFlight = useRef<Promise<void> | null>(null)
  const read = useCallback(
    (seed: boolean) => {
      inFlight.current ??= fetchList(seed).finally(() => {
        inFlight.current = null
      })
      return inFlight.current
    },
    [fetchList],
  )
  const reload = useCallback(() => read(false), [read])
  const retry = useCallback(() => {
    void read(!seeded.current)
  }, [read])
  const reread = useRef(new Set<number>())
  const rereadFor = useCallback(
    (projectId: number) => {
      if (reread.current.has(projectId)) return
      reread.current.add(projectId)
      void reload()
    },
    [reload],
  )
  const add = useCallback((project: ProjectView) => {
    // The parent chooses the project it made: no later read seeds over it (#1045 review).
    seeded.current = true
    added.current.push({ project, read: reads.current })
    // The POST answers with the whole view, folder included, so re-listing would only
    // fetch back what is already in hand.
    setChoices((choice) =>
      choice ? { ...choice, projects: [project, ...(choice.projects ?? [])] } : choice,
    )
  }, [])

  return useMemo(
    () => ({ choices, loading, error, reload, retry, rereadFor, add, request }),
    [choices, loading, error, reload, retry, rereadFor, add, request],
  )
}

/**
 * #930 — each project named by its path, `Parent › Child`, since a native `<option>`
 * cannot indent; keyed by id, built once per list. A parent missing from the list (or a
 * cycle) ends the path there.
 */
export function breadcrumbs(projects: ProjectView[]): Map<number, string> {
  const byId = new Map(projects.map((project) => [project.id, project]))
  const paths = new Map<number, string>()
  for (const project of projects) {
    const names = [project.name]
    const seen = new Set([project.id])
    let parentId = project.parent_id ?? null
    while (parentId !== null && !seen.has(parentId)) {
      seen.add(parentId)
      const parent = byId.get(parentId)
      if (!parent) break
      names.unshift(parent.name)
      parentId = parent.parent_id ?? null
    }
    paths.set(project.id, names.join(' › '))
  }
  return paths
}
