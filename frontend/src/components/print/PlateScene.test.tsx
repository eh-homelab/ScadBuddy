import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import * as THREE from 'three'
import { describe, expect, it, vi } from 'vitest'
import { previewOpacity } from '../../lib/rgba'
import { server } from '../../mocks/server'
import { PlateScene, PreviewFailure } from './PlateScene'

// jsdom has no WebGL: the Canvas mounts its children into the DOM, and the loader answers
// the mesh a test puts in `loaded`.
const loaded = vi.hoisted(() => ({ scene: null as unknown }))
vi.mock('@react-three/fiber', () => ({
  Canvas: ({ children }: { children: React.ReactNode }) => <div data-testid="plate-scene">{children}</div>,
  useLoader: Object.assign(() => ({ scene: loaded.scene }), { clear: () => {} }),
  useThree: (select: (state: unknown) => unknown) =>
    select({ camera: new THREE.PerspectiveCamera(), controls: null, invalidate: () => {}, size: { width: 4, height: 3 } }),
}))
vi.mock('@react-three/drei', () => ({ OrbitControls: () => null }))

// #2111 — the error fallback of the 3D preview. Errors are shaped as useLoader wraps
// three's FileLoader HttpError.
const URL = '/api/v1/print/library/7/preview.glb?plate=1'
const loaderError = (status: number, text: string) =>
  new Error(`Could not load ${URL}: fetch for "http://localhost${URL}" responded with ${status}: ${text}`)

describe('PlateScene · PreviewFailure (#2111)', () => {
  it("shows the backend's reason for a refusal, and no Try again", async () => {
    server.use(
      http.get('/api/v1/print/library/7/preview.glb', () =>
        HttpResponse.json(
          { title: 'Unprocessable Content', status: 422, detail: 'lid.gcode.3mf: it is sliced already, so ScadBuddy cannot read its mesh' },
          { status: 422 },
        ),
      ),
    )
    render(<PreviewFailure url={URL} error={loaderError(422, 'Unprocessable Content')} retry={vi.fn()} />)
    expect(
      await screen.findByText(
        "The plate's preview cannot be shown: lid.gcode.3mf: it is sliced already, so ScadBuddy cannot read its mesh",
      ),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('offers Try again for a failure that may pass', () => {
    const retry = vi.fn()
    render(<PreviewFailure url={URL} error={loaderError(503, 'Service Unavailable')} retry={retry} />)
    expect(screen.getByRole('alert')).toHaveTextContent("The plate's preview could not be loaded.")
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(retry).toHaveBeenCalled()
  })

  it('offers Try again when the request got no answer at all', () => {
    render(<PreviewFailure url={URL} error={new Error(`Could not load ${URL}: Failed to fetch`)} retry={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })
})

describe('PlateScene colours (#9793)', () => {
  it('draws a part see-through when its slot is printed in a translucent filament', async () => {
    // The three.js tags are not HTML: React says so, and it is not the point here.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const part = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial())
    part.userData.scadbuddy_colour = '#E8532F'
    const copy = new THREE.Group().add(part)
    loaded.scene = { clone: () => copy }

    render(
      <PlateScene
        url="/api/v1/outputs/x/preview.glb"
        colors={new Map([['#E8532F', '#00FF0080']])}
        cutAt={null}
        onHeight={() => undefined}
        background="#000000"
      />,
    )

    await waitFor(() => expect((part.material as THREE.MeshStandardMaterial).transparent).toBe(true))
    const material = part.material as THREE.MeshStandardMaterial
    expect(material.opacity).toBeCloseTo(previewOpacity('#00FF0080'))
    expect(material.opacity).toBeLessThan(1)
    expect(`#${material.color.getHexString(THREE.LinearSRGBColorSpace)}`.toUpperCase()).toBe('#00FF00')
  })
})
