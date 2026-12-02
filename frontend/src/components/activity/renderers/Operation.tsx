import { Link } from 'react-router'
import { api } from '../../../api/client'
import { editPath, modelPath } from '../../../lib/deeplink'
import { Skeleton } from '@/components/ui/skeleton'
import { printPath } from '../../prints/prints'
import { AssetThumb } from './Lineage'
import { Fact } from './PrintFacts'
import type { RendererProps } from './types'
import { subjectOfOperation } from './operations'
import { useRowAsset } from './useRowAsset'

const LINK = 'text-primary underline-offset-4 hover:underline'

function Layout({ image, children }: { image: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="@container">
      <div className="grid items-start gap-4 @lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        {image}
        <dl className="flex flex-col gap-2">{children}</dl>
      </div>
    </div>
  )
}

function Failed({ thing, message }: { thing: string; message: string }) {
  return (
    <p role="alert" className="text-[13px] text-warn">
      Could not load the {thing}: {message}
    </p>
  )
}

function Loading({ what }: { what: string }) {
  return <Skeleton role="status" aria-label={`Loading the ${what}`} className="aspect-square w-full max-w-sm rounded-lg" />
}

function OutputAsset({ id }: { id: string }) {
  const output = useRowAsset(id, api.getOutput)
  const data = output.data ?? undefined
  if (output.error) return <Failed thing="output" message={output.error.message} />
  if (!data) return <Loading what="output" />
  const label = data.name ?? 'output'
  return (
    <Layout
      image={
        data.has_thumbnail ? (
          <AssetThumb src={api.outputThumbnailUrl(data.id, data.thumbnail_version)} alt={`The output ${label}`} to={editPath(data.id)} size="lg" />
        ) : null
      }
    >
      <Fact label="Output">
        <Link to={editPath(data.id)} className={LINK}>
          {label}
        </Link>
      </Fact>
      <Fact label="Model">
        <Link to={modelPath(data.slug)} className={LINK}>
          {data.slug}
        </Link>
      </Fact>
    </Layout>
  )
}

function LibraryAsset({ id }: { id: number }) {
  const file = useRowAsset(String(id), (key) => api.getLibraryFile(Number(key)))
  const data = file.data ?? undefined
  if (file.error) return <Failed thing="library file" message={file.error.message} />
  if (!data) return <Loading what="library file" />
  const to = `/library?details=${data.id}`
  return (
    <Layout
      image={data.has_thumbnail ? <AssetThumb src={api.libraryThumbnailUrl(data.id)} alt={`The library file ${data.filename}`} to={to} size="lg" /> : null}
    >
      <Fact label="File">
        <Link to={to} className={`${LINK} font-mono`}>
          {data.filename}
        </Link>
      </Fact>
      <Fact label="Type">{data.file_type}</Fact>
    </Layout>
  )
}

function ArchiveAsset({ id }: { id: number }) {
  const print = useRowAsset(String(id), (key) => api.getPrint(Number(key)))
  const data = print.data ?? undefined
  if (print.error) return <Failed thing="print" message={print.error.message} />
  if (!data) return <Loading what="print" />
  const picture = data.media.plate_thumbnails[0]?.url ?? data.cover?.url ?? null
  return (
    <Layout image={picture ? <AssetThumb src={picture} alt={`The print #${id}`} to={printPath(id)} size="lg" /> : null}>
      <Fact label="Print">
        <Link to={printPath(id)} className={LINK}>
          Print #{id}
        </Link>
      </Fact>
      {data.output_name && <Fact label="Output">{data.output_name}</Fact>}
    </Layout>
  )
}

function ModelAsset({ slug }: { slug: string }) {
  return (
    <Layout image={<AssetThumb src={api.modelThumbnailUrl({ slug })} alt={`The model ${slug}`} to={modelPath(slug)} size="lg" />}>
      <Fact label="Model">
        <Link to={modelPath(slug)} className={LINK}>
          {slug}
        </Link>
      </Fact>
    </Layout>
  )
}

/**
 * The asset an operation acted on, from the row's subject: its picture, its facts and
 * a link to its page. An order line item has no page of its own, and the Orders list has
 * no filter for one, so it is named only.
 */
export function OperationHero({ row }: RendererProps) {
  const subject = subjectOfOperation(row)
  if (!subject) return null
  switch (subject.type) {
    case 'output':
      return <OutputAsset id={subject.id} />
    case 'library':
      return <LibraryAsset id={subject.id} />
    case 'archive':
      return <ArchiveAsset id={subject.id} />
    case 'model':
      return <ModelAsset slug={subject.slug} />
    case 'order_item':
      return (
        <dl>
          <Fact label="Order">Order line item {subject.id}</Fact>
        </dl>
      )
  }
}
