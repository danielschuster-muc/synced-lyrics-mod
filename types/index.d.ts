/** What the band above the prompt shows: its rows, worked out by the tick. */
export type Panel = {
  title: string
  artist: string
  /** "1:23 / 3:45", or "1:23" when the length is unknown */
  time: string
  /** The sung line, or a note ("♪ instrumental · 12s", "no synced lyrics") */
  line: string
  isSung: boolean
  /** The translation row while translation is on (the line, or what it is doing); null hides the row */
  translation: string | null
  /** The next sung line, or the progress bar */
  next: string
  isNextSung: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'synced-lyrics-mod': { now: Panel | null }
  }
}
