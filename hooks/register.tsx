import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Panel } from '../types'
import {
  bar,
  clock,
  type Lrc,
  looksEnglish,
  parseLrc,
  parseMpris,
  parseSeconds,
  spotAt,
  splitAppleArtist,
  type Track,
} from './lyrics'

// `/lyrics-translate` translates the lyrics into this language, one model call
// per song through your Claude session. It starts off.
const TRANSLATE_TO = 'English'
const TRANSLATE_MODEL = 'haiku'
// Seconds each line shows before its timestamp, as a line shown exactly on
// time reads as late. More on Windows: Apple Music there reports whole seconds.
const LYRICS_LEAD_S = 0.5
const WINDOWS_LYRICS_LEAD_S = 1
// lrclib asks API clients to say who they are.
const USER_AGENT = 'synced-lyrics-mod (https://github.com/danielschuster-muc/synced-lyrics-mod)'
// The players are asked once a second (each ask starts a process); the lyrics
// tick faster, moving the position on by the time since the last answer.
const POLL_MS = 1000
const TICK_MS = 250

type Engine = EngineInterface

const now = atom({ plugin: 'synced-lyrics-mod', key: 'now' } as const, null)
// While a turn runs; the band shows only then.
let busy = false

// ---- Players ------------------------------------------------------------

type Run = { exitCode: number; stderr: string }
// `isBroken`: the run says this source cannot work here at all, as opposed to
// nothing playing right now.
type Source = { name: string; cmd: string[]; parse: (out: string) => Track | null; isBroken?: (r: Run) => boolean }

const appleScript = (app: string, durationExpr: string) => `
if application "${app}" is running then
  tell application "${app}"
    if player state is playing then
      set t to current track
      set d to (ASCII character 9)
      return (name of t) & d & (artist of t) & d & (album of t) & d & (${durationExpr}) & d & player position
    end if
  end tell
end if
return ""`

// A script naming an app that is not installed does not compile: error -2741.
const appNotInstalled = (r: Run) => r.exitCode !== 0 && r.stderr.includes('(-2741)')

const sources: Source[] = [
  {
    name: 'Music (macOS)',
    cmd: ['osascript', '-e', appleScript('Music', 'duration of t')],
    parse: parseSeconds,
    isBroken: appNotInstalled,
  },
  {
    name: 'Spotify (macOS)',
    cmd: ['osascript', '-e', appleScript('Spotify', '(duration of t) / 1000')],
    parse: parseSeconds,
    isBroken: appNotInstalled,
  },
  {
    // Linux, any MPRIS player. Exits with 1 while no player runs, which is fine;
    // without D-Bus (WSL, containers, SSH) it cannot connect, or crashes.
    name: 'playerctl',
    cmd: ['playerctl', 'metadata', '--format',
      ['{{status}}', '{{title}}', '{{artist}}', '{{album}}', '{{mpris:length}}', '{{position}}'].join('\t')],
    parse: parseMpris,
    isBroken: r => /could not connect/i.test(r.stderr) || r.exitCode >= 128,
  },
]

// Windows and WSL: the system media controls, read by Windows PowerShell 5.1.
// Starting it takes about a second, so one child runs for the whole turn and
// prints the playing track once a second (an empty line when nothing plays).
const SMTC = `
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null=[Type]'Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime'
$as=([System.WindowsRuntimeSystemExtensions].GetMethods()|?{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'})[0]
function Await($op,$t){$k=$as.MakeGenericMethod($t).Invoke($null,@($op));$k.Wait(-1)|Out-Null;$k.Result}
$mgr=Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
function Row{
  $s=$mgr.GetCurrentSession()
  if(-not $s -or [string]$s.GetPlaybackInfo().PlaybackStatus -ne 'Playing'){return ''}
  $p=Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
  $t=$s.GetTimelineProperties()
  $pos=$t.Position.TotalSeconds+([DateTimeOffset]::UtcNow-$t.LastUpdatedTime).TotalSeconds
  [string]::Join([string][char]9,@($p.Title,$p.Artist,$p.AlbumTitle,[string]$t.EndTime.TotalSeconds,[string]$pos))
}
while($true){
  try{$r=Row}catch{$r=''}
  [Console]::Out.WriteLine($r)
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds 1000
}`
const WINDOWS = 'SMTC (Windows)'
// On Windows and on WSL with Windows' PATH, then on WSL without it.
const POWERSHELLS = ['powershell.exe', '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe']
let powershellAt = 0
// -EncodedCommand takes base64 of UTF-16LE, so the script needs no quoting.
// It is ASCII, where UTF-16LE is each character and a zero byte.
const SMTC_ENCODED = btoa(SMTC.replace(/[\s\S]/g, '$&\0'))

