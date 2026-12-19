// The mod in the engine: a player that is playing, lrclib answering, the
// band above the prompt showing the line. The test's hooks stand for the
// engine: they answer the player commands and the lyrics lookup.
import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const BAND = {
  plugin: 'synced-lyrics-mod',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: true,
    maxRows: 8,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 8 },
    view: {},
  },
} as const

// A prompt typed at the terminal
const PROMPT = { text: 'hi', wait: false, origin: { kind: 'composer' } } as const

const LRC = '[00:05.00]First line\n[00:10.00]Second line\n[00:20.00]Third line'

type Run = { exitCode: number; stdout: string; stderr: string }
const run = (r: Partial<Run>) => ({
  value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false, ...r },
})

// The engine beneath the mod: `player` answers each command it runs.
function engine(on: On, player: (argv: readonly string[]) => Partial<Run>) {
  const calls: string[] = []
  const headers: string[] = []
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'lyrics-translate' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.complete', () => ({ text: '' }))
  on('process.run', (_, e) => {
    calls.push(e.argv.join(' '))
    return run(player(e.argv))
  })
  on('http.fetch', (_, e) => {
    headers.push(JSON.stringify(e.init?.headers ?? {}))
    return {
    value: {
      status: 200,
      ok: true,
      headers: {},
      text: e.url.includes('/api/get') ? JSON.stringify({ syncedLyrics: LRC }) : '[]',
    },
    }
  })
  return { calls, headers, clock }
}

const isMusic = (argv: readonly string[]) => argv[0] === 'osascript' && argv[2]?.includes('"Music"')
const isSpotify = (argv: readonly string[]) => argv[0] === 'osascript' && argv[2]?.includes('"Spotify"')

test('shows the line being sung and the next one', async ($, on) => {
  const { headers, clock } = engine(on, argv => (isMusic(argv) ? { stdout: 'Song\tArtist\tAlbum\t180\t10' } : {}))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.prompt.submit(PROMPT)
  // The lookup answers; the next tick shows the line
  await clock.advance(300)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /Song/ }))?.text).toContain('Song')
    expect((await ui.find({ type: 'Text', text: 'Second line' }))?.text).toBe('Second line')
    expect((await ui.find({ type: 'Text', text: 'Third line' }))?.text).toBe('Third line')
    await ui.unmount()
  }
  // lrclib is told who is asking
  expect(headers[0]).toContain('synced-lyrics-mod')
})

test('stops asking an Apple app that is not installed', async ($, on) => {
  const { calls, clock } = engine(on, argv =>
    isSpotify(argv)
      ? { exitCode: 1, stderr: 'script error: Expected “then”, etc. but found identifier. (-2741)' }
      : argv[0] === 'playerctl'
        ? { exitCode: 1, stderr: 'No players found' }
        : {},
  )
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  // Each turn asks the players afresh
  for (let turn = 0; turn < 5; turn++) {
    await $.prompt.submit(PROMPT)
    await clock.settle() // the turn's first look at the players
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: `t${turn}`, reason: 'answer' })
  }
  const asked = (what: (c: string) => boolean) => calls.filter(what).length
  expect(asked(c => c.startsWith('osascript') && c.includes('"Spotify"'))).toBe(3)
  // Music (nothing playing) and playerctl (no players) are no strikes
  expect(asked(c => c.startsWith('osascript') && c.includes('"Music"'))).toBe(5)
  expect(asked(c => c.startsWith('playerctl'))).toBe(5)
})
