import { ApiError } from '../../../api/client'

/** Why a call failed, in words a person can act on: the API's detail, the error's message, or the fallback. */
export const reasonOf = (cause: unknown, fallback: string) => (cause instanceof ApiError ? cause.detail : cause instanceof Error && cause.message ? cause.message : fallback)

/** `lead: detail.` with one full stop: a detail that already ends a sentence keeps its own mark. */
export const withDetail = (lead: string, detail: string) => `${lead}: ${detail}${/[.!?…]$/.test(detail.trimEnd()) ? '' : '.'}`

/**
 * Whether a photo's failure says that this server has no photo route: a 404 with no reason or
 * code, on the upload, its commit or the decode. A 404 with a reason (`upload_not_found`,
 * `image_not_found`) is one upload or photo that went missing, and the route is there.
 */
export const noPhotoRoute = (cause: unknown) =>
  cause instanceof ApiError && cause.status === 404 && cause.problem.reason === undefined && cause.problem.code === undefined
