export type Now = {
  title: string
  artist: string
  /** What the panel's middle row is: a sung line, an instrumental break, or a note. */
  kind: 'lyric' | 'break' | 'info'
  /** The sung line, "instrumental", or the note ("no synced lyrics"). */
  text: string
  /** The next sung line; empty when there is none. */
  next: string
  /** Seconds until `next` during a break; 0 when unknown. */
  until: number
  /** Translation of the current line; '' during a break; null when the song has none (no row is drawn). */
  translation: string | null
  /** While translation is on but there is none for this line: progress or the reason ("translation failed: ..."). */
  tnote: string
  /** Playback position and track length, in seconds (length 0 = unknown). */
  position: number
  duration: number
}

declare module 'claude-code' {
  interface PluginState {
    'synced-lyrics-mod': { isBusy: boolean; now: Now | null }
  }
}
