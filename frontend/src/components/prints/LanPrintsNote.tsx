import { Link } from 'react-router'
import { api } from '../../api/client'
import { useAsync } from '../../lib/useAsync'
import { lanPrintsActivityPath } from './prints'

/**
 * #6041 — a print on a LAN-only printer has no Bambuddy archive, so the list of a model's
 * prints, or of a library file's (#11567), does not hold it. When the model or the file has
 * one, this says so and links to Activity, where each is. A failed read shows nothing.
 */
export function LanPrintsNote({ of }: { of: { slug: string } | { fileId: number } }) {
  const slug = 'slug' in of ? of.slug : undefined
  const linkedFile = 'fileId' in of ? of.fileId : undefined
  const linked = useAsync(
    () => api.listLanAutoImports({ state: 'linked', slug, linkedFile, limit: 1 }),
    [slug, linkedFile],
  )
  if (!linked.data?.length) return null
  return (
    <p className="mb-3 text-[13px] text-subtle" data-testid="lan-prints-note">
      Prints from printers with no Bambuddy link are not listed here.{' '}
      <Link
        className="underline"
        to={lanPrintsActivityPath(slug !== undefined ? `model:${slug}` : `library:${linkedFile}`)}
      >
        See them in Activity
      </Link>
      .
    </p>
  )
}
