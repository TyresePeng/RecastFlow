import { expect, it } from 'vitest'
import { browserCommand } from '../src/open-browser.js'

it('uses the system URL handler on Windows and keeps the address a separate argument', () => {
  const url = 'http://127.0.0.1:4317/'
  expect(browserCommand(url, 'win32')).toEqual(['rundll32.exe', ['url.dll,FileProtocolHandler', url]])
  expect(browserCommand(url, 'darwin')).toEqual(['open', [url]])
  expect(browserCommand(url, 'linux')).toEqual(['xdg-open', [url]])
})
