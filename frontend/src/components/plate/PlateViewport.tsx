import { Suspense, useEffect, useMemo, useRef, useState, type MutableRefObject, type PointerEvent as ReactPointerEvent } from 'react'
import { Canvas, useLoader, useThree, type ThreeEvent } from '@react-three/fiber'
import { Html, OrbitControls } from '@react-three/drei'
import { Settings2Icon } from 'lucide-react'
import * as THREE from 'three'
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js'
import { plateMeshUrl, type PlateDocument } from '../../api/plateDocument'
import { cameraFraming } from '../../lib/previewFrame'
import { ErrorBoundary } from '../ErrorBoundary'
import { WheelGate } from '../print/WheelGate'
import { Button } from '@/components/ui/button'
import { hasSettings, objectsInBox, partMatrix, slotColour, type ScreenBox, type ScreenPoint, type ShownObject } from './plateModel'
import type { PickOptions, SelectionMode } from './useSelection'

export interface PlateViewportProps {
  doc: PlateDocument
  objects: ShownObject[]
  selected: ReadonlySet<string>
  mode: SelectionMode
  onPick: (objectId: string, pick: PickOptions) => void
  onBox: (objectIds: string[], pick: PickOptions) => void
  onMiss: () => void
  background: string
}

/** A pointer that moved further than this between press and release dragged; it did not click. */
const CLICK_SLOP_PX = 4

/** The theme's primary colour, which the object list marks a selection with; a selected part glows in it. */
function selectedGlow(): string {
  const primary = getComputedStyle(document.documentElement).getPropertyValue('--primary').trim()
  return /^#[0-9a-f]{6}$/i.test(primary) ? primary : '#9b5d04'
}

type Project = () => Map<string, ScreenPoint>

/**
 * #6277 — the plate drawn from its document: each part's mesh blob
 * (`GET /plate-meshes/{name}`, a one-object 3MF) placed by its object's transform and its
 * own, in its slot's colour. A click picks the object and the part under the pointer; Shift
 * with a drag draws a box over objects (a plain drag turns the view). Selected parts glow.
 */
