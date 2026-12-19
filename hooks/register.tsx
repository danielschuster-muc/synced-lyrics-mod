import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Now } from '../types'

// Lyrics are translated into this language, once per song, with one small model
// call through your Claude session (so the lyrics go to the same provider as your
// chat). Set to '' to remove translation altogether; otherwise `/lyrics-translate`
// switches it on and off (it starts off).
const TRANSLATE_TO = 'English'
// The cheapest model family; any alias or model id works.
const TRANSLATE_MODEL = 'haiku'
// Seconds each lyric line shows before its timestamp: reading takes a moment, so
// a line shown exactly on time reads as late. Raise it if lines still lag, lower
// it (or 0) if they come too early.
const LYRICS_LEAD_S = 0.5
// The same on Windows, where it is larger: Apple Music there reports whole
// seconds only, on average half a second behind the song.
const WINDOWS_LYRICS_LEAD_S = 1

const isBusy = atom({ plugin: 'synced-lyrics-mod', key: 'isBusy' } as const, false)
const now = atom({ plugin: 'synced-lyrics-mod', key: 'now' } as const, null)

type Track = { title: string; artist: string; album: string; duration: number; position: number }
// A track as currentTrack found it, with how far ahead of it the lyrics run
type Playing = Track & { lead: number }

// Every source prints "title<TAB>artist<TAB>album<TAB>duration(s)<TAB>position(s)"
// while a track is playing and nothing otherwise. None may launch a player.
// `isBroken` (optional) tells, from a run that started, that the source cannot
// work in this session at all (as opposed to nothing playing right now).
type Run = { exitCode: number; stderr: string }
type Source = { name: string; cmd: string[]; parse: (out: string) => Track | null; isBroken?: (r: Run) => boolean }

const TAB = '\t'

// AppleScript prints numbers with the system's decimal separator ("11,295").
function num(text: string): number {
  return Number(text.replace(',', '.'))
}

function parseSeconds(out: string): Track | null {
  const [title = '', artist = '', album = '', dur = '0', pos = '0'] = out.split(TAB)
  return title ? { title, artist, album, duration: num(dur), position: num(pos) } : null
}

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

// Linux (and anything speaking MPRIS: Spotify, browsers, VLC, ...). Needs `playerctl`.
// Fields: status, title, artist, album, length (µs), position (µs).
const mpris: Source = {
  name: 'playerctl',
  cmd: ['playerctl', 'metadata', '--format',
    ['{{status}}', '{{title}}', '{{artist}}', '{{album}}', '{{mpris:length}}', '{{position}}'].join(TAB)],
  parse: out => {
    const [status, title = '', artist = '', album = '', len = '0', pos = '0'] = out.split(TAB)
    return status === 'Playing' && title
      ? { title, artist, album, duration: Number(len) / 1e6, position: Number(pos) / 1e6 }
      : null
  },
  // No D-Bus to reach players on (WSL, containers, SSH sessions): playerctl
  // says it cannot connect, or (2.0.x without a system bus) crashes.
  isBroken: r => /could not connect/i.test(r.stderr) || r.exitCode >= 128,
}

// Windows: System Media Transport Controls (Apple Music, Spotify, browsers, ...)
// via Windows PowerShell 5.1. Starting PowerShell costs ~1 s, so it is not run
// per poll: one long-lived child sets the API up once and prints a line per
// second ("title<TAB>artist<TAB>album<TAB>duration<TAB>position", or an empty
// line when nothing is playing). See startStream.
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

// Apple Music for Windows reports "Artist — Album" as the artist and leaves the
// album empty, and lrclib finds no song by an artist named like that. Split it
// back apart; the first " — " is the one, as artist names rarely hold one.
function splitAppleArtist(track: Track | null): Track | null {
  if (!track || track.album) return track
  const at = track.artist.indexOf(' — ')
  if (at === -1) return track
  return { ...track, artist: track.artist.slice(0, at), album: track.artist.slice(at + 3) }
}

