import { ApiError } from '../../../api/client'

/** Why a call failed, in words a person can act on: the API's detail, the error's message, or the fallback. */
export const reasonOf = (cause: unknown, fallback: string) => (cause instanceof ApiError ? cause.detail : cause instanceof Error && cause.message ? cause.message : fallback)

/** `lead: detail.` with one full stop: a detail that already ends a sentence keeps its own mark. */
export const withDetail = (lead: string, detail: string) => `${lead}: ${detail}${/[.!?…]$/.test(detail.trimEnd()) ? '' : '.'}`

/**
 * Whether a photo's failure says that this server has no photo route: a 404 on the store, or a
 * 404 with no reason or code on the decode. A decode's 404 with a reason (`image_not_found`) is
 * one photo that went missing, and the route is there. `stored` is whether the store answered.
 */
export const noPhotoRoute = (cause: unknown, stored: boolean) =>
  cause instanceof ApiError && cause.status === 404 && (!stored || (cause.problem.reason === undefined && cause.problem.code === undefined))
