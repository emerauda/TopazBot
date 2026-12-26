import {
    Client,
    GatewayIntentBits,
    CommandInteraction,
    GuildMember,
    ChannelType,
    VoiceChannel,
} from 'discord.js';
import type { VoiceConnection, VoiceConnectionState, AudioPlayer as AudioPlayerType } from '@discordjs/voice';
import {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    entersState,
    AudioPlayerStatus,
    generateDependencyReport,
    VoiceConnectionDisconnectReason,
    VoiceConnectionStatus,
    StreamType,
} from '@discordjs/voice';
import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { readFileSync } from 'fs';
import { Readable } from 'stream';

// Simple .env loader (no external dependencies)
try {
    const env = readFileSync('.env', 'utf-8');
    env.split('\n').forEach(line => {
        const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
        if (match) {
            const [, key, value] = match;
            if (!process.env[key]) {
                process.env[key] = value.replace(/^['\"]|['\"]$/g, ''); // remove quotes
            }
        }
    });
} catch (e) {
    // Do nothing if .env does not exist
}

// Read token from environment variable
const token = process.env.DISCORD_TOKEN;
if (!token) {
    throw new Error('DISCORD_TOKEN is not set in environment variables.');
}

// Read the fixed stream identity from environment variables.
// NUMBER defaults to an empty string (commands become play/resync/stop);
// STREAM is required — without the check the key would contain "undefined".
const number = process.env.NUMBER ?? '';
const stream = process.env.STREAM;
if (!stream) {
    throw new Error('STREAM is not set in environment variables.');
}
const STATIC_STREAM_KEY = `${stream}${number}`;
// RTSP server base URL (optimized for TopazChat, but any RTSP server works)
const RTSP_SERVER_URL = process.env.RTSP_SERVER_URL || 'rtsp://topaz.chat/live';
const STREAM_URL = `${RTSP_SERVER_URL}/${STATIC_STREAM_KEY}`;
// Low latency mode — enabled by default on this branch; set LOW_LATENCY=0 to
// disable. Without analyzeduration=0/probesize, ffmpeg buffers up to ~5s of
// stream analysis at startup and that buffer becomes permanent extra latency.
const lowLatency = process.env.LOW_LATENCY !== '0';

// Utility sleep function
function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// FFmpeg stream creator — AAC→Opus transcode with low-latency flags, output as OggOpus
// OggOpus is passed directly to discord.js without re-transcoding via prism-media
function createFFmpegStream(streamUrl: string): { stream: Readable; process: ChildProcess } {
    // Notes:
    // - -use_wallclock_as_timestamps is deliberately NOT used: stamping packets
    //   with their arrival time makes network jitter produce backward timestamps
    //   ("Queue input is backward in time" / non-monotonic DTS warnings).
    // - -max_delay 0 disables the RTSP demuxer's 0.5s reorder buffer (safe over TCP).
    // - The ogg muxer buffers up to 1s per page by default (page_duration), which
    //   becomes permanent latency on a live stream — emit 20ms pages instead.
    // - aresample=async=1 smooths RTSP timestamp jitter before the encoder.
    const ffmpeg = spawn('ffmpeg', [
        '-hide_banner',
        '-nostats',
        '-loglevel', 'warning',
        // Input-side low latency flags (must stay before -i)
        ...(lowLatency
            ? [
                  '-fflags', '+nobuffer',
                  '-flags', 'low_delay',
                  '-analyzeduration', '0',
                  '-probesize', '32K',
                  '-max_delay', '0',
              ]
            : []),
        '-rtsp_transport', 'tcp',
        '-i', streamUrl,
        '-vn',
        '-af', 'aresample=async=1',
        '-c:a', 'libopus',
        '-ar', '48000',
        '-ac', '2',
        '-b:a', '192k',
        '-application', 'audio',
        ...(lowLatency ? ['-page_duration', '20000', '-flush_packets', '1'] : []),
        '-f', 'ogg',
        'pipe:1',
    ]);
    // stderr is consumed continuously so the pipe buffer can never fill up
    // and block ffmpeg; only errors/warnings are logged.
    ffmpeg.stderr?.on('data', (d: Buffer) => {
        const msg = d.toString().trim();
        if (msg.includes('Error') || msg.includes('error') || msg.includes('Warning') || msg.includes('Discarding')) {
            console.error(`[ffmpeg] ${msg}`);
        }
    });
    ffmpeg.on('exit', (code, signal) => {
        if (code !== 0 && code !== 255 && code !== null) {
            console.warn(`[ffmpeg] exited code=${code} signal=${signal}`);
        }
    });
    return { stream: ffmpeg.stdout as Readable, process: ffmpeg };
}

// Per-guild connection state
interface GuildAudioState {
    connection: InstanceType<typeof VoiceConnection> | null;
    player: InstanceType<typeof AudioPlayerType> | null;
    ffmpegProcess: ChildProcess | null;
    streamKey: string | null;
    streamUrl: string | null;
    lastActivityTime: number;
    isPlaying: boolean;
    // Generation number of the playback session. Bumped whenever a new session
    // takes over (play/resync) or the session is stopped (stop/auto-leave);
    // stale playStream loops detect the change and exit safely.
    epoch?: number;
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
console.log(generateDependencyReport());

// Manage state for each guild
const guildAudioStates: Map<string, GuildAudioState> = new Map();

function getOrCreateGuildState(guildId: string): GuildAudioState {
    let state = guildAudioStates.get(guildId);
    if (!state) {
        state = {
            connection: null,
            player: null,
            ffmpegProcess: null,
            streamKey: null,
            streamUrl: null,
            lastActivityTime: Date.now(),
            isPlaying: false,
            epoch: 0,
        };
        guildAudioStates.set(guildId, state);
    }
    return state;
}

// SIGKILL on purpose: once nobody reads its output, ffmpeg hangs in a write and
// ignores SIGTERM. There is nothing to save, the output is a live stream.
function killFfmpeg(state: GuildAudioState): void {
    if (state.ffmpegProcess) {
        try {
            state.ffmpegProcess.kill('SIGKILL');
        } catch {
            // already dead
        }
        state.ffmpegProcess = null;
    }
}

function stopPlayer(state: GuildAudioState): void {
    if (state.player) {
        try {
            state.player.stop(true);
        } catch {
            // ignore
        }
    }
}

// Invalidate the running playStream loop and release all resources.
// The state is reset in place so stale references also observe the reset.
function stopGuildSession(state: GuildAudioState): void {
    state.epoch = (state.epoch ?? 0) + 1;
    killFfmpeg(state);
    stopPlayer(state);
    if (state.connection) {
        try {
            state.connection.destroy();
        } catch {
            // already destroyed
        }
    }
    state.connection = null;
    state.player = null;
    state.streamKey = null;
    state.streamUrl = null;
    state.lastActivityTime = Date.now();
    state.isPlaying = false;
}

// editReply can reject (expired token, API errors); never let that break playback.
async function safeEditReply(interaction: CommandInteraction | null, content: string): Promise<void> {
    if (!interaction) return;
    try {
        await interaction.editReply(content);
    } catch (err) {
        console.warn('editReply failed:', err);
    }
}

// Close code 4014: the bot was kicked or moved, or the channel was deleted.
function isKickOrMove(state: VoiceConnectionState): boolean {
    return (
        state.status === VoiceConnectionStatus.Disconnected &&
        state.reason === VoiceConnectionDisconnectReason.WebSocketClose &&
        state.closeCode === 4014
    );
}

// Join a voice channel and attach the standard recovery handler.
// A Disconnected connection may be a channel move (Discord re-signals within
// a moment) or a real kick/channel deletion — only the latter is destroyed,
// which in turn makes the playStream loop exit and clean up.
function createVoiceConnection(channel: VoiceChannel, guildId: string) {
    const connection = joinVoiceChannel({
        channelId: channel.id,
        guildId,
        adapterCreator: channel.guild.voiceAdapterCreator,
    });
    // Without a listener an 'error' event would crash the whole process
    connection.on('error', err => console.warn('voice connection error:', err.message));
    connection.on(VoiceConnectionStatus.Disconnected, async (_, newState) => {
        // After anything else (e.g. the gateway was away for a moment) waitForVoiceReady
        // joins again
        if (!isKickOrMove(newState)) return;
        try {
            await Promise.race([
                entersState(connection, VoiceConnectionStatus.Signalling, 5000),
                entersState(connection, VoiceConnectionStatus.Connecting, 5000),
            ]);
            // Reconnecting (e.g. moved to another channel) — leave it alone
        } catch {
            if (connection.state.status !== VoiceConnectionStatus.Destroyed) {
                connection.destroy();
            }
        }
    });
    return connection;
}

// Leave the channel and join again after a pause. Without the pause Discord cuts the
// new connection off most of the time (5 of 6 tries). Until then state.connection stays
// the destroyed one, so that a stop or an empty channel in the meantime is noticed.
async function rejoinVoice(
    state: GuildAudioState,
    channel: VoiceChannel,
    pause: number,
    isStale: () => boolean
): Promise<void> {
    try {
        state.connection?.destroy();
    } catch {
        // already destroyed
    }
    await sleep(pause);
    if (!isStale()) state.connection = createVoiceConnection(channel, channel.guild.id);
}

// Wait until the voice connection really works, and join again while it does not.
// When several bots enter a channel at the same moment, Discord cuts some of them off
// during the handshake (close code 4006 or 1006). The library repeats its join request,
// but Discord sends no new server details to a bot that is already in the channel, so
// the connection would stay in Signalling forever. Only leaving and joining again helps.
// Returns null if the session was stopped or the bot was kicked in the meantime.
async function waitForVoiceReady(
    state: GuildAudioState,
    key: string,
    isStale: () => boolean
): Promise<InstanceType<typeof VoiceConnection> | null> {
    for (let attempt = 1; ; attempt++) {
        const connection = state.connection;
        const deadline = Date.now() + 10000;
        for (;;) {
            if (isStale() || !connection) return null;
            const { status } = connection.state;
            if (status === VoiceConnectionStatus.Ready) return connection;
            if (status === VoiceConnectionStatus.Destroyed) return null;
            // rejoinAttempts > 0: the connection was cut off, waiting longer is no use
            const cutOff = status === VoiceConnectionStatus.Signalling && connection.rejoinAttempts > 0;
            // Never join again after a kick: the Disconnected handler is about to decide
            if (!isKickOrMove(connection.state) && (cutOff || Date.now() > deadline)) break;
            await sleep(100);
        }

        const { status } = connection.state;
        const channel = client.channels.cache.get(connection.joinConfig.channelId ?? '');
        if (channel?.type !== ChannelType.GuildVoice) {
            console.warn(`[${key}] voice connection stuck in ${status}, the channel is gone`);
            connection.destroy();
            return null;
        }
        console.warn(`[${key}] voice connection stuck in ${status}, joining again (attempt ${attempt})`);
        // The random part keeps several bots from colliding again
        await rejoinVoice(state, channel, Math.min(attempt, 30) * 1000 + Math.random() * 2000, isStale);
    }
}

// Wait until the stream ends (player goes Idle). A single overall timeout would
// cut off healthy long-running streams, so wake up every 5s just to re-check.
async function waitForPlaybackEnd(
    player: InstanceType<typeof AudioPlayerType>,
    isStale: () => boolean
): Promise<void> {
    for (;;) {
        try {
            await entersState(player, AudioPlayerStatus.Idle, 5000);
            return;
        } catch {
            if (isStale()) return; // session was superseded
            if (player.state.status === AudioPlayerStatus.Playing) continue; // still playing fine
            return; // auto-paused because the voice connection was lost — let the caller retry
        }
    }
}

// Fire-and-forget launcher for playStream. Always go through here: an uncaught
// rejection would otherwise crash the whole process.
function startPlayStream(
    state: GuildAudioState,
    interaction: CommandInteraction | null,
    isResync = false
): void {
    playStream(state, interaction, isResync).catch(err => {
        console.error('playStream failed:', err);
    });
}

// Unified command handler
client.on('interactionCreate', async (interaction) => {
    try {
        if (!interaction.isChatInputCommand() || !interaction.guildId) return;
        const guildId = interaction.guildId;
        const member = interaction.member as GuildMember;
        const voiceChannel = member.voice.channel;
        const state = getOrCreateGuildState(guildId);

        // play command
        if (interaction.commandName === `play${number}`) {
            try {
                await interaction.deferReply();
            } catch {
                return;
            }
            if (!voiceChannel || voiceChannel.type !== ChannelType.GuildVoice) {
                await interaction.editReply('Please join a voice channel.');
                return;
            }
            const vc = voiceChannel as VoiceChannel;
            if (!vc.joinable || !vc.speakable) {
                await interaction.editReply('Cannot join or speak in the voice channel.');
                return;
            }
            if (state.isPlaying) {
                await interaction.editReply('Already playing.');
                return;
            }
            if (!state.connection || state.connection.state.status === VoiceConnectionStatus.Destroyed) {
                state.connection = createVoiceConnection(vc, guildId);
            }
            state.streamKey = STATIC_STREAM_KEY;
            state.streamUrl = STREAM_URL;
            startPlayStream(state, interaction);
        }
        // resync command (force reload stream)
        else if (interaction.commandName === `resync${number}`) {
            try {
                await interaction.deferReply();
            } catch {
                return;
            }
            if (!voiceChannel || voiceChannel.type !== ChannelType.GuildVoice) {
                await interaction.editReply('Please join a voice channel.');
                return;
            }
            const vc = voiceChannel as VoiceChannel;

            // Fully stop the current session before recreating the connection. The new
            // epoch ends the running playStream loop and tells whether something else
            // (stop, another resync, empty channel) took over during the pause.
            const epoch = (state.epoch ?? 0) + 1;
            state.epoch = epoch;
            killFfmpeg(state);
            stopPlayer(state);
            await rejoinVoice(state, vc, state.connection ? 1000 : 0, () => state.epoch !== epoch);
            if (state.epoch !== epoch) {
                await interaction.editReply('Cancelled.');
                return;
            }
            state.streamKey = STATIC_STREAM_KEY;
            state.streamUrl = STREAM_URL;
            startPlayStream(state, interaction, true);
        }
        // stop command
        else if (interaction.commandName === `stop${number}`) {
            try {
                await interaction.deferReply();
            } catch {
                return;
            }
            const key = state.streamKey;
            const hadConnection = !!state.connection;
            stopGuildSession(state);
            if (hadConnection) console.log(`[${key}] stopped by user`);
            await interaction.editReply(hadConnection ? 'Destroyed.' : 'Not in a voice channel.');
        }
    } catch (e) {
        console.error('interaction error', e);
    }
});

// Stream playback, auto-reconnect, and auto-disconnect logic
async function playStream(
    state: GuildAudioState,
    interaction: CommandInteraction | null,
    isResync = false
) {
    // Take ownership of this state. If epoch changes later, a newer session has
    // replaced this one and this loop must exit without touching anything.
    const epoch = (state.epoch ?? 0) + 1;
    state.epoch = epoch;
    const isStale = () => state.epoch !== epoch;

    if (!state.connection || !state.streamUrl || !state.streamKey) return;
    const key = state.streamKey;

    state.isPlaying = true;
    try {
        let first = true;
        let notified = false;
        while (true) {
            const connection = await waitForVoiceReady(state, key, isStale);
            if (!connection || isStale()) break;

            // By default 5 missed frames (100 ms) end the playback, and gaps like that are
            // normal while a live stream starts. A finished stream is noticed at once anyway.
            const player = createAudioPlayer({ behaviors: { maxMissedFrames: 50 } });
            player.on('error', err => console.warn(`[${key}] player error:`, err.message));

            let retryDelay = 5000;
            const { stream: ffmpegStream, process: ffmpegProc } = createFFmpegStream(state.streamUrl);

            // Nothing between the start of ffmpeg and this try, or it could be left behind
            try {
                state.ffmpegProcess = ffmpegProc;
                player.play(createAudioResource(ffmpegStream, { inputType: StreamType.OggOpus }));
                state.player = player;
                connection.subscribe(player);
                state.lastActivityTime = Date.now();

                await entersState(player, AudioPlayerStatus.Playing, 5000);

                // Confirm stable playback for 1.5s (Idle: the stream stopped,
                // AutoPaused: the voice connection was lost)
                await sleep(1500);
                if (player.state.status !== AudioPlayerStatus.Playing) {
                    throw new Error('Playback stopped immediately');
                }

                state.lastActivityTime = Date.now();

                if (first) {
                    if (!notified) {
                        await safeEditReply(interaction, `Playing ${key}.`);
                        notified = true;
                    }
                    if (isResync) {
                        console.log(`[${key}] resynced`);
                    }
                    first = false;
                } else {
                    console.log(`[${key}] autoresumed`);
                }
                console.log(`[${key}] playing`);

                // Wait for the stream to end (no overall cap — a healthy stream
                // may play for days)
                await waitForPlaybackEnd(player, isStale);
                state.lastActivityTime = Date.now();
                if (!isStale()) console.log(`[${key}] stream ended`);
            } catch (e) {
                if (isStale()) break;
                retryDelay = 10000;
                if (first && !notified) {
                    await safeEditReply(interaction, `${key} is autoresuming...`);
                    notified = true;
                }
                console.warn(`[${key}] stream not stable (player ${player.state.status}):`, e instanceof Error ? e.message : e);
            } finally {
                // Make sure the ffmpeg and the player of this iteration are gone before
                // the pause (prevents piling up processes across retries, see killFfmpeg)
                try {
                    ffmpegProc.kill('SIGKILL');
                } catch {
                    // already dead
                }
                if (state.ffmpegProcess === ffmpegProc) state.ffmpegProcess = null;
                player.stop(true);
            }

            if (
                isStale() ||
                !state.connection ||
                state.connection.state.status === VoiceConnectionStatus.Destroyed
            ) {
                break;
            }
            console.log(`[${key}] autoresuming`);
            await sleep(retryDelay);
        }
    } finally {
        // Only clear the flag if this session is still the latest one
        if (!isStale()) state.isPlaying = false;
    }
}

// The target voice channel ID to monitor
const TARGET_VOICE_CHANNEL_ID = process.env.TARGET_VOICE_CHANNEL_ID || "";

// Enter the target channel and start the stream, unless this bot is playing already.
// Other bots in the channel do not matter: several bots may serve the same channel.
function autoJoin(channel: VoiceChannel): void {
    const guildId = channel.guild.id;
    const state = getOrCreateGuildState(guildId);
    if (state.isPlaying) return;
    if (!state.connection || state.connection.state.status === VoiceConnectionStatus.Destroyed) {
        state.connection = createVoiceConnection(channel, guildId);
    }
    state.streamKey = STATIC_STREAM_KEY;
    state.streamUrl = STREAM_URL;
    startPlayStream(state, null);
}

// Enter the target channel if somebody is in there already; the voiceStateUpdate
// event only tells about people who come later.
function joinIfOccupied(): void {
    const channel = client.channels.cache.get(TARGET_VOICE_CHANNEL_ID);
    if (channel?.type === ChannelType.GuildVoice && channel.members.some(m => !m.user.bot)) {
        autoJoin(channel);
    }
}

// Listen for voice state updates
client.on('voiceStateUpdate', async (oldState, newState) => {
    try {
        if (!TARGET_VOICE_CHANNEL_ID) return;

        // 1. When a user joins the target voice channel
        if (
            newState.channelId === TARGET_VOICE_CHANNEL_ID && // Joined the target channel
            oldState.channelId !== TARGET_VOICE_CHANNEL_ID && // Was not in the target channel before
            !newState.member?.user.bot // Ignore bot's own join/leave
        ) {
            const channel = newState.channel;
            if (channel?.type === ChannelType.GuildVoice) autoJoin(channel);
        }

        // 2. When a user leaves the target voice channel
        if (
            oldState.channelId === TARGET_VOICE_CHANNEL_ID && // Left the target channel
            newState.channelId !== TARGET_VOICE_CHANNEL_ID // Is not in the target channel anymore
        ) {
            const channel = oldState.channel;
            if (!channel || channel.type !== ChannelType.GuildVoice) return;

            // If there are no non-bot members left, bot leaves the channel
            const nonBotMembers = channel.members.filter(m => !m.user.bot);
            if (nonBotMembers.size === 0) {
                const guildId = channel.guild.id;
                const state = guildAudioStates.get(guildId);
                if (state && state.connection) {
                    const key = state.streamKey;
                    stopGuildSession(state);
                    console.log(`[${key}] auto-disconnected (empty channel)`);
                }
            }
        }
    } catch (e) {
        console.error('voiceStateUpdate error', e);
    }
});

// 'clientReady' replaces the deprecated 'ready' event (discord.js v14.22+ / v15)
client.once('clientReady', () => {
    console.log(`Logged in as ${client.user?.tag}! client ready...`);
    joinIfOccupied(); // e.g. after the daily restart
});

// The data of the server came later: after an outage, or with a new gateway session
client.on('guildAvailable', guild => {
    if (client.isReady() && guild.channels.cache.has(TARGET_VOICE_CHANNEL_ID)) joinIfOccupied();
});

// Graceful shutdown (PM2 sends SIGINT on stop/restart): stop all guild
// sessions so no ffmpeg processes or voice connections are left behind.
function shutdownAllGuilds(): void {
    for (const state of guildAudioStates.values()) {
        stopGuildSession(state);
    }
    guildAudioStates.clear();
}

const shutdown = (signal: NodeJS.Signals) => {
    console.log(`Received ${signal}, shutting down...`);
    shutdownAllGuilds();
    void client.destroy().finally(() => process.exit(0));
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

client.login(token);
