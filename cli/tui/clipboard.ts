import { spawn } from 'node:child_process'

/**
 * Copies text to the system clipboard without dependencies:
 * 1. OSC 52 — the terminal sets the clipboard itself (iTerm2, kitty, WezTerm, Windows Terminal,
 *    Alacritty, foot; works over SSH and in tmux with `set -g set-clipboard on`).
 * 2. A native tool when running locally with a desktop session (pbcopy, wl-copy, xclip, xsel),
 *    for terminals without OSC 52 support (e.g. GNOME Terminal).
 */
export const copyToClipboard = (text: string, out: NodeJS.WriteStream = process.stdout): void => {
  out.write(`\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`)
  const native = nativeTool()
  if (!native) return
  const [cmd, ...args] = native
  try {
    const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], detached: true })
    child.on('error', () => {})
    child.stdin.on('error', () => {})
    child.stdin.end(text)
    child.unref()
  } catch {
    // OSC 52 already attempted.
  }
}

const nativeTool = (): [string, ...string[]] | null => {
  if (process.env.SSH_TTY || process.env.SSH_CONNECTION) return null // would copy on the remote host
  if (process.platform === 'darwin') return ['pbcopy']
  if (process.platform !== 'linux' || process.env.WSL_DISTRO_NAME) return null // Windows Terminal speaks OSC 52
  if (process.env.WAYLAND_DISPLAY) return ['wl-copy']
  if (process.env.DISPLAY) return ['xclip', '-selection', 'clipboard']
  return null
}
