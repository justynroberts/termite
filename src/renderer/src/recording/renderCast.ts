import { Terminal, type ITheme } from '@xterm/xterm'
import { CanvasAddon } from '@xterm/addon-canvas'
import type { RecordingEntry } from '../../../shared/types'

/**
 * Replays a recorded cast file into an offscreen xterm and encodes what it
 * draws into a video, entirely in-process: canvas.captureStream + MediaRecorder,
 * no ffmpeg. MP4/H.264 is preferred (plays inline in Slack/Teams/browsers);
 * WebM is the fallback where the platform encoder refuses MP4.
 *
 * Idle-skip: any silence in the original session longer than IDLE_CAP seconds
 * is compressed to IDLE_CAP, so an hour of quiet work renders as a short,
 * watchable clip. Playback (and therefore encoding) happens on this compressed
 * timeline — the render takes as long as the clip it produces.
 */

const IDLE_CAP_S = 2
/** breathing room after the last byte so the final frame is actually seen */
const TAIL_S = 0.8

interface CastEvent {
  /** adjusted (idle-skipped, speed-divided) time in seconds */
  at: number
  kind: 'o' | 'r'
  data: string
}

export interface RenderVideoOptions {
  speed?: number
  fontFamily: string
  fontSize: number
  theme: ITheme
  onProgress?: (fraction: number) => void
  signal?: AbortSignal
}

let busy = false
/** Only one render at a time — each one owns a MediaRecorder and a canvas loop. */
export function isRenderBusy(): boolean {
  return busy
}

function pickMime(): { mime: string; ext: 'mp4' | 'webm' } {
  const candidates: Array<{ mime: string; ext: 'mp4' | 'webm' }> = [
    { mime: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' },
    { mime: 'video/mp4', ext: 'mp4' },
    { mime: 'video/webm;codecs=vp9', ext: 'webm' },
    { mime: 'video/webm', ext: 'webm' }
  ]
  for (const c of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(c.mime)) return c
    } catch {
      /* keep probing */
    }
  }
  throw new Error('No supported video encoder (MediaRecorder)')
}

function parseCast(text: string, speed: number): { cols: number; rows: number; events: CastEvent[]; duration: number } {
  const lines = text.split('\n').filter((l) => l.trim())
  if (!lines.length) throw new Error('Recording file is empty')
  const header = JSON.parse(lines[0]) as { width?: number; height?: number }
  const cols = Math.max(2, header.width ?? 80)
  const rows = Math.max(2, header.height ?? 24)
  const events: CastEvent[] = []
  let prevOriginal = 0
  let adjusted = 0
  for (let i = 1; i < lines.length; i++) {
    let parsed: unknown
    try {
      parsed = JSON.parse(lines[i])
    } catch {
      continue // a crash can truncate the final line — render what's intact
    }
    if (!Array.isArray(parsed) || parsed.length < 3) continue
    const [t, kind, data] = parsed as [number, string, string]
    if (typeof t !== 'number' || typeof data !== 'string') continue
    if (kind !== 'o' && kind !== 'r') continue
    const gap = Math.max(0, t - prevOriginal)
    prevOriginal = t
    adjusted += Math.min(gap, IDLE_CAP_S) / speed
    events.push({ at: adjusted, kind, data })
  }
  const duration = (events.length ? events[events.length - 1].at : 0.2) + TAIL_S
  return { cols, rows, events, duration }
}

