# Synced lyrics mod

A [Claude Code](https://claude.com/claude-code) mod that shows the synced lyrics of the
song you are playing while Claude is working.

```
♪ Song title – Artist                              1:23 / 3:45
Current line
↳ Optional English translation
Next line
```

Instrumental breaks show a countdown to the next line. Songs without synced lyrics show a
progress bar instead. The mod never launches your player.

## Requirements

| OS | Source | Needs |
|---|---|---|
| macOS | Apple Music and Spotify apps | nothing |
| Linux | any MPRIS player, via `playerctl` | `playerctl` installed |
| Windows | Windows media controls | nothing (uses Windows PowerShell 5.1) |
| WSL | Windows media controls of the host | nothing (calls the host's `powershell.exe`) |

Tested on macOS, Linux, Windows and WSL. Lyrics come from [lrclib.net](https://lrclib.net).

## Install

At the prompt in Claude Code:

```
/plugin install synced-lyrics-mod --marketplace danielschuster-muc/synced-lyrics-mod
```

Answer `y` to "Add marketplace?" and pick a scope. From a shell, use
`claude plugin install synced-lyrics-mod --marketplace danielschuster-muc/synced-lyrics-mod`.

## Translation (optional, off by default)

`/lyrics-translate` flips translation of non-English lyrics into English on or off
(`on` / `off` set it explicitly). It resets to off when the mod reloads.

It makes one call per song to the `haiku` model through your own Claude session, about a
tenth of a cent or less, and skips songs that are already English. Target language and
model are constants at the top of `hooks/register.tsx`.

## Privacy

Lyrics are looked up on lrclib.net by title, artist, album and duration, so lrclib sees
what you listen to and, like any website, your IP address. With translation on, the lyric
lines also go to your Claude provider. Nothing is stored on disk.

## Development

Load the mod from a clone with `claude --plugin-dir <clone>`; edits reload when a turn ends.
Claude Code then writes the API types into `.claude-plugin/types/` (gitignored), which
`tsconfig.json` extends, so `npx tsc -p .` type-checks the mod from then on.

```
claude plugin validate .
claude plugin test .
```

The pure parts (parsing, finding the line, breaks) live in `hooks/lyrics.ts`, tested in
`tests/`.

## License

[MIT](LICENSE)