export function PlateViewport(props: PlateViewportProps) {
  const urls = useMemo(() => [...new Set(props.objects.flatMap((o) => o.parts.map((p) => plateMeshUrl(p.mesh))))], [props.objects])
  const projectRef = useRef<Project | null>(null)
  const pressed = useRef<ScreenPoint | null>(null)
  const [box, setBox] = useState<ScreenBox | null>(null)
  const [shiftHeld, setShiftHeld] = useState(false)

  // While Shift is held, a drag draws the box: the controls must not take it as a pan.
  useEffect(() => {
    const read = (event: KeyboardEvent) => setShiftHeld(event.shiftKey)
    const drop = () => setShiftHeld(false)
    window.addEventListener('keydown', read)
    window.addEventListener('keyup', read)
    window.addEventListener('blur', drop)
    return () => {
      window.removeEventListener('keydown', read)
      window.removeEventListener('keyup', read)
      window.removeEventListener('blur', drop)
    }
  }, [])

  const local = (event: ReactPointerEvent<HTMLDivElement>): ScreenPoint => {
    const rect = event.currentTarget.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const at = local(event)
    pressed.current = at
    if (event.shiftKey && event.button === 0) {
      // Captured, so a release outside the viewport still ends the box.
      event.currentTarget.setPointerCapture(event.pointerId)
      setBox({ from: at, to: at })
    }
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (box) setBox({ from: box.from, to: local(event) })
  }
  const onPointerCancel = () => setBox(null)
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!box) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    setBox(null)
    const wide = Math.abs(box.to.x - box.from.x) > CLICK_SLOP_PX || Math.abs(box.to.y - box.from.y) > CLICK_SLOP_PX
    if (wide && projectRef.current) props.onBox(objectsInBox(projectRef.current(), box), { shift: true })
  }

  return (
    <div
      className="relative size-full touch-none select-none"
      data-testid="plate-viewport"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
    >
      <ErrorBoundary
        resetKey={urls.join(' ')}
        onError={() => urls.forEach((url) => useLoader.clear(ThreeMFLoader, url))}
        fallback={(_error, retry) => (
          <div role="alert" className="flex items-center gap-3 p-4 text-[13px] text-warn">
            The plate could not be drawn.
            <Button type="button" size="sm" variant="outline" onClick={retry}>
              Try again
            </Button>
          </div>
        )}
      >
        <WheelGate>
          <Canvas
            frameloop="demand"
            gl={{ antialias: true }}
            camera={{ position: [210, 170, 230], fov: 35, near: 1, far: 4000 }}
            onPointerMissed={(event) => {
              const start = pressed.current
              const still = start && Math.hypot(event.offsetX - start.x, event.offsetY - start.y) <= CLICK_SLOP_PX
              if (still && !event.shiftKey) props.onMiss()
            }}
          >
            <color attach="background" args={[props.background]} />
            <hemisphereLight args={['#dbe6f5', '#1a202b', 1.1]} />
            <directionalLight position={[180, 320, 140]} intensity={2.1} />
            <directionalLight position={[-220, 140, -180]} intensity={0.7} />
            <Suspense fallback={null}>
              <PlateMeshes {...props} urls={urls} projectRef={projectRef} />
            </Suspense>
            <OrbitControls makeDefault enabled={!shiftHeld} enablePan minDistance={20} maxDistance={1200} />
          </Canvas>
        </WheelGate>
      </ErrorBoundary>
      {box && (
        <div
          aria-hidden
          className="pointer-events-none absolute border border-primary bg-primary/10"
          style={{
            left: Math.min(box.from.x, box.to.x),
            top: Math.min(box.from.y, box.to.y),
            width: Math.abs(box.to.x - box.from.x),
            height: Math.abs(box.to.y - box.from.y),
          }}
        />
      )}
    </div>
  )
}

/** The first mesh's geometry in a loaded mesh blob. */
function geometryOf(group: THREE.Group): THREE.BufferGeometry {
  let found: THREE.BufferGeometry | null = null
  group.traverse((node) => {
    const mesh = node as THREE.Mesh
    if (!found && mesh.isMesh) found = mesh.geometry
  })
  if (!found) throw new Error('A plate mesh holds no mesh.')
  return found
}

