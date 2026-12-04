import { useLocation } from 'react-router'

/** The router's current path, as an `output` named "Address": a test reads where a redirect went. */
export function Address() {
  return <output aria-label="Address">{useLocation().pathname}</output>
}
