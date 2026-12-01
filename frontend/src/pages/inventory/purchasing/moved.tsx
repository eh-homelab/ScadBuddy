import { Navigate, useLocation, useParams } from 'react-router'

/**
 * An old `/filament/…` purchasing address: the same page at `/inventory/…`, with its id, its
 * query and its hash (a line or an offer anchor), so a saved link still lands where it pointed.
 */
export function MovedPurchasing({ to }: { to: (id: string) => string }) {
  const { id = '' } = useParams()
  const { search, hash } = useLocation()
  return <Navigate to={`${to(id)}${search}${hash}`} replace />
}

/** An old `/filament/…` purchasing tab: its `/inventory/…` page, with the query (`?supplier=`). */
export function MovedPurchasingTab({ to }: { to: string }) {
  const { search, hash } = useLocation()
  return <Navigate to={`${to}${search}${hash}`} replace />
}
