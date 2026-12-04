import { spawn } from 'node:child_process'

export function browserCommand(url: string, platform = process.platform): [string, string[]] {
  if (platform === 'win32') return ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
  return [platform === 'darwin' ? 'open' : 'xdg-open', [url]]
}

export function openBrowser(url: string): void {
  const [command, args] = browserCommand(url)
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
  const fallback = () => console.error(`Could not open the browser. Open ${url} manually.`)
  child.once('error', fallback)
  child.once('exit', (code) => { if (code !== null && code !== 0) fallback() })
  child.unref()
}
