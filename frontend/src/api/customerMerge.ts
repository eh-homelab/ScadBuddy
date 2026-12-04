import { ApiError, request } from './client'

/**
 * #8701 — the customer merge. Go serves it (`tools/go/core/internal/customers`, area
 * `customer-merge`), so `pnpm gen:api`, which exports Python's OpenAPI only, has no types
 * for it. These types are written by hand from the routes' JSON.
 */

/** A customer, not archived, that shares an email contact with the one asked about. */
export interface CustomerDuplicate {
  id: string
  display_name: string
  company: string | null
  created_at: string
  /** The shared addresses, trimmed and lowercased. */
  shared_emails: string[]
  orders: number
}

/** The list as `customerDuplicates` gives it: `served` is false when the server has no merge area (a 404). */
export interface CustomerDuplicates {
  duplicates: CustomerDuplicate[]
  served: boolean
}

/** What a merge moved to the kept customer. `already_merged` answers a merge sent again after it ran. */
export interface CustomerMerged {
  customer_id: string
  merged_from: string
  already_merged: boolean
  orders_moved: number
  contacts_moved: number
  contacts_dropped: number
  addresses_moved: number
  accounts_moved: number
}

const path = (id: string) => `/customers/${encodeURIComponent(id)}`

export async function customerDuplicates(id: string): Promise<CustomerDuplicates> {
  try {
    return { ...(await request<{ duplicates: CustomerDuplicate[] }>(`${path(id)}/duplicates`)), served: true }
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404) return { duplicates: [], served: false }
    throw cause
  }
}

/** Moves `fromId`'s orders, contacts, addresses and storefront accounts to `intoId`, and archives `fromId`. */
export const mergeCustomer = (intoId: string, fromId: string): Promise<CustomerMerged> =>
  request<CustomerMerged>(`${path(intoId)}/merge`, { method: 'POST', body: JSON.stringify({ from_customer_id: fromId }) })