// A track as last heard, when, and how far ahead of it the lyrics run.
type Heard = { track: Track; at: number; lead: number }

let stream: { stop: boolean } | null = null
let streamed: Heard | null = null

function startStream($: Engine) {
  const exe = POWERSHELLS[powershellAt]
  if (stream || !exe) return
  const run = { stop: false }
  stream = run
  void (async () => {
    let buf = ''
    let gotLine = false
    try {
      for await (const piece of $.process.spawn({
        argv: [exe, '-NoProfile', '-NonInteractive', '-EncodedCommand', SMTC_ENCODED],
      })) {
        if (run.stop) break // leaving the loop ends the child
        if (piece.stream !== 'stdout') continue
        const lines = (buf + piece.text).split('\n')
        buf = lines.pop() ?? ''
        const line = lines.at(-1)
        if (line === undefined) continue
        gotLine = true
        const track = splitAppleArtist(parseSeconds(line.replace(/^\uFEFF/, '').replace(/\r$/, '')))
        streamed = track && { track, at: Date.now(), lead: WINDOWS_LYRICS_LEAD_S }
      }
    } catch {
      // this PowerShell is not there
    }
    // A PowerShell that never printed gives way to the next one; one that
    // printed and then died ends the source.
    if (!run.stop && (gotLine || !POWERSHELLS[++powershellAt])) unavailable.add(WINDOWS)
    if (stream === run) stopStream()
  })()
}

function stopStream() {
  if (stream) stream.stop = true
  stream = null
  streamed = null
}

// Sources that cannot work here, skipped from then on: three strikes in a row
// (broken, not installed, or timed out) put a source here; a good run resets.
const unavailable = new Set<string>()
const strikes = new Map<string, number>()

function strike(name: string) {
  const n = (strikes.get(name) ?? 0) + 1
  strikes.set(name, n)
  if (n >= 3) unavailable.add(name)
}

async function listen($: Engine): Promise<Heard | null> {
  for (const src of sources) {
    if (unavailable.has(src.name)) continue
    try {
      const r = await $.process.run(src.cmd, { timeoutMs: 5000 })
      if (src.isBroken?.(r)) {
        strike(src.name)
        continue
      }
      strikes.delete(src.name)
      const track = src.parse(r.stdout.trim())
      if (track) return { track, at: Date.now(), lead: LYRICS_LEAD_S }
    } catch {
      strike(src.name)
    }
  }
  if (unavailable.has(WINDOWS)) return null
  startStream($)
  return streamed
}

let polled: { heard: Heard | null; at: number } | null = null

// The playing track, its position moved on to now.
async function playing($: Engine): Promise<(Track & { lead: number }) | null> {
  if (!polled || Date.now() - polled.at >= POLL_MS) polled = { heard: await listen($), at: Date.now() }
  const heard = polled.heard
  if (!heard) return null
  return { ...heard.track, position: heard.track.position + (Date.now() - heard.at) / 1000, lead: heard.lead }
}

// ---- Lyrics and translation ----------------------------------------------

let songKey = ''
let lyrics: Lrc[] | null = null // null while looking up, [] when there are none
let translateOn = false
let translation: string[] | null = null // per lyric line, '' for blank ones
let translationNote = '' // what the row says while there is no translation
let translatingKey = '' // the song whose translation is in flight

