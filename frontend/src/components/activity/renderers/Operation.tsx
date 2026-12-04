import { Link } from 'react-router'
import { api } from '../../../api/client'
import { editPath, modelPath } from '../../../lib/deeplink'
import { printPath } from '../../prints/prints'
import { AssetThumb } from './Lineage'
import { Failed, Fact, HeroLayout as Layout, Loading } from './parts'
import type { RendererProps } from './types'
import { orderOfOperation, subjectOfOperation, type OrderRef } from './operations'
import { libraryFilePath } from './prints'
import { useRowAsset } from './useRowAsset'

const LINK = 'text-primary underline-offset-4 hover:underline'

function OutputAsset({ id, kind }: { id: string; kind: string }) {
  const output = useRowAsset(id, api.getOutput)
  const data = output.data ?? undefined
  if (output.error) return <Failed thing="output" message={output.error.message} />
  if (!data) return <Loading what="output" />
  const label = data.name ?? 'output'
  return (
    <Layout
      image={
        data.has_thumbnail ? (
          <AssetThumb src={api.outputThumbnailUrl(data.id, data.thumbnail_version)} alt={`The output ${label}`} to={editPath(data.id)} size="lg" kind={kind} />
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

function LibraryAsset({ id, kind }: { id: number; kind: string }) {
  const file = useRowAsset(String(id), (key) => api.getLibraryFile(Number(key)))
  const data = file.data ?? undefined
  if (file.error) return <Failed thing="library file" message={file.error.message} />
  if (!data) return <Loading what="library file" />
  const to = libraryFilePath(data.id)
  return (
    <Layout
      image={data.has_thumbnail ? <AssetThumb src={api.libraryThumbnailUrl(data.id)} alt={`The library file ${data.filename}`} to={to} size="lg" kind={kind} /> : null}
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

function ArchiveAsset({ id, kind }: { id: number; kind: string }) {
  const print = useRowAsset(String(id), (key) => api.getPrint(Number(key)))
  const data = print.data ?? undefined
  if (print.error) return <Failed thing="print" message={print.error.message} />
  if (!data) return <Loading what="print" />
  const picture = data.media.plate_thumbnails[0]?.url ?? data.cover?.url ?? null
  return (
    <Layout image={picture ? <AssetThumb src={picture} alt={`The print #${id}`} to={printPath(id)} size="lg" kind={kind} /> : null}>
      <Fact label="Print">
        <Link to={printPath(id)} className={LINK}>
          Print #{id}
        </Link>
      </Fact>
      {data.output_name && <Fact label="Output">{data.output_name}</Fact>}
    </Layout>
  )
}

function ModelAsset({ slug, kind }: { slug: string; kind: string }) {
  return (
    <Layout image={<AssetThumb src={api.modelThumbnailUrl({ slug })} alt={`The model ${slug}`} to={modelPath(slug)} size="lg" kind={kind} />}>
      <Fact label="Model">
        <Link to={modelPath(slug)} className={LINK}>
          {slug}
        </Link>
      </Fact>
    </Layout>
  )
}

/** The order and its line item, each a link to the order page (the item opens its row there). */
function OrderAsset({ order }: { order: OrderRef }) {
  const orderPath = `/orders/${encodeURIComponent(order.orderId)}`
  return (
    <Layout image={null}>
      <Fact label="Order">
        <Link to={orderPath} className={LINK}>
          {order.orderId}
        </Link>
      </Fact>
      {order.itemId && (
        <Fact label="Line item">
          <Link to={`${orderPath}?item=${encodeURIComponent(order.itemId)}`} className={LINK}>
            {order.itemId}
          </Link>
        </Fact>
      )}
    </Layout>
  )
}

/**
 * The asset an operation acted on: its picture, its facts and a link to its page. An
 * order and its line item come from the request's ids on the row (`orderOfOperation`);
 * anything else from the row's subject. A line item of a row with no order id (one
 * written before #9488) is named only.
 */
export function OperationHero({ row }: RendererProps) {
  const subject = subjectOfOperation(row)
  const order = orderOfOperation(row)
  if (order && (!subject || subject.type === 'order_item')) return <OrderAsset order={order} />
  if (!subject) return null
  switch (subject.type) {
    case 'output':
      return <OutputAsset id={subject.id} kind={row.kind} />
    case 'library':
      return <LibraryAsset id={subject.id} kind={row.kind} />
    case 'archive':
      return <ArchiveAsset id={subject.id} kind={row.kind} />
    case 'model':
      return <ModelAsset slug={subject.slug} kind={row.kind} />
    case 'order_item':
      return (
        <Layout image={null}>
          <Fact label="Line item">{subject.id}</Fact>
        </Layout>
      )
  }
}
