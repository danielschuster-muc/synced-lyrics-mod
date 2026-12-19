// The mod's pure parts, without `$`: parsing what the players and lrclib
// print, finding the line to show, and drawing the clock and progress bar.
// Kept apart from register.tsx so tests/ can check them directly.

export type Track = { title: string; artist: string; album: string; duration: number; position: number }

export type Lrc = { at: number; text: string }

const TAB = '\t'

// AppleScript prints numbers with the system's decimal separator ("11,295").
function num(text: string): number {
  return Number(text.replace(',', '.'))
}

// "title<TAB>artist<TAB>album<TAB>duration(s)<TAB>position(s)", or nothing.
export function parseSeconds(out: string): Track | null {
  const [title = '', artist = '', album = '', dur = '0', pos = '0'] = out.split(TAB)
  return title ? { title, artist, album, duration: num(dur), position: num(pos) } : null
}

// playerctl: "status<TAB>title<TAB>artist<TAB>album<TAB>length(µs)<TAB>position(µs)".
export function parseMpris(out: string): Track | null {
  const [status, title = '', artist = '', album = '', len = '0', pos = '0'] = out.split(TAB)
  return status === 'Playing' && title
    ? { title, artist, album, duration: Number(len) / 1e6, position: Number(pos) / 1e6 }
    : null
}

// Apple Music for Windows reports "Artist — Album" as the artist and leaves the
// album empty, and lrclib finds no song by an artist named like that. Split it
// back apart; the first " — " is the one, as artist names rarely hold one.
export function splitAppleArtist(track: Track | null): Track | null {
  if (!track || track.album) return track
  const at = track.artist.indexOf(' — ')
  if (at === -1) return track
  return { ...track, artist: track.artist.slice(0, at), album: track.artist.slice(at + 3) }
}

// A line may carry several timestamps ("[00:12.00][00:45.00]chorus"); lines
// without one (metadata like "[ar:Artist]", blank lines) are skipped.
const STAMPS = /^(?:\[\d+:\d+(?:\.\d+)?\])+/

export function parseLrc(text: string): Lrc[] {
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

// Cheap pre-check so plainly English songs never reach the model: the share of
// words that are common, English-only function words. Words that also mean
// something in German, Spanish, French or Italian (in, an, so, die, me, no, a, i,
// on, was...) are left out on purpose.
const ENGLISH = new Set(
  `the and you to my is it that of your with for be are but all we not this just they what when if can will got like
  don't i'm i'll it's that's you're can't gonna wanna baby love know`.split(/\s+/),
)

export function looksEnglish(list: Lrc[]): boolean {
  const words = list
    .map(l => l.text)
    .join(' ')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .match(/[a-z']+/g)
  if (!words || words.length < 20) return false
  return words.filter(w => ENGLISH.has(w)).length / words.length >= 0.25
}

// Telling an instrumental break that the LRC file does not mark (with a blank
// line) from a long held note, in seconds: a break once the current line has
// shown for HOLD_S, the next line is more than NEXT_S away, and the two lines
// start more than GAP_S apart.
const HOLD_S = 8
const NEXT_S = 3
const GAP_S = 14

export type Spot =
  // `line`: index of the line being sung
  | { kind: 'lyric'; line: number; text: string; next: string }
  // `until`: whole seconds to the next sung line, 0 when there is none
  | { kind: 'break'; next: string; until: number }

// Where the song is at `p` seconds: the line being sung, or a break, and the
// next line that is actually sung (blank LRC lines only mark breaks).
export function spotAt(lyrics: Lrc[], p: number): Spot {
  let i = -1
  while (i + 1 < lyrics.length && (lyrics[i + 1]?.at ?? Infinity) <= p) i++
  const cur = lyrics[i]
  const following = lyrics.slice(i + 1).find(x => x.text)
  const next = following?.text ?? ''
  const curAt = cur?.at ?? 0

  // Nobody is singing: the intro, a blank LRC line, or a long hold between two
  // lines that the file does not mark as a break.
  const isBreak =
    !cur?.text ||
    (p - curAt > HOLD_S && (!following || (following.at - p > NEXT_S && following.at - curAt > GAP_S)))
  if (isBreak) return { kind: 'break', next, until: following ? Math.ceil(following.at - p) : 0 }
  return { kind: 'lyric', line: i, text: cur.text, next }
}

export function clock(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export function bar(position: number, duration: number, width = 24): string {
  const filled = Math.max(0, Math.min(width, Math.round((position / duration) * width)))
  return '━'.repeat(Math.max(0, filled - 1)) + (filled > 0 ? '╸' : '') + '─'.repeat(width - filled)
}