async function load($: Engine, key: string, { title, artist, album, duration }: Track) {
  try {
    const q = (p: Record<string, string>) =>
      Object.entries(p).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
    const headers = { 'User-Agent': USER_AGENT }
    let res = await $.http.fetch(
      `https://lrclib.net/api/get?${q({ track_name: title, artist_name: artist, album_name: album, duration: String(Math.round(duration)) })}`,
      { headers },
    )
    let data: any = res.ok ? JSON.parse(res.text) : null
    if (!data?.syncedLyrics) {
      res = await $.http.fetch(`https://lrclib.net/api/search?${q({ track_name: title, artist_name: artist })}`, { headers })
      const list: any[] = res.ok ? JSON.parse(res.text) : []
      // Only one of about the same length: a cover or live cut has other timing.
      data = list.find(x => x.syncedLyrics && (!(duration > 0) || Math.abs((x.duration ?? 0) - duration) <= 5)) ?? null
    }
    if (key !== songKey) return
    lyrics = data?.syncedLyrics ? parseLrc(data.syncedLyrics) : []
    if (translateOn && lyrics.length > 0) void translate($, key, lyrics)
  } catch {
    if (key === songKey) lyrics = []
  }
}

// The first JSON array in a model's reply, or null.
function jsonArray(text: string): unknown[] | null {
  try {
    const arr: unknown = JSON.parse(/\[[\s\S]*\]/.exec(text)?.[0] ?? '')
    return Array.isArray(arr) ? arr : null
  } catch {
    return null
  }
}

async function translate($: Engine, key: string, list: Lrc[]) {
  // Only lines with a letter in them: a file of nothing but ♪ (an instrumental)
  // has nothing to translate, and the API refuses such a request.
  const idx = list.flatMap((l, i) => (/\p{L}/u.test(l.text) ? [i] : []))
  if (translatingKey === key) return
  if (idx.length === 0) {
    translationNote = 'nothing to translate'
    return
  }
  if (looksEnglish(list)) {
    translationNote = `already in ${TRANSLATE_TO}`
    return
  }
  translationNote = 'translating…'
  translatingKey = key
  const fail = (why: string) => {
    if (key === songKey) translationNote = `translation failed: ${why}`
  }
  try {
    const r = await $.model.complete({
      model: TRANSLATE_MODEL,
      effort: 'low',
      maxTokens: 4096,
      timeoutMs: 60_000,
      system:
        `You translate song lyrics into ${TRANSLATE_TO}. The user message is a JSON array of lyric lines. ` +
        `Reply with only a JSON array of the same length: the natural, concise translation of the line at the ` +
        `same position. If the lyrics are already in ${TRANSLATE_TO}, reply with exactly [].`,
      prompt: JSON.stringify(idx.map(i => list[i]?.text ?? '')),
    })
    if (key !== songKey || !translateOn) return
    if (!r.isAnswered) {
      return fail(
        r.reason === 'aborted'
          ? 'timed out after 60 s'
          : r.reason === 'api-error'
            ? [r.reason, r.status, r.error].filter(x => x != null).join(' ')
            : r.reason,
      )
    }
    const arr = jsonArray(r.text)
    if (!arr) return fail('unreadable reply')
    if (arr.length === 0) {
      translationNote = `already in ${TRANSLATE_TO}`
      return
    }
    if (arr.length !== idx.length) return fail(`${arr.length} lines back, ${idx.length} sent`)
    const out = list.map(() => '')
    idx.forEach((line, k) => { out[line] = String(arr[k] ?? '') })
    translation = out
  } catch (err) {
    fail(String(err instanceof Error ? err.message : err).slice(0, 80))
  } finally {
    if (translatingKey === key) translatingKey = ''
  }
}

function setTranslate($: Engine, to: boolean): boolean {
  translateOn = to
  if (!translateOn) {
    translation = null
    translationNote = ''
  } else if (lyrics && lyrics.length > 0 && !translation) void translate($, songKey, lyrics)
  return translateOn
}

// ---- The band --------------------------------------------------------------

let last = ''
async function publish($: Engine, panel: Panel | null) {
  const json = JSON.stringify(panel)
  if (json === last) return
  last = json
  await update($, now, () => panel)
}