export async function renderRecordingToVideo(recId: string, opts: RenderVideoOptions): Promise<RecordingEntry> {
  if (busy) throw new Error('Another recording is already rendering')
  busy = true
  const container = document.createElement('div')
  let term: Terminal | null = null
  let timer: number | undefined
  try {
    const castText = await window.termite.recordings.readCast(recId)
    const speed = Math.max(0.25, opts.speed ?? 1)
    const { cols, rows, events, duration } = parseCast(castText, speed)
    const { mime, ext } = pickMime()

    // Invisible but attached AND intersecting the viewport: xterm's render
    // service pauses painting entirely for elements with zero viewport
    // intersection (an off-screen park at left:-10000px records a blank
    // video), so the terminal sits at 0,0 with opacity 0 instead.
    container.style.cssText = 'position:fixed;left:0;top:0;opacity:0;pointer-events:none;z-index:-1;'
    document.body.appendChild(container)
    await document.fonts.ready

    term = new Terminal({
      cols,
      rows,
      fontFamily: opts.fontFamily,
      fontSize: opts.fontSize,
      theme: opts.theme,
      cursorBlink: false,
      scrollback: 0,
      allowProposedApi: true,
      customGlyphs: true
    })
    term.open(container)
    term.loadAddon(new CanvasAddon())

    // The canvas addon draws in layers (text, cursor, …). The video records a
    // single composite canvas that the layers are copied onto each frame — that
    // also makes mid-recording resizes safe, since the composite never changes
    // size; a resized terminal is scaled to fit instead.
    const layers = (): HTMLCanvasElement[] => Array.from(container.querySelectorAll('canvas'))
    const first = layers()
    if (!first.length) throw new Error('Terminal canvas renderer unavailable')
    const srcW = Math.max(...first.map((c) => c.width))
    const srcH = Math.max(...first.map((c) => c.height))
    const composite = document.createElement('canvas')
    // H.264 wants even dimensions
    composite.width = srcW + (srcW % 2)
    composite.height = srcH + (srcH % 2)
    const ctx = composite.getContext('2d')
    if (!ctx) throw new Error('Canvas 2D unavailable')
    const background = typeof opts.theme.background === 'string' ? opts.theme.background : '#0d1117'

    const stream = composite.captureStream(30)
    const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 4_000_000 })
    const chunks: Blob[] = []
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data)
    }
    const stopped = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve()
    })

    const drawFrame = (): void => {
      ctx.fillStyle = background
      ctx.fillRect(0, 0, composite.width, composite.height)
      for (const layer of layers()) {
        if (!layer.width || !layer.height) continue
        // scale-to-fit, preserving aspect — only differs from 1:1 after a resize
        const scale = Math.min(composite.width / layer.width, composite.height / layer.height, 1)
        ctx.drawImage(layer, 0, 0, layer.width * scale, layer.height * scale)
      }
    }

    recorder.start(1000)
    const started = performance.now()
    let next = 0

    await new Promise<void>((resolve, reject) => {
      // setInterval at ~30fps rather than rAF: the encode must keep marching
      // even while the window is busy elsewhere or minimised.
      timer = window.setInterval(() => {
        try {
          if (opts.signal?.aborted) {
            reject(new DOMException('Render cancelled', 'AbortError'))
            return
          }
          const elapsed = (performance.now() - started) / 1000
          while (next < events.length && events[next].at <= elapsed) {
            const ev = events[next++]
            if (ev.kind === 'o') {
              term?.write(ev.data)
            } else {
              const m = /^(\d+)x(\d+)$/.exec(ev.data)
              if (m) term?.resize(Math.max(2, Number(m[1])), Math.max(2, Number(m[2])))
            }
          }
          drawFrame()
          opts.onProgress?.(Math.min(1, elapsed / duration))
          if (next >= events.length && elapsed >= duration) resolve()
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      }, 33)
    }).finally(() => {
      if (timer) window.clearInterval(timer)
      recorder.stop()
      for (const track of stream.getTracks()) track.stop()
    })

    await stopped
    const blob = new Blob(chunks, { type: mime })
    if (!blob.size) throw new Error('Encoder produced no video data')
    const data = new Uint8Array(await blob.arrayBuffer())
    const entry = await window.termite.recordings.saveVideo(recId, data, ext)
    opts.onProgress?.(1)
    return entry
  } finally {
    try {
      term?.dispose()
    } catch {
      /* already disposed */
    }
    container.remove()
    busy = false
  }
}
