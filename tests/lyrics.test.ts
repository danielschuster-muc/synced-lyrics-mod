// The pure parts in hooks/lyrics.ts: parsing, finding the line, breaks.
import { expect, test } from 'claude-code/testing'

import {
  bar,
  clock,
  looksEnglish,
  parseLrc,
  parseMpris,
  parseSeconds,
  spotAt,
  splitAppleArtist,
} from '../hooks/lyrics'

const LRC = `[ar:Someone]
[00:05.00]First line
[00:10.50][01:10.50]Chorus
[00:20.00]
[00:30.00]After the break`

test('parseLrc: skips metadata, repeats multi-stamped lines, sorts by time', async () => {
  expect(parseLrc(LRC)).toEqual([
    { at: 5, text: 'First line' },
    { at: 10.5, text: 'Chorus' },
    { at: 20, text: '' },
    { at: 30, text: 'After the break' },
    { at: 70.5, text: 'Chorus' },
  ])
})

test('spotAt: the intro is a break counting down to the first line', async () => {
  expect(spotAt(parseLrc(LRC), 1)).toEqual({ kind: 'break', next: 'First line', until: 4 })
})

test('spotAt: a sung line, with the next sung one', async () => {
  expect(spotAt(parseLrc(LRC), 12)).toEqual({ kind: 'lyric', line: 1, text: 'Chorus', next: 'After the break' })
})

test('spotAt: a blank LRC line is a break', async () => {
  expect(spotAt(parseLrc(LRC), 25)).toEqual({ kind: 'break', next: 'After the break', until: 5 })
})

test('spotAt: a long hold between two far-apart lines becomes a break', async () => {
  const lyrics = parseLrc('[00:00.00]Hold\n[00:30.00]Next')
  expect(spotAt(lyrics, 5).kind).toBe('lyric') // still singing
  expect(spotAt(lyrics, 10)).toEqual({ kind: 'break', next: 'Next', until: 20 })
  expect(spotAt(lyrics, 28).kind).toBe('lyric') // the next line is close: keep showing it
})

test('parseSeconds: reads decimal commas, and nothing as no track', async () => {
  expect(parseSeconds('Song\tArtist\tAlbum\t200,5\t11,295')).toEqual({
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    duration: 200.5,
    position: 11.295,
  })
  expect(parseSeconds('')).toBeNull()
})

test('parseMpris: only a playing track, microseconds to seconds', async () => {
  expect(parseMpris('Playing\tSong\tArtist\tAlbum\t200000000\t1500000')).toEqual({
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    duration: 200,
    position: 1.5,
  })
  expect(parseMpris('Paused\tSong\tArtist\tAlbum\t200000000\t1500000')).toBeNull()
})

test('splitAppleArtist: splits "Artist — Album" only when the album is empty', async () => {
  const track = { title: 'Song', artist: 'Artist — Album', album: '', duration: 1, position: 0 }
  expect(splitAppleArtist(track)).toEqual({ ...track, artist: 'Artist', album: 'Album' })
  const withAlbum = { ...track, album: 'Real album' }
  expect(splitAppleArtist(withAlbum)).toEqual(withAlbum)
})

test('looksEnglish: English lyrics yes, German lyrics no, too few words no', async () => {
  const lines = (text: string) => text.split('\n').map((t, i) => ({ at: i, text: t }))
  expect(
    looksEnglish(lines("I know that you love me\nand all the things we got\nbut it's just like the night\nwhen you are with me")),
  ).toBe(true)
  expect(
    looksEnglish(lines('Ich weiß nicht was soll es bedeuten\ndass ich so traurig bin\nein Märchen aus uralten Zeiten\ndas kommt mir nicht aus dem Sinn')),
  ).toBe(false)
  expect(looksEnglish(lines('the and you'))).toBe(false)
})

test('clock and bar', async () => {
  expect(clock(83.9)).toBe('1:23')
  expect(clock(-1)).toBe('0:00')
  expect(bar(0, 100, 4)).toBe('────')
  expect(bar(50, 100, 4)).toBe('━╸──')
  expect(bar(100, 100, 4)).toBe('━━━╸')
})