function PlateMeshes({
  doc,
  objects,
  selected,
  mode,
  onPick,
  urls,
  projectRef,
}: PlateViewportProps & { urls: string[]; projectRef: MutableRefObject<Project | null> }) {
  const loaded = useLoader(ThreeMFLoader, urls)
  const camera = useThree((state) => state.camera)
  const controls = useThree((state) => state.controls) as { target: THREE.Vector3; update: () => void } | null
  const invalidate = useThree((state) => state.invalidate)
  const size = useThree((state) => state.size)

  // Each part's geometry and its matrix on the plate; the plate's bounds, Z up as the 3MF has it.
  const { placed, bounds } = useMemo(() => {
    const byUrl = new Map(urls.map((url, n) => [url, geometryOf(loaded[n]!)]))
    const all = new THREE.Box3()
    const placed = objects.map(({ object, parts }) => {
      const box = new THREE.Box3()
      const meshes = parts.map((part) => {
        const geometry = byUrl.get(plateMeshUrl(part.mesh))!
        geometry.computeBoundingBox()
        const matrix = partMatrix(object, part)
        box.union(geometry.boundingBox!.clone().applyMatrix4(matrix))
        return { part, geometry, matrix }
      })
      all.union(box)
      return { object, meshes, box }
    })
    return { placed, bounds: all }
  }, [loaded, objects, urls])

  const extent = bounds.isEmpty() ? new THREE.Vector3(1, 1, 1) : bounds.getSize(new THREE.Vector3())
  const centre = bounds.isEmpty() ? new THREE.Vector3() : bounds.getCenter(new THREE.Vector3())
  // Centred on the plate's middle and standing on it, then turned Z up to three's Y up.
  const offset: [number, number, number] = [-centre.x, -centre.y, bounds.isEmpty() ? 0 : -bounds.min.z]
  const root = useRef<THREE.Group>(null)
  const glowColour = useMemo(() => selectedGlow(), [])

  useEffect(() => {
    if (!controls) return
    const { target, distance } = cameraFraming([extent.x, extent.y, extent.z])
    const back = distance / Math.min(1, size.width / Math.max(1, size.height))
    camera.position.copy(new THREE.Vector3(0.78, 0.62, 0.86).normalize().multiplyScalar(back))
    controls.target.set(...target)
    camera.lookAt(controls.target)
    controls.update()
    invalidate()
  }, [extent.x, extent.y, extent.z, size.width, size.height, camera, controls, invalidate])

  useEffect(() => {
    projectRef.current = () => {
      const out = new Map<string, ScreenPoint>()
      const world = root.current?.matrixWorld
      if (!world) return out
      for (const { object, box } of placed) {
        const p = box.getCenter(new THREE.Vector3()).applyMatrix4(world).project(camera)
        out.set(object.id, { x: ((p.x + 1) / 2) * size.width, y: ((1 - p.y) / 2) * size.height })
      }
      return out
    }
    return () => {
      projectRef.current = null
    }
  }, [placed, camera, size.width, size.height, projectRef])

  useEffect(() => invalidate(), [selected, invalidate])

  return (
    <group rotation-x={-Math.PI / 2}>
      <group ref={root} position={offset}>
        {placed.map(({ object, meshes, box }) => {
          const objectOn = mode === 'object' && selected.has(object.id)
          return (
            <group key={object.id}>
              {meshes.map(({ part, geometry, matrix }) => (
                <PartMesh
                  key={part.id}
                  geometry={geometry}
                  matrix={matrix}
                  colour={slotColour(doc, part.slot)}
                  ghost={part.volume_type !== 'part'}
                  glow={objectOn || (mode === 'part' && selected.has(part.id)) ? glowColour : null}
                  onClick={(event) => {
                    if (event.delta > CLICK_SLOP_PX) return
                    event.stopPropagation()
                    onPick(object.id, { partId: part.id, shift: event.shiftKey, alt: event.altKey })
                  }}
                />
              ))}
              {(hasSettings(object) || meshes.some(({ part }) => hasSettings(part))) && (
                <Html position={[(box.min.x + box.max.x) / 2, (box.min.y + box.max.y) / 2, box.max.z]} center>
                  <span
                    className="pointer-events-none grid size-5 place-items-center rounded-full bg-background/90 text-foreground shadow"
                    title={`${object.name} has its own settings`}
                  >
                    <Settings2Icon className="size-3" />
                  </span>
                </Html>
              )}
            </group>
          )
        })}
      </group>
    </group>
  )
}

function PartMesh({
  geometry,
  matrix,
  colour,
  ghost,
  glow,
  onClick,
}: {
  geometry: THREE.BufferGeometry
  matrix: THREE.Matrix4
  colour: string
  ghost: boolean
  /** The colour a selected part glows in; null when it is not selected. */
  glow: string | null
  onClick: (event: ThreeEvent<MouseEvent>) => void
}) {
  return (
    <mesh geometry={geometry} matrix={matrix} matrixAutoUpdate={false} onClick={onClick}>
      <meshStandardMaterial
        color={colour}
        roughness={0.55}
        metalness={0.05}
        transparent={ghost}
        opacity={ghost ? 0.3 : 1}
        depthWrite={!ghost}
        side={THREE.DoubleSide}
        emissive={glow ?? '#000000'}
        emissiveIntensity={glow ? 0.7 : 0}
      />
    </mesh>
  )
}
