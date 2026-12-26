/**
 * What `file` holds when it is gzip, else `file` itself: a server that knows a `.gz` name
 * (`vite preview`) sends it with `Content-Encoding: gzip`, and the browser has then
 * unpacked it already.
 */
export async function gunzipped(file: ArrayBuffer): Promise<ArrayBuffer> {
  const [first, second] = new Uint8Array(file, 0, Math.min(2, file.byteLength))
  if (first !== 0x1f || second !== 0x8b) return file
  return new Response(new Response(file).body!.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
}

/** The file at `url`, unpacked. A page shows the error's text when it cannot be had. */
export async function download(url: string): Promise<ArrayBuffer> {
  const answer = await fetch(url)
  if (!answer.ok) throw new Error(`the Gooey pages answered ${answer.status}`)
  return gunzipped(await answer.arrayBuffer())
}
