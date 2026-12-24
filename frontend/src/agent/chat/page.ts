import { createContext } from 'react'
import { bridge } from '../bridge'
import { TAB_ID } from '../tabId'
import type { BridgeView } from './pageContext'

/**
 * The page a chat is about (#11491): the one it is shown on, or, for a chat in a window of
 * its own, the page in the tab it came from.
 */
export interface ChatPage {
  /** The tab the assistant's browser tools drive (`tab.bind`); null when there is none. */
  tabId: string | null
  /** The bridge's view of the page, which goes with each message; undefined when there is none. */
  view: () => BridgeView | undefined
}

const THIS_PAGE: ChatPage = {
  tabId: TAB_ID,
  view: () => {
    const { tools, dialogs, page } = bridge.snapshot()
    return { tools, dialogs, page }
  },
}

export const ChatPageContext = createContext<ChatPage>(THIS_PAGE)
