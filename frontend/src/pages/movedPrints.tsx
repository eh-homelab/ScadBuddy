import { Navigate, useLocation } from 'react-router'
import { HISTORY_PATH } from '../components/prints/prints'

/**
 * #9561 — an old `/prints…` address: the same page under `/history`, with the rest of its
 * path, its query and its hash, so a saved link (`/prints/35#photos`,
 * `/prints?status=failed`) still lands where it pointed. The rest of the path comes from
 * the location's pathname, which keeps its percent-encoding (`useParams` decodes it, so
 * `%3F` would turn into a query).
 */
export function MovedPrints() {
  const { pathname, search, hash } = useLocation()
  return <Navigate replace to={`${HISTORY_PATH}${pathname.replace(/^\/prints/i, '')}${search}${hash}`} />
}
