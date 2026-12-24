import { useCallback, useEffect, useState } from 'react'

/** Whether the browser can lift this video into a window of its own now: only one with a picture. */
function canLift(video: HTMLVideoElement | null): boolean {
  return (
    !!video && document.pictureInPictureEnabled === true && video.readyState >= HTMLMediaElement.HAVE_METADATA
  )
}

/**
 * #11644 — the browser's own picture in picture, which stays over other tabs and apps. It takes a
 * `<video>` alone: no MJPEG, and no zoom, as
 * [the specification](https://www.w3.org/TR/picture-in-picture/) has it. `can` is whether this
 * browser offers it for the video as it is now.
 */
export function useOnTop(video: HTMLVideoElement | null): { can: boolean; on: boolean; toggle: () => void } {
  const [now, setNow] = useState({ can: false, on: false })
  useEffect(() => {
    if (!video) return
    const update = () => {
      const next = { can: canLift(video), on: document.pictureInPictureElement === video }
      setNow((current) => (current.can === next.can && current.on === next.on ? current : next))
    }
    update()
    const events = ['loadedmetadata', 'emptied', 'enterpictureinpicture', 'leavepictureinpicture']
    for (const event of events) video.addEventListener(event, update)
    return () => {
      for (const event of events) video.removeEventListener(event, update)
    }
  }, [video])
  const toggle = useCallback(() => {
    if (!video) return
    if (document.pictureInPictureElement === video) leaveOnTop(video)
    // Refused (a policy, a second click before the first landed): it stays where it is.
    else void video.requestPictureInPicture().catch(() => undefined)
  }, [video])
  return { ...now, toggle }
}

/** Closes the browser's window over this video, if it has one. */
export function leaveOnTop(video: HTMLVideoElement | null): void {
  if (video && document.pictureInPictureElement === video) void document.exitPictureInPicture().catch(() => undefined)
}
