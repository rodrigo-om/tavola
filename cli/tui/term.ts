import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { emitKeypressEvents, type Interface } from 'node:readline'
import { createInputFilter, FOCUS_OFF, FOCUS_ON, MOUSE_OFF, MOUSE_ON, type MouseEvent } from './input.ts'
import { RESET } from './style.ts'
import type { Line } from './text.ts'

export type Key = {
  name?: string
  sequence?: string
  ctrl?: boolean
  meta?: boolean
  shift?: boolean
}

export const toAnsi = (line: Line): string => line.map((s) => `${RESET}${s.style}${s.text}`).join('') + RESET

// Alternate screen, bracketed paste, no autowrap (so the last cell never scrolls), clear.
const ENTER = FOCUS_ON + '\x1b[?1049h\x1b[?2004h\x1b[?7l\x1b[H\x1b[2J'
const LEAVE = MOUSE_OFF + FOCUS_OFF + '\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l'

/**
 * Full-screen terminal session: alternate screen, raw keypress input, bracketed paste and a
 * line-diffing renderer that only rewrites rows that changed since the previous frame.
 */
export const createTerminal = (input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stdout) => {
  let prev: string[] = []
  let active = false
  let mouse = false
  let focused = true
  let onRedraw: () => void = () => {}

  const enter = () => {
    active = true
    prev = []
    if (input.isTTY) input.setRawMode(true)
    input.resume()
    output.write(mouse ? ENTER + MOUSE_ON : ENTER)
  }

  const leave = () => {
    if (!active) return
    active = false
    output.write(LEAVE)
    if (input.isTTY) input.setRawMode(false)
    input.pause()
  }

  return {
    get cols() {
      return output.columns || 80
    },
    get rows() {
      return output.rows || 24
    },

    start: (onKey: (str: string | undefined, key: Key) => void, onMouse: (event: MouseEvent) => void, redraw: () => void) => {
      onRedraw = redraw
      // Short ESC timeout so a lone Escape reacts fast (readline's default is 500 ms).
      // It only needs an emitter of `data`, which lets mouse reports be taken out first.
      const keys = new EventEmitter()
      emitKeypressEvents(keys as unknown as NodeJS.ReadableStream, { escapeCodeTimeout: 50 } as unknown as Interface)
      keys.on('keypress', onKey)
      input.on(
        'data',
        createInputFilter((data) => keys.emit('data', data), onMouse, (on) => {
          focused = on
        }),
      )
      output.on('resize', () => {
        prev = []
        output.write('\x1b[2J')
        onRedraw()
      })
      enter()
      process.on('exit', leave)
      // Never leave the user's terminal raw / on the alternate screen.
      for (const sig of ['SIGTERM', 'SIGHUP'] as const) process.on(sig, () => process.exit(0))
      const crash = (err: unknown) => {
        leave()
        process.stderr.write(`tavola tui crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
        process.exit(1)
      }
      process.on('uncaughtException', crash)
      process.on('unhandledRejection', crash)
    },

    draw: (lines: readonly Line[], cursor: { row: number; col: number } | null) => {
      if (!active) return
      let buf = '\x1b[?25l'
      const next = lines.map(toAnsi)
      for (let i = 0; i < Math.max(next.length, prev.length); i += 1) {
        if (next[i] === prev[i]) continue
        buf += `\x1b[${i + 1};1H${next[i] ?? '\x1b[2K'}`
      }
      prev = next
      if (cursor) buf += `\x1b[${cursor.row + 1};${cursor.col + 1}H\x1b[?25h`
      output.write(buf)
    },

    /** Forces the next draw to repaint every row (Ctrl+L). */
    invalidate: () => {
      prev = []
      output.write('\x1b[2J')
    },

    /** Hands the real terminal to a foreground program (e.g. $EDITOR), then takes it back. */
    runForeground: (command: string): number | null => {
      leave()
      try {
        return spawnSync(command, { stdio: 'inherit', shell: true }).status
      } finally {
        enter()
        onRedraw()
      }
    },

    /** Ctrl+Z: restore the terminal and stop like a normal job; `fg` resumes. */
    suspend: () => {
      if (process.platform === 'win32') return
      leave()
      process.once('SIGCONT', () => {
        enter()
        onRedraw()
      })
      process.kill(process.pid, 'SIGTSTP')
    },

    /** False while the terminal window is in the background (if the terminal reports it). */
    get focused() {
      return focused
    },
    bell: () => {
      if (active) output.write('\x07')
    },

    get mouse() {
      return mouse
    },
    /** While on, most terminals need Shift held to select text. */
    setMouse: (on: boolean) => {
      mouse = on
      if (active) output.write(on ? MOUSE_ON : MOUSE_OFF)
    },

    restore: leave,
  }
}

export type Terminal = ReturnType<typeof createTerminal>
