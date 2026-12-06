import { Navigate, useLocation, useParams } from 'react-router'
import { HISTORY_PATH } from '../components/prints/prints'

/**
 * #9561 — an old `/prints…` address: the same page under `/history`, with the rest of its
 * path, its query and its hash, so a saved link (`/prints/35#photos`,
 * `/prints?status=failed`) still lands where it pointed.
 */
export function MovedPrints() {
  const splat = useParams()['*']
  const { search, hash } = useLocation()
  return <Navigate replace to={`${HISTORY_PATH}${splat ? `/${splat}` : ''}${search}${hash}`} />
}
