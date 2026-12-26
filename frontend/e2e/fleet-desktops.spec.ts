import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'

test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack has no desktop service')

// #11899 — a remote desktop on a touch screen with no mouse and no keyboard, as the car's is.
test.describe('in a Tesla', () => {
  test.use({
    hasTouch: true,
    viewport: { width: 1180, height: 919 },
    userAgent: 'Mozilla/5.0 (X11; GNU/Linux) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0 Safari/537.36 Tesla/2025.20',
  })

  test('a typed host opens as a picture that fits, and taps stay on it', async ({ page }) => {
    await page.goto('/fleet')
    await page.getByRole('link', { name: 'Remote desktops' }).tap()
    await page.getByRole('button', { name: 'Turn on' }).tap()
    // The fleet's machines are there from the start.
    await expect(page.getByRole('button', { name: 'Connect to newoldboy' })).toBeVisible()
    const form = page.getByRole('form', { name: 'New connection' })
    await form.getByLabel('Host').fill('192.0.2.7')
    await form.getByLabel('Password').fill('hunter2')
    await form.getByRole('button', { name: 'Connect', exact: true }).tap()

    await expect(page).toHaveURL(/\/fleet\/desktops\/0-desktop\d+$/)
    const stage = page.getByTestId('desktop-stage')
    const picture = stage.locator('img[data-showing=true]')
    await expect(picture).toBeVisible()
    await expect(page.getByText('Waiting for the picture')).toBeHidden()
    // No <video>, which the car blocks while it is in Drive.
    await expect(page.locator('video')).toHaveCount(0)
    // The whole desktop shows, and the page does not scroll.
    const [outer, inner] = [(await stage.boundingBox())!, (await picture.boundingBox())!]
    expect(inner.width).toBeLessThanOrEqual(outer.width + 1)
    expect(inner.height).toBeLessThanOrEqual(outer.height + 1)
    expect(Math.max(inner.width / outer.width, inner.height / outer.height)).toBeGreaterThan(0.98)
    expect(await page.evaluate('document.documentElement.scrollHeight - innerHeight')).toBeLessThanOrEqual(0)

    // Larger, the picture is wider than the stage; the keys a touch screen lacks are there from the start.
    await page.getByRole('button', { name: 'Larger' }).tap()
    await expect.poll(async () => (await picture.boundingBox())!.width).toBeGreaterThan(outer.width)
    await page.getByRole('textbox', { name: 'Type on the desktop' }).tap()
    await stage.tap({ position: { x: 200, y: 200 } })
    // A tap on the picture leaves the on-screen keyboard open.
    await expect(page.getByRole('textbox', { name: 'Type on the desktop' })).toBeFocused()

    await page.getByRole('button', { name: 'Disconnect' }).tap()
    await expect(page.getByRole('heading', { name: 'Remote desktops' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Connect to 192.0.2.7' })).toBeVisible()
  })
})

// The picture is a multipart stream in an <img>. A browser shows a part once the boundary after it has
// come, so the desktop service (tools/go/fleetdesktop/server.go) sends that boundary with the frame. This
// holds the browser to it: the newest frame shows while the stream then stands still.
test('an <img> shows the last frame of a stream that stands still', async ({ page }) => {
  const streams: ServerResponse[] = []
  const boundary = 'scadbuddyframe'
  const server = createServer((request, response) => {
    if (request.url !== '/picture') {
      response.writeHead(200, { 'Content-Type': 'text/html' }).end('<img id="p" src="/picture">')
      return
    }
    response.writeHead(200, { 'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}`, 'Cache-Control': 'no-store' })
    response.write(`--${boundary}\r\n`)
    streams.push(response)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    // A frame of one colour, drawn by the browser itself.
    const frame = async (colour: string) =>
      Buffer.from(
        String(
          await page.evaluate(`(() => {
            const canvas = document.createElement('canvas')
            canvas.width = canvas.height = 16
            const pen = canvas.getContext('2d')
            pen.fillStyle = '${colour}'
            pen.fillRect(0, 0, 16, 16)
            return canvas.toDataURL('image/jpeg', 1).split(',')[1]
          })()`),
        ),
        'base64',
      )
    const [red, blue] = [await frame('rgb(255,0,0)'), await frame('rgb(0,0,255)')]
    const send = (jpeg: Buffer) => {
      const stream = streams.at(-1)!
      stream.write(`Content-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`)
      stream.write(jpeg)
      stream.write(`\r\n--${boundary}\r\n`)
    }
    const colour = () =>
      page.evaluate(`(() => {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 1
        const pen = canvas.getContext('2d')
        pen.drawImage(document.querySelector('#p'), 0, 0, 1, 1)
        const [r, , b] = pen.getImageData(0, 0, 1, 1).data
        return r > 200 && b < 50 ? 'red' : b > 200 && r < 50 ? 'blue' : 'none'
      })()`)

    // The stream never ends, so neither does the page's load.
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { waitUntil: 'commit' })
    await expect.poll(() => streams.length).toBe(1)
    send(red)
    await expect.poll(colour).toBe('red')
    send(blue)
    await expect.poll(colour).toBe('blue')
  } finally {
    for (const stream of streams) stream.destroy()
    server.close()
  }
})
