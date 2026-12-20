import { Suspense, useEffect, useMemo, useState } from 'react'
import { Canvas, useLoader, useThree } from '@react-three/fiber'
import { OrbitControls } from '@react-three/drei'
import * as THREE from 'three'
import { designColorOf, designOpacityOf } from '../../lib/glbColor'
import { applyPartOpacity, recolourParts } from '../../lib/partOpacity'
import { cameraFraming } from '../../lib/previewFrame'
import { PreviewLoader, stopRetries } from '../../lib/previewLoader'
import type { SceneBox } from '../../lib/meshPlace'
import { ErrorBoundary } from '../ErrorBoundary'
import { Button } from '@/components/ui/button'
import { WheelGate } from './WheelGate'

type Props = {
  url: string
  /** Design colour → the chosen spool's colour (`resolvedColors`); unmapped parts keep theirs. */
  colors: Map<string, string>
  /** Layers view: the height, in mm above the plate, the model is cut at; `null` shows it whole. */
  cutAt: number | null
  /** The model's height in mm, once it has loaded: the Layers slider's range. */
  onHeight: (height: number) => void
  background: string
  /**
   * #10230 — boxes on the plate's preview mesh, in its own frame (`placeOnPreview`), drawn
   * over the model so that a place inside or under it still shows; `active` is drawn
   * strongest.
   */
  marks?: { boxes: SceneBox[]; active: number }
}

/**
 * #1723 — the plate as it will print: its preview mesh with each part in the colour of
 * the spool chosen for it, optionally cut at a height to show it building up. The mesh
 * is the model, not the slicer's toolpaths: no infill, supports or speeds.
 */
export function PlateScene({ url, colors, cutAt, onHeight, background, marks }: Props) {
  // A retry still waiting for this URL stops when the scene leaves it, and its failure is
  // dropped from the loader's cache, so a later visit loads afresh (#6968).
  useEffect(
    () => () => {
      if (stopRetries(url)) useLoader.clear(PreviewLoader, url)
    },
    [url],
  )
  return (
    <ErrorBoundary
      resetKey={url}
      onError={() => useLoader.clear(PreviewLoader, url)}
      fallback={(error, retry) => <PreviewFailure url={url} error={error} retry={retry} />}
    >
      <WheelGate>
        <Canvas
          data-testid="plate-scene"
          frameloop="demand"
          gl={{ antialias: true, localClippingEnabled: true }}
          camera={{ position: [210, 170, 230], fov: 35, near: 1, far: 4000 }}
        >
          <color attach="background" args={[background]} />
          <hemisphereLight args={['#dbe6f5', '#1a202b', 1.1]} />
          <directionalLight position={[180, 320, 140]} intensity={2.1} />
          <directionalLight position={[-220, 140, -180]} intensity={0.7} />
          <Suspense fallback={null}>
            <PlateModel url={url} colors={colors} cutAt={cutAt} onHeight={onHeight} marks={marks} />
          </Suspense>
          <OrbitControls makeDefault enablePan minDistance={20} maxDistance={1200} />
        </Canvas>
      </WheelGate>
    </ErrorBoundary>
  )
}

/**
 * The status a failed load answered with, from three's loader error ("fetch for … responded
 * with 422: …", wrapped by `useLoader`), or null when it never got an answer.
 */
function failedStatus(error: Error): number | null {
  const match = /responded with (\d{3})\b/.exec(error.message)
  return match ? Number(match[1]) : null
}

/**
 * #2111 — why the preview failed. A 4xx is the backend refusing this file for good (sliced,
 * damaged, past a read budget): its problem detail says why, and Try again could never
 * succeed, so none is offered. Anything else (a network error, a 5xx) may pass, so it is.
 * The loader keeps no body, so the refusal's detail is read once more here.
 */
export function PreviewFailure({ url, error, retry }: { url: string; error: Error; retry: () => void }) {
  const status = failedStatus(error)
  const refused = status !== null && status >= 400 && status < 500
  const [detail, setDetail] = useState<{ url: string; text: string } | null>(null)
  useEffect(() => {
    if (!refused) return
    let live = true
    fetch(url, { headers: { Accept: 'application/problem+json, application/json' } })
      .then((response) => response.json() as Promise<{ detail?: unknown }>)
      .then(
        (problem) => live && typeof problem.detail === 'string' && setDetail({ url, text: problem.detail }),
        () => undefined,
      )
    return () => {
      live = false
    }
  }, [refused, url])
  const reason = detail?.url === url ? detail.text : null
  return (
    <div role="alert" className="flex items-center gap-3 p-4 text-[13px] text-warn">
      {refused
        ? reason
          ? `The plate's preview cannot be shown: ${reason}`
          : "The plate's preview cannot be shown for this file."
        : "The plate's preview could not be loaded."}
      {!refused && (
        <Button type="button" size="sm" variant="outline" onClick={retry}>
          Try again
        </Button>
      )}
    </div>
  )
}

