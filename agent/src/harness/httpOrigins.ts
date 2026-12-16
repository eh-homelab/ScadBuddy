import { type BrowserLists, compile, judge } from '../browser/origins.js'
import type { GuardVerdict } from './permissions.js'
import { HTTP_TOOL_NAME, httpTierOf } from './httpRequest.js'

// Where http_request may read without asking (#1682): the headless browser's allow list
// (`browser_origins`, #982, browser/origins.ts), so the two tools that reach the open
// internet share one list.
//
//   - A GET or HEAD whose URL the allow list matches keeps its tier, `read`: it runs at once.
//   - Any other GET or HEAD is outward for that call: it parks for the person's approval of
//     that exact request, as a POST does. That covers a URL on no list, one on the deny
//     list, and one `judge` refuses (not written as the URL parser writes it). A session's
//     approved browser origins do not count: they are the browser's, for navigation.
//   - Every other call (another method, `allow_private_host`) is outward already.
//   - A redirect that leaves the origin for one the allow list does not match is returned
//     to the model, not followed (`onList`): an approval or the list covers one URL.
//
// Only while http_request's access in Settings is the default (its method's tier): a tier a
// person set there is that tier for every call, as before (turnServers.ts, turnRunner.ts).

/** The allow list's read: the browser's `lists` (browser/store.ts BrowserOrigins). */
export type HttpOriginLists = { lists(): Promise<BrowserLists> }

export type HttpOriginGuard = {
  /** The verdict on an http_request call by its input; undefined for any other tool, or a call on the list. */
  check(toolName: string, input: unknown): Promise<GuardVerdict | undefined>
  /** Whether the allow list matches `url`, for a redirect hop. */
  onList(url: URL): Promise<boolean>
}

export function httpOriginGuard(store: HttpOriginLists): HttpOriginGuard {
  const allowed = async (url: string) => judge(compile(await store.lists()), new Map(), url, 'navigate')
  return {
    async check(toolName, input) {
      if (toolName !== HTTP_TOOL_NAME || httpTierOf(toolName, input) !== 'read') return undefined
      const url = typeof input === 'object' && input !== null ? (input as { url?: unknown }).url : undefined
      if (typeof url !== 'string') return { outward: `${toolName} names no url to judge, so it needs the user's approval.` }
      const judged = await allowed(url)
      if (judged.kind === 'allowed') return undefined
      const where = judged.kind === 'refused' ? `"${url.slice(0, 200)}"` : judged.origin
      return {
        outward: `${toolName} would read ${where}, which is not on the allow list in Settings › Tools & plugins › Built-in ("Opens without asking"), so it needs the user's approval in the ScadBuddy UI.`,
      }
    },
    async onList(url) {
      return (await allowed(url.href)).kind === 'allowed'
    },
  }
}
