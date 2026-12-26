# CLAUDE.md — TopazBot (FetherBot branch)

## Project Overview

A Discord bot that relays a TopazChat RTSP stream into a Discord voice channel.
FFmpeg transcodes RTSP (AAC) → OggOpus, which is sent to Discord via `@discordjs/voice`.

This is the **legacy single-guild branch** (fixed stream key, auto-join via
`voiceStateUpdate`). The multi-guild slash-command version with tests lives on
the **main branch**.

## Architecture

- **`src/index.ts`** — the whole bot (deployed with PM2). The stream key is
  `STREAM + NUMBER` from the environment; command names are `play{N}`,
  `resync{N}`, `stop{N}`.
- **`register.js`** — slash command registration script (reads `.env`, registers
  the `{N}`-suffixed guild-only commands; run with `node register.js [guildId]`).

## Tech Stack

- TypeScript, Node.js (ES2020 target, CommonJS)
- discord.js v14, @discordjs/voice (Voice Gateway v8, DAVE encryption via @snazzah/davey)
- FFmpeg (libopus), @discordjs/opus, sodium-native

## Build & Run

```bash
npm install
npm run build                # tsc → dist/
npm start                    # node dist/index.js
npm run dev                  # ts-node src/index.ts
node register.js [guildId]   # register slash commands
```

## Environment Variables

| Variable | Description |
|---|---|
| `DISCORD_TOKEN` | Bot token (required) |
| `STREAM` | Stream name prefix (required, e.g. `maitake`) |
| `NUMBER` | Bot number used as the command-name suffix (optional, e.g. `2`; empty → `play`/`resync`/`stop`) |
| `TARGET_VOICE_CHANNEL_ID` | Voice channel to auto-join (empty disables auto-join) |
| `RTSP_SERVER_URL` | RTSP base URL (default: `rtsp://topaz.chat/live`) |
| `LOW_LATENCY` | Low latency mode, enabled by default; set `0` to disable |

## Key Design Decisions

- **Direct OggOpus output**: FFmpeg transcodes AAC→Opus and outputs `-f ogg`;
  passing `StreamType.OggOpus` to discord.js avoids a second prism-media transcode.
- **Low latency by default**: `LOW_LATENCY` (default `1`) adds input-side
  `-fflags +nobuffer -flags low_delay -analyzeduration 0 -probesize 32K
  -use_wallclock_as_timestamps 1`. Unlike main (opt-in), this branch opts out
  with `LOW_LATENCY=0`.
- **Session epochs**: every `playStream()` start and `stopGuildSession()` bumps
  `state.epoch`; stale loops observe the change and exit. This is how stop,
  resync and the empty-channel auto-leave actually terminate playback.
- **FFmpeg lifecycle**: the per-iteration process is killed in a `finally`
  block; stderr is consumed continuously and progress is suppressed with
  `-nostats` so the pipe buffer can never stall ffmpeg. It is killed with SIGKILL:
  once nobody reads stdout, ffmpeg hangs in a write and ignores SIGTERM.
- **Auto-resume**: playback failures retry every 10s while the connection is alive.
  The player tolerates gaps of up to 1s (`maxMissedFrames: 50`); the library default
  of 100ms ends the playback at the usual jitter of a starting live stream.
- **Voice readiness**: `waitForVoiceReady()` runs before every playback attempt and
  joins again (leave, wait, join) until the connection is Ready. Never play into a
  connection without it: the player goes AutoPaused, silently, and ffmpeg hangs.
- **Auto join/leave**: `voiceStateUpdate` watches `TARGET_VOICE_CHANNEL_ID`;
  `clientReady` and `guildAvailable` join if somebody is in there already (daily PM2
  restart, outage). All go through `autoJoin()`; only `state.isPlaying` keeps the bot
  out, not other bots in the channel (several bots serve the same one).
- **Disconnect recovery**: connections get the standard Disconnected handler
  (5s grace for channel moves, destroy on real kicks → the loop exits). Other
  disconnect reasons are left to `waitForVoiceReady()`.
- **Graceful shutdown**: SIGINT/SIGTERM stop all guild sessions before exit, so
  PM2 restarts never leave orphan ffmpeg processes or voice connections.

## Common Issues

- **Stuck in Signalling**: when several bots join a channel at the same moment,
  Discord closes some of the voice handshakes (4006/1006). @discordjs/voice repeats
  the join request, but Discord sends no new VOICE_SERVER_UPDATE to a bot that is
  already in the channel, so neither that nor `connection.rejoin()` ever recovers.
  Only leaving and joining again does (`waitForVoiceReady()`).
- **Keep `@snazzah/davey` at 0.1.x** while @discordjs/voice is 0.19.x: 0.2 changed
  the API that @discordjs/voice calls.
- **Voice Gateway version**: Discord requires Voice Gateway v8 — `@discordjs/voice`
  must be `^0.19.2` or newer (older versions fail with a
  `connecting → signalling` loop).
- **`-c:a copy -f adts` cannot be used**: the input is AAC but Discord only
  accepts Opus, so transcoding is mandatory.
- **DAVE encryption**: provided by `@snazzah/davey` (a direct dependency).