let ticking = false
async function tick($: Engine) {
  if (ticking || !busy) return
  ticking = true
  let track
  try {
    track = await playing($)
  } finally {
    ticking = false
  }
  // The turn may have ended meanwhile: publishing then would undo its clean-up.
  if (!busy) return
  if (!track) return publish($, null)

  const key = `${track.artist}|${track.title}`
  if (key !== songKey) {
    songKey = key
    lyrics = null
    translation = null
    translationNote = ''
    void load($, key, track)
  }

  const { title, artist, position, duration } = track
  const hasLength = duration > 0
  const head = { title, artist, time: hasLength ? `${clock(position)} / ${clock(duration)}` : clock(position) }
  const progress = hasLength ? bar(position, duration) : ''
  const note = (line: string) =>
    publish($, { ...head, line, isSung: false, translation: null, next: progress, isNextSung: false })
  if (lyrics === null) return note('looking up lyrics…')
  if (lyrics.length === 0) return note('no synced lyrics')

  // The row is there whenever translation is on, so the band keeps its height.
  // A break or a wordless line ("♪") has no translation: the row shows a ♪
  // rather than going blank, and a line the model left empty shows as it is.
  const translated = (line: number | null) => {
    if (!translateOn) return null
    if (!translation) return translationNote || 'starting…'
    const text = line === null ? '' : translation[line] || lyrics?.[line]?.text || ''
    return /\p{L}/u.test(text) ? `↳ ${text}` : '↳ ♪'
  }

  const spot = spotAt(lyrics, position + track.lead)
  const next = spot.next ? { next: spot.next, isNextSung: true } : { next: progress, isNextSung: false }
  if (spot.kind === 'break') {
    const line = `♪ instrumental${spot.until > 0 ? ` · ${spot.until}s` : ''}`
    return publish($, { ...head, line, isSung: false, translation: translated(null), ...next })
  }
  return publish($, { ...head, line: spot.text, isSung: true, translation: translated(spot.line), ...next })
}

// Starts the ticking and registers the command, once. Also called at
// prompt.submit: session.start does not fire when the mod is hot-loaded.
let started = false
async function start($: Engine) {
  if (started) return
  started = true
  $.clock.every(TICK_MS, () => void tick($).catch(() => {}))
  try {
    await $.command.register({
      name: 'lyrics-translate',
      description: 'Turn lyric translation on or off',
      argumentHint: '[on|off]',
      immediate: true,
    })
  } catch {
    // the band works without the command
  }
}

export const register: Register = on => {
  // Every hook is guarded and reaches next(e): the mod never gets in the way.
  on('session.start', async ($, e, next) => {
    void start($).catch(() => {})
    // A reload starts with nothing shown, whatever an earlier version left.
    void update($, now, () => null).catch(() => {})
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    void start($).catch(() => {})
    busy = true
    void tick($).catch(() => {})
    return next(e)
  })

  // /lyrics-translate: on, off, or no argument to flip it.
  on('command.run', { command: 'lyrics-translate' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    const enabled = setTranslate($, arg === 'on' ? true : arg === 'off' ? false : !translateOn)
    return { text: `Lyric translation ${enabled ? `on (into ${TRANSLATE_TO})` : 'off'}.` }
  })

  on('turn.complete', async ($, e, next) => {
    busy = false
    stopStream()
    polled = null // the next turn asks the players afresh
    await publish($, null).catch(() => {})
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const n = await read($, now)
    if (!n) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    //   ♪ Title – Artist                 1:23 / 3:45
    //   the sung line, or a note
    //   ↳ its translation (only while translation is on)
    //   the next line, or the progress bar
    return (
      <Box flexDirection="column">
        <Box justifyContent="space-between">
          <Text wrap="truncate-end">
            <Text dimColor>♪</Text>
            <Text bold> {n.title}</Text>
            <Text dimColor> – {n.artist}</Text>
          </Text>
          <Text dimColor> {n.time}</Text>
        </Box>
        {n.isSung ? (
          <Text bold italic wrap="truncate-end">{n.line || ' '}</Text>
        ) : (
          <Text dimColor wrap="truncate-end">{n.line || ' '}</Text>
        )}
        {n.translation !== null ? <Text dimColor wrap="truncate-end">{n.translation || ' '}</Text> : null}
        <Text dimColor italic={n.isNextSung} wrap="truncate-end">{n.next || ' '}</Text>
      </Box>
    )
  })
}
