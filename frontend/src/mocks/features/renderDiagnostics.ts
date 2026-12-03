import { HttpResponse, http } from 'msw'
import type { ModelDiagnostics } from '../../api/types'
import { mockJobs, mockModels, problem } from '../handlers'

/**
 * #8186 — `GET /models/{slug}/diagnostics` (`api/jobs.py` `get_model_diagnostics`): the
 * diagnostics of the model's most recently made job that settled done or failed, as the
 * mock's jobs hold them; a 404 when the model has none.
 */
export const handlers = [
  http.get('/api/v1/models/:slug/diagnostics', ({ params }) => {
    const slug = String(params['slug'])
    if (!mockModels().some((model) => model.slug === slug)) return problem(404, 'Model not found')
    const latest = [...mockJobs().values()]
      .filter((job) => job.slug === slug && (job.status === 'done' || job.status === 'failed'))
      .at(-1)
    if (!latest) return problem(404, 'Not found', `no finished render of '${slug}' is on record`)
    const body: ModelDiagnostics = {
      job_id: latest.id,
      status: latest.status,
      model_version: latest.model_version ?? null,
      finished_at: latest.finished_at ?? null,
      error: latest.error ?? null,
      diagnostics: latest.diagnostics ?? [],
      diagnostics_dropped: latest.diagnostics_dropped ?? 0,
    }
    return HttpResponse.json(body)
  }),
]
