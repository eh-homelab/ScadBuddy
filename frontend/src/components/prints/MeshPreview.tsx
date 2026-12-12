import { Suspense, lazy } from 'react'
import { api } from '../../api/client'
import type { Job, Output } from '../../api/types'
import { useAsync } from '../../lib/useAsync'
import { useDisplayUnit } from '../../lib/units'
import { Skeleton } from '@/components/ui/skeleton'

const Preview = lazy(async () => ({ default: (await import('../Preview')).Preview }))

interface MeshProps {
  /** The GLB: a print's `preview_glb` file. */
  url: string
  /** The output the print was made of, which frames the mesh by its box; null for a library print. */
  outputId: string | null
  slug: string | null
  /** What the mesh is of, for the viewer's name. */
  label: string
}

/** A print's mesh in the 3D viewer, framed by its output's box when it has an output. */
export function MeshPreview(props: MeshProps) {
  const { outputId } = props
  const output = useAsync(
    async () => (outputId ? await api.getOutput(outputId).catch(() => null) : null),
    [outputId],
  )
  return <MeshFrame {...props} output={output.data ?? null} loading={output.loading} />
}

/** The mesh, given its output as read by the view it is in (#3108: read once). */
export function MeshFrame({
  url,
  outputId,
  slug,
  label,
  output,
  loading,
}: MeshProps & { output: Output | null; loading: boolean }) {
  const unit = useDisplayUnit()
  if (loading) {
    return (
      <div role="status" aria-label="Loading the 3D preview">
        <Skeleton className="aspect-[4/3] w-full rounded-lg" />
      </div>
    )
  }
  const job: Job = {
    id: outputId ?? url,
    slug: slug ?? '',
    status: 'done',
    created_at: output?.created_at ?? '',
    preview_url: url,
    bbox_mm: output?.bbox_mm ?? null,
    colors: output?.colors ?? null,
  }
  return (
    <div
      data-testid="file-mesh"
      role="group"
      aria-label={`3D preview of ${label}`}
      className="aspect-[4/3] w-full overflow-hidden rounded-lg"
    >
      <Suspense fallback={null}>
        <Preview job={job} unit={unit} rendering={false} />
      </Suspense>
    </div>
  )
}