// Windows PowerShell as seen from native Windows, then from WSL (Windows' PATH
// appended, then not). The first that prints a line is kept.
const POWERSHELLS = [
  'powershell',
  'powershell.exe',
  '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
]
let powershellAt = 0

// -EncodedCommand takes base64 of UTF-16LE, so the script needs no quoting on
// its way through a Windows command line (or WSL's interop). The script is
// ASCII, where UTF-16LE is each character followed by a zero byte.
const SMTC_ENCODED = btoa(SMTC.replace(/[\s\S]/g, '$&\0'))

// Latest line from the Windows child, and when it arrived.
let stream: { stop: boolean } | null = null
let streamTrack: Track | null = null
let streamAt = 0

function startStream($: any) {
  if (stream) return
  const exe = POWERSHELLS[powershellAt]
  if (!exe) {
    unavailable.add(WINDOWS)
    return
  }
  const run = { stop: false }
  stream = run
  void (async () => {
    let buf = ''
    let gotLine = false
    try {
      const child = $.process.spawn({
        argv: [exe, '-NoProfile', '-NonInteractive', '-EncodedCommand', SMTC_ENCODED],
      })
      for await (const piece of child) {
        if (run.stop) break
        if (piece.stream !== 'stdout') continue
        buf += piece.text
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        const line = lines[lines.length - 1]
        if (line === undefined) continue
        gotLine = true
        streamTrack = splitAppleArtist(parseSeconds(line.replace(/^\uFEFF/, '').replace(/\r$/, '')))
        streamAt = Date.now()
      }
    } catch {
      // this PowerShell is missing (or this is not Windows or WSL)
    }
    // The loop ending kills the child. A deliberate stop may restart later. A
    // PowerShell that never printed (missing, or one without the Windows APIs,
    // like pwsh on Linux) gives way to the next; a crash after that marks the
    // source as unavailable.
    if (!run.stop) {
      if (gotLine) unavailable.add(WINDOWS)
      else powershellAt++
    }
    if (stream === run) {
      stream = null
      streamTrack = null
    }
  })()
}

function stopStream() {
  if (stream) stream.stop = true
  stream = null
  streamTrack = null
}

function streamedTrack(): Track | null {
  if (!streamTrack) return null
  // Lines are up to a second old; advance the position by their age.
  return { ...streamTrack, position: streamTrack.position + (Date.now() - streamAt) / 1000 }
}

const sources: Source[] = [
  { name: 'Music (macOS)', cmd: ['osascript', '-e', appleScript('Music', 'duration of t')], parse: parseSeconds },
  { name: 'Spotify (macOS)', cmd: ['osascript', '-e', appleScript('Spotify', '(duration of t) / 1000')], parse: parseSeconds },
  mpris,
]

// Sources whose command could not be started (not installed on this OS), or
// that said they cannot work here several times in a row.
const unavailable = new Set<string>()
// How many runs in a row each source reported itself broken.
const STRIKES_TO_GIVE_UP = 3
const strikes = new Map<string, number>()

async function currentTrack($: any): Promise<Playing | null> {
  for (const src of sources) {
    if (unavailable.has(src.name)) continue
    try {
      const r = await $.process.run(src.cmd, { timeoutMs: 5000 })
      if (src.isBroken?.({ exitCode: Number(r.exitCode), stderr: String(r.stderr ?? '') })) {
        const n = (strikes.get(src.name) ?? 0) + 1
        strikes.set(src.name, n)
        if (n >= STRIKES_TO_GIVE_UP) unavailable.add(src.name)
        continue
      }
      strikes.delete(src.name)
      const track = src.parse(String(r.stdout ?? '').trim())
      if (track) return { ...track, lead: LYRICS_LEAD_S }
    } catch {
      unavailable.add(src.name)
    }
  }
  if (!unavailable.has(WINDOWS)) {
    startStream($)
    const track = streamedTrack()
    return track && { ...track, lead: WINDOWS_LYRICS_LEAD_S }
  }
  return null
}

type Lrc = { at: number; text: string }