function PlateModel({ url, colors, cutAt, onHeight, marks }: Omit<Props, 'background'>) {
  const gltf = useLoader(PreviewLoader, url)
  const camera = useThree((state) => state.camera)
  const controls = useThree((state) => state.controls) as { target: THREE.Vector3; update: () => void } | null
  const invalidate = useThree((state) => state.invalidate)
  const aspect = useThree((state) => state.size.width / Math.max(1, state.size.height))

  // A copy, centred on the plate and standing on it, with materials of its own to recolour.
  const { scene, size, top } = useMemo(() => {
    const copy = gltf.scene.clone(true)
    const box = new THREE.Box3().setFromObject(copy)
    const center = box.getCenter(new THREE.Vector3())
    copy.position.set(-center.x, -box.min.y, -center.z)
    copy.traverse((node) => {
      const mesh = node as THREE.Mesh
      if (!mesh.isMesh) return
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      const opacity = designOpacityOf(mesh)
      const owned = materials.map((material) => {
        const own = material.clone() as THREE.MeshStandardMaterial
        own.userData.designColor = designColorOf(mesh, own)
        own.userData.designOpacity = opacity
        // A translucent filament's part draws see-through, as in the Customize preview
        // and the covers: its front faces only, one layer over what is behind it. So
        // the Layers view's cut (`cutAt`) shows no inner wall of such a part, where an
        // opaque part's `DoubleSide` does. That is on purpose: back faces would blend
        // in as a second layer and draw it more opaque than the preview (#6289 review).
        applyPartOpacity(mesh, own, opacity)
        return own
      })
      mesh.material = Array.isArray(mesh.material) ? owned : owned[0]!
    })
    // Y-up: x wide, y tall, z deep. The framing reads (wide, deep, tall).
    const extent = box.getSize(new THREE.Vector3())
    return { scene: copy, size: [extent.x, extent.z, extent.y] as [number, number, number], top: box.max.y }
  }, [gltf])

  useEffect(() => onHeight(size[2]), [onHeight, size])

  // The copies' materials are this component's own: free them with it.
  useEffect(
    () => () =>
      scene.traverse((node) => {
        const mesh = node as THREE.Mesh
        if (!mesh.isMesh) return
        for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) material.dispose()
      }),
    [scene],
  )

  useEffect(() => {
    recolourParts(scene, colors)
    invalidate()
  }, [scene, colors, invalidate])

  useEffect(() => {
    // Clipping keeps what is below the plane: everything under `cutAt` stays drawn.
    const plane = cutAt === null ? null : new THREE.Plane(new THREE.Vector3(0, -1, 0), cutAt)
    scene.traverse((node) => {
      const mesh = node as THREE.Mesh
      if (!mesh.isMesh) return
      for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        material.clippingPlanes = plane ? [plane] : []
      }
    })
    invalidate()
  }, [scene, cutAt, invalidate])

  useEffect(() => {
    if (!controls) return
    const { target, distance } = cameraFraming(size)
    // The framing is for a landscape view; a portrait one (a phone) needs to stand back
    // as far as it is narrow, or the model's sides are cut off.
    const back = distance / Math.min(1, aspect)
    camera.position.copy(new THREE.Vector3(0.78, 0.62, 0.86).normalize().multiplyScalar(back))
    controls.target.set(...target)
    camera.lookAt(controls.target)
    controls.update()
    invalidate()
  }, [size, aspect, camera, controls, invalidate])

  return (
    <>
      <primitive object={scene} />
      {marks && (
        // The marks are in the mesh's own frame: they move with the copy.
        <group position={scene.position}>
          {marks.boxes.map((box, index) => (
            <PlaceMark key={index} box={box} active={index === marks.active} top={top} />
          ))}
        </group>
      )}
    </>
  )
}

/** The marks' colour: the viewer's outline amber, apart from any filament's. */
const MARK_COLOUR = '#f2a93b'
/** A place smaller than this, in mm, is drawn this size, so it can be seen. */
const MARK_MIN = 2

/**
 * One place, in the mesh's frame (`top` is the mesh's highest point): its box's edges,
 * drawn over the model (no depth test), and for the active one a translucent fill and a
 * line up from it past the model's top, so a place under the model can be found from any
 * side.
 */
function PlaceMark({ box, active, top }: { box: SceneBox; active: boolean; top: number }) {
  const shape = useMemo(() => {
    const [w, h, d] = box.size.map((side) => Math.max(side, MARK_MIN)) as [number, number, number]
    return new THREE.BoxGeometry(w, h, d)
  }, [box])
  const pin = useMemo(() => {
    const [x, y, z] = box.centre
    return new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(x, y, z), new THREE.Vector3(x, top + 10, z)])
  }, [box, top])
  useEffect(
    () => () => {
      shape.dispose()
      pin.dispose()
    },
    [shape, pin],
  )
  return (
    <group name={active ? 'place-mark:active' : 'place-mark'}>
      <lineSegments position={box.centre} renderOrder={2}>
        <edgesGeometry args={[shape]} attach="geometry" />
        <lineBasicMaterial
          color={MARK_COLOUR}
          transparent
          opacity={active ? 1 : 0.4}
          depthTest={false}
          attach="material"
        />
      </lineSegments>
      {active && (
        <>
          <mesh geometry={shape} position={box.centre} renderOrder={1}>
            <meshBasicMaterial color={MARK_COLOUR} transparent opacity={0.25} depthTest={false} depthWrite={false} />
          </mesh>
          <lineSegments geometry={pin} renderOrder={2}>
            <lineBasicMaterial color={MARK_COLOUR} transparent opacity={0.8} depthTest={false} />
          </lineSegments>
        </>
      )}
    </group>
  )
}
