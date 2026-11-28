import { vi } from 'vitest'

/**
 * A stand-in for the Shape Detection API's `BarcodeDetector` and a camera that gives a stream
 * (jsdom has neither): every frame reads `rawValue`. `restore` takes both away again.
 */
export function installCamera(rawValue: string) {
  const stop = vi.fn()
  const stream = { getTracks: () => [{ stop }] }
  const before = navigator.mediaDevices
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn(() => Promise.resolve(stream)) }, configurable: true })
  ;(window as unknown as { BarcodeDetector: unknown }).BarcodeDetector = class {
    static getSupportedFormats() {
      return Promise.resolve(['qr_code'])
    }
    detect() {
      return Promise.resolve([{ rawValue, format: 'qr_code' }])
    }
  }
  return {
    stop,
    restore() {
      delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector
      Object.defineProperty(navigator, 'mediaDevices', { value: before, configurable: true })
    },
  }
}