// A line may carry several timestamps ("[00:12.00][00:45.00]chorus"); lines
// without one (metadata like "[ar:Artist]", blank lines) are skipped.
const STAMPS = /^(?:\[\d+:\d+(?:\.\d+)?\])+/

function parseLrc(text: string): Lrc[] {
  return text
    .split('\n')
    .flatMap(raw => {
      const line = raw.trim()
      const stamps = STAMPS.exec(line)?.[0]
      if (!stamps) return []
      const lyric = line.slice(stamps.length).trim()
      return [...stamps.matchAll(/(\d+):([\d.]+)/g)].map(t => ({ at: Number(t[1]) * 60 + Number(t[2]), text: lyric }))
    })
    .sort((x, y) => x.at - y.at)
}

let cachedKey = ''
let lyrics: Lrc[] | null = null
// Translation is opt-in per session: /lyrics-translate flips it.
let translateOn = false
// Translation of each lyric line, index-aligned with `lyrics`; null = none (yet).
let translation: string[] | null = null
// What the translation row says while there is no translation (progress or why).
let translationNote = ''
let last = ''

async function publish($: any, value: Now | null) {
  const json = JSON.stringify(value)
  if (json === last) return
  last = json
  await update($, now, () => value)
}

// Cheap pre-check so plainly English songs never reach the model: the share of
// words that are common, English-only function words. Words that also mean
// something in German, Spanish, French or Italian (in, an, so, die, me, no, a, i,
// on, was...) are left out on purpose.
const ENGLISH = new Set(
  `the and you to my is it that of your with for be are but all we not this just they what when if can will got like
  don't i'm i'll it's that's you're can't gonna wanna baby love know`.split(/\s+/),
)
function looksEnglish(list: Lrc[]): boolean {
  const words = list
    .map(l => l.text)
    .join(' ')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .match(/[a-z']+/g)
  if (!words || words.length < 20) return false
  return words.filter(w => ENGLISH.has(w)).length / words.length >= 0.25
}

// The song whose translation call is in flight, so a quick off/on does not pay twice.
let translatingKey = ''

async function translate($: any, key: string, list: Lrc[]) {
  const idx = list.flatMap((l, i) => (l.text ? [i] : []))
  if (idx.length === 0 || translatingKey === key) return
  if (looksEnglish(list)) {
    translationNote = `already in ${TRANSLATE_TO}`
    return
  }
  translationNote = 'translating…'
  translatingKey = key
  const fail = (why: string) => {
    if (key === cachedKey) translationNote = `translation failed: ${why}`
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
    if (key !== cachedKey || !translateOn) return
    if (!r.isAnswered) {
      return fail(r.reason === 'aborted' ? 'timed out after 60 s' : [r.reason, r.status, r.error].filter(x => x != null).join(' '))
    }
    const m = /\[[\s\S]*\]/.exec(r.text)
    let arr: unknown
    try {
      arr = m ? JSON.parse(m[0]) : null
    } catch {
      return fail('unreadable reply')
    }
    if (!Array.isArray(arr)) return fail('unreadable reply')
    if (arr.length === 0) {
      translationNote = `already in ${TRANSLATE_TO}`
      return
    }
    if (arr.length !== idx.length) return fail(`${arr.length} lines back, ${idx.length} sent`)
    const out = list.map(() => '')
    idx.forEach((lineNo, k) => { out[lineNo] = String(arr[k] ?? '') })
    translation = out
  } catch (err) {
    fail(String(err instanceof Error ? err.message : err).slice(0, 80))
  } finally {
    if (translatingKey === key) translatingKey = ''
  }
}

async function load($: any, key: string, title: string, artist: string, album: string, duration: number) {
  try {
    const q = (p: Record<string, string>) =>
      Object.entries(p).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
    let res = await $.http.fetch(
      `https://lrclib.net/api/get?${q({ track_name: title, artist_name: artist, album_name: album, duration: String(Math.round(duration)) })}`,
    )
    let data: any = res.ok ? JSON.parse(res.text) : null
    if (!data?.syncedLyrics) {
      res = await $.http.fetch(`https://lrclib.net/api/search?${q({ track_name: title, artist_name: artist })}`)
      const list: any[] = res.ok ? JSON.parse(res.text) : []
      // Only a result of about the same length: a cover or live cut has other timing.
      data = list.find(x => x.syncedLyrics && (!(duration > 0) || Math.abs((x.duration ?? 0) - duration) <= 5)) ?? null
    }
    if (key === cachedKey) {
      lyrics = data?.syncedLyrics ? parseLrc(data.syncedLyrics) : []
      if (translateOn && lyrics.length > 0) void translate($, key, lyrics)
    }
  } catch {
    if (key === cachedKey) lyrics = []
  }
}

// The player is asked at most once a second (on macOS and Linux each ask
// starts a process), but the lyrics tick faster: between asks, the position is
// moved on by the time that has passed since the last answer.
const POLL_MS = 1000
const TICK_MS = 250
let polled: { track: Playing | null; at: number } | null = null

async function trackNow($: any): Promise<Playing | null> {
  if (!polled || Date.now() - polled.at >= POLL_MS) {
    polled = { track: await currentTrack($), at: Date.now() }
  }
  const { track, at } = polled
  return track && { ...track, position: track.position + (Date.now() - at) / 1000 }
}

let inFlight = false
async function tick($: any) {
  if (inFlight || !(await read($, isBusy))) return
  inFlight = true
  let track: Playing | null
  try {
    track = await trackNow($)
  } finally {
    inFlight = false
  }
  // The turn may have ended while the player was being asked: publish nothing then,
  // or turn.complete's clean-up would be undone.
  if (!(await read($, isBusy))) return
  if (!track) return publish($, null)

  const { title, artist, album, duration, position, lead } = track
  const key = `${artist}|${title}`
  if (key !== cachedKey) {
    cachedKey = key
    lyrics = null
    translation = null
    translationNote = ''
    void load($, key, title, artist, album, duration)
  }

  const base = { title, artist, position: Math.floor(position), duration: Math.round(duration) }
  if (lyrics === null) return publish($, { ...base, kind: 'info', text: 'looking up lyrics…', next: '', until: 0, translation: null, tnote: '' })
  if (lyrics.length === 0) return publish($, { ...base, kind: 'info', text: 'no synced lyrics', next: '', until: 0, translation: null, tnote: '' })

  // The translation row: present whenever translation is on, so the panel does not
  // change height; it carries the translated line, or what is going on instead.
  const tr = (line: number | null) =>
    translateOn
      ? {
          translation: translation && line !== null ? (translation[line] ?? '') : '',
          tnote: translation ? '' : translationNote || 'starting…',
        }
      : { translation: null, tnote: '' }

  // Where the lyrics are: a little ahead of the player (lead), so each
  // line is up in time to be read. The clock on the panel keeps the real time.
  const p = position + lead
  let i = -1
  while (i + 1 < lyrics.length && (lyrics[i + 1]?.at ?? Infinity) <= p) i++
  const cur = lyrics[i]
  // The next line that is actually sung (blank LRC lines only mark breaks).
  const following = lyrics.slice(i + 1).find(x => x.text)
  const next = following?.text ?? ''
  const curAt = cur?.at ?? 0

  // Nobody is singing: the intro, a blank LRC line, or a long hold between two
  // lines that the file does not mark as a break.
  const isBreak =
    !cur?.text || (p - curAt > 8 && (!following || (following.at - p > 3 && following.at - curAt > 14)))
  if (isBreak) {
    const until = following ? Math.ceil(following.at - p) : 0
    return publish($, { ...base, kind: 'break', text: 'instrumental', next, until, ...tr(null) })
  }
  return publish($, { ...base, kind: 'lyric', text: cur?.text ?? '', next, until: 0, ...tr(i) })
}

let isPolling = false
function startPolling($: any) {
  if (isPolling) return
  isPolling = true
  $.clock.every(TICK_MS, () => void tick($).catch(() => {}))
}

function clock(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function bar(position: number, duration: number, width = 24): string {
  const filled = Math.max(0, Math.min(width, Math.round((position / duration) * width)))
  return '━'.repeat(Math.max(0, filled - 1)) + (filled > 0 ? '╸' : '') + '─'.repeat(width - filled)
}

// Used by `/lyrics-translate`. No `to` flips it.
function setTranslate($: any, to?: boolean): boolean {
  translateOn = to ?? !translateOn
  if (!translateOn) {
    translation = null
    translationNote = ''
  } else if (lyrics && lyrics.length > 0 && !translation) void translate($, cachedKey, lyrics)
  return translateOn
}

let commandReady = false
async function ensureCommand($: any) {
  if (commandReady) return
  commandReady = true
  try {
    await $.command.register({
      name: 'lyrics-translate',
      description: 'Turn lyric translation on or off',
      argumentHint: '[on|off]',
      immediate: true,
    })
  } catch {
    commandReady = false
  }
}

export const register: Register = on => {
  // The mod's own work in these hooks must never get in the way of the session, so
  // each is guarded and always reaches next(e). Polling and the command start lazily
  // here and in prompt.submit too, because session.start does not fire when the mod
  // is hot-loaded into a running session.
  on('session.start', async ($, e, next) => {
    try {
      startPolling($)
      void ensureCommand($)
    } catch {
      // the panel just will not start
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    try {
      startPolling($)
      void ensureCommand($)
      await update($, isBusy, () => true)
      void tick($).catch(() => {})
    } catch {
      // the panel just will not show; the prompt goes through
    }
    return next(e)
  })

  // /lyrics-translate [on|off]: no argument flips it.
  on('command.run', { command: 'lyrics-translate' }, async ($, e) => {
    if (!TRANSLATE_TO) return { text: 'Translation is switched off in the mod (TRANSLATE_TO is empty).' }
    const arg = e.args.trim().toLowerCase()
    const enabled = setTranslate($, arg === 'on' ? true : arg === 'off' ? false : undefined)
    return { text: `Lyric translation ${enabled ? `on (into ${TRANSLATE_TO})` : 'off'}.` }
  })

  on('turn.complete', async ($, e, next) => {
    try {
      await update($, isBusy, () => false)
      stopStream()
      // The next turn asks the player afresh rather than going on from this one
      polled = null
      await publish($, null)
    } catch {
      // nothing to clean up that matters
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const n = await read($, now)
    if (!(await read($, isBusy)) || n === null) return next(e)

    const { Box, Text } = $.ui.resolve(e)

    // One layout for every state, three rows (four while translation is on), so nothing jumps:
    //   1  ♪ Title – Artist                 elapsed / total
    //   2  what is happening now (lyric, instrumental, or a note)
    //   +  its translation, or what translation is doing (only while it is on)
    //   3  what comes next (or, with nothing to show, the progress bar)
    const hasLength = n.duration > 0
    const time = hasLength ? `${clock(n.position)} / ${clock(n.duration)}` : clock(n.position)
    const row2 =
      n.kind === 'lyric' ? (
        <Text bold italic wrap="truncate-end">{n.text || ' '}</Text>
      ) : (
        <Text dimColor wrap="truncate-end">
          {n.kind === 'break' ? '♪ ' : ''}
          {n.text}
          {n.kind === 'break' && n.until > 0 ? ` · ${n.until}s` : ''}
        </Text>
      )
    const row3 = n.next
      ? n.next
      : hasLength
        ? bar(n.position, n.duration)
        : ' '

    return (
      <Box flexDirection="column">
        <Box justifyContent="space-between">
          <Text wrap="truncate-end">
            <Text dimColor>♪</Text>
            <Text bold> {n.title}</Text>
            <Text dimColor> – {n.artist}</Text>
          </Text>
          <Text dimColor> {time}</Text>
        </Box>
        {row2}
        {n.translation !== null ? (
          <Text dimColor wrap="truncate-end">{n.translation ? `↳ ${n.translation}` : n.tnote || ' '}</Text>
        ) : null}
        <Text dimColor italic={Boolean(n.next)} wrap="truncate-end">{row3}</Text>
      </Box>
    )
  })
}
