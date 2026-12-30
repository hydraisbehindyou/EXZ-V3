require('dotenv').config();

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const ffmpegPath = require('ffmpeg-static');
let ytdlp = null;
try {
  ytdlp = require('yt-dlp-exec');
} catch (err) {
  console.warn('yt-dlp-exec not available; YouTube/Spotify links will be disabled:', err.message);
}

const { Client: SelfClient, Intents } = require('discord.js-selfbot-v13');
const { Client: BotClient, GatewayIntentBits } = require('discord.js');
// Selfbot library is aliased in package.json to a maintained fork with better
// client identity (device / super-properties). Prefer cache over REST fetches.
const { spawn } = require('child_process');

const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  entersState,
  VoiceConnectionStatus,
  AudioPlayerStatus,
  StreamType,
  getVoiceConnection,
} = require('@discordjs/voice');

process.env.FFMPEG_PATH = ffmpegPath;

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : __dirname;

// Never fall back to a hard-coded password on a public deployment: generate a
// random one per boot and print it to the logs when PANEL_PASSWORD is missing.
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || (() => {
  const generated = crypto.randomBytes(9).toString('base64url');
  console.warn(`PANEL_PASSWORD is not set — generated temporary password for this run: ${generated}`);
  return generated;
})();

function parseTokenConfig(env = process.env) {
  const normalize = (value) => String(value || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  const unique = (items) => Array.from(new Set(items));

  return {
    botTokens: unique([
      ...normalize(env.BOT_TOKENS),
      ...normalize(env.DISCORD_BOT_TOKEN),
    ]),
    selfBotTokens: unique([
      ...normalize(env.SELF_BOT_TOKENS),
      ...normalize(env.DISCORD_SELF_BOT_TOKEN),
    ]),
  };
}

const { botTokens, selfBotTokens } = parseTokenConfig();
const tokenEntries = [
  ...botTokens.map((token, i) => ({ token, kind: 'bot', name: `Bot ${i + 1}` })),
  ...selfBotTokens.map((token, i) => ({ token, kind: 'selfbot', name: `Self Bot ${i + 1}` })),
];

if (!tokenEntries.length) {
  console.error('No bot or self-bot tokens found. Set BOT_TOKENS or SELF_BOT_TOKENS (comma-separated) in .env.');
  process.exit(1);
}

const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const ALL_SOUNDS_DIR = path.join(UPLOADS_DIR, 'all');
const LOG_FILE = path.join(DATA_DIR, 'activity-log.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'bot-settings.json');
const SOUNDS_MANIFEST_FILE = path.join(DATA_DIR, 'sounds-manifest.json');
const MAX_VOLUME = 5000.0; // Slider top: full loudness
const VOLUME_RANGE_DB = 30; // How far the slider turns down from the top
const MAX_LOG_ENTRIES = 500;
const MAX_RECONNECT_ATTEMPTS = 5;

if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
if (!fs.existsSync(ALL_SOUNDS_DIR)) fs.mkdirSync(ALL_SOUNDS_DIR, { recursive: true });

let soundsManifest = { all: [], bots: {} };
try {
  if (fs.existsSync(SOUNDS_MANIFEST_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(SOUNDS_MANIFEST_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      soundsManifest = {
        all: Array.isArray(parsed.all) ? parsed.all : [],
        bots: parsed.bots && typeof parsed.bots === 'object' ? parsed.bots : {},
      };
    }
  }
} catch (err) {
  console.error('Could not read sounds-manifest.json, starting fresh:', err.message);
}

function saveSoundsManifest() {
  const out = {
    all: allSounds,
    bots: { ...soundsManifest.bots },
  };
  if (bots && bots.length) {
    for (const bot of bots) {
      out.bots[bot.id] = bot.sounds;
    }
  }
  soundsManifest = out;
  fs.writeFile(SOUNDS_MANIFEST_FILE, JSON.stringify(out, null, 2), () => {});
}

function syncSoundsFromDir(dir, manifestEntries = []) {
  const onDisk = new Set();
  try {
    for (const filename of fs.readdirSync(dir)) {
      onDisk.add(filename);
    }
  } catch {
    return [];
  }

  const result = [];
  const seen = new Set();
  for (const entry of manifestEntries) {
    if (entry && entry.filename && onDisk.has(entry.filename) && !seen.has(entry.filename)) {
      seen.add(entry.filename);
      result.push(entry);
    }
  }
  for (const filename of onDisk) {
    if (!seen.has(filename)) {
      const ext = path.extname(filename);
      const id = path.basename(filename, ext);
      result.push({ id, name: id, filename, ext });
    }
  }
  return result;
}

let allSounds = [];
function loadAllSounds() {
  allSounds = syncSoundsFromDir(ALL_SOUNDS_DIR, soundsManifest.all);
}
loadAllSounds();

// ---------- Persisted per-bot settings ----------

let botSettings = {};
try {
  if (fs.existsSync(SETTINGS_FILE)) {
    botSettings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  }
} catch (err) {
  console.error('Could not read bot-settings.json, starting fresh:', err.message);
  botSettings = {};
}

function migrateLegacySettings() {
  for (const [botId, saved] of Object.entries(botSettings)) {
    if (!saved || typeof saved !== 'object') continue;

    if (typeof saved.volume === 'number') {
      saved.volume = Math.min(Math.max(saved.volume, 0), MAX_VOLUME);
    }
  }

  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(botSettings, null, 2));
}

migrateLegacySettings();

function saveSettings() {
  const sourceBots = (bots && bots.length)
    ? bots
    : Object.entries(botSettings).map(([id, saved]) => ({
        id,
        volume: typeof saved.volume === 'number' ? clampVolume(saved.volume) : 100,
        loop: !!saved.loop,
        bassBoost: !!saved.bassBoost,
        distortion: !!saved.distortion,
        amplify: !!saved.amplify,
        playOnJoinSoundId: saved.playOnJoinSoundId || null,
        autoResume: saved.autoResume ?? true,
        lastGuildId: saved.lastGuildId || null,
        lastChannelId: saved.lastChannelId || null,
        currentSoundId: saved.currentSoundId || null,
        currentSoundShared: !!saved.currentSoundShared,
        currentStream: saved.currentStream || null,
        wasConnected: !!saved.wasConnected,
        wasPlaying: !!saved.wasPlaying,
      }));

  const out = {};
  for (const bot of sourceBots) {
    out[bot.id] = {
      volume: clampVolume(bot.volume),
      loop: !!bot.loop,
      bassBoost: !!bot.bassBoost,
      distortion: !!bot.distortion,
      amplify: !!bot.amplify,
      playOnJoinSoundId: bot.playOnJoinSoundId || null,
      autoResume: bot.autoResume ?? true,
      lastGuildId: bot.lastGuildId || null,
      lastChannelId: bot.lastChannelId || null,
      currentSoundId: bot.currentSoundId || null,
      currentSoundShared: !!bot.currentSoundShared,
      currentStream: bot.currentStream || null,
      wasConnected: !!bot.wasConnected,
      wasPlaying: !!bot.wasPlaying,
    };
  }
  fs.writeFile(SETTINGS_FILE, JSON.stringify(out, null, 2), () => {});
}

// ---------- Persisted activity log ----------

let activityLog = [];
try {
  if (fs.existsSync(LOG_FILE)) {
    activityLog = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'));
  }
} catch (err) {
  console.error('Could not read activity log, starting fresh:', err.message);
  activityLog = [];
}

function addLog(botName, message, ok = true) {
  const entry = { time: new Date().toISOString(), botName, message, ok };
  activityLog.unshift(entry);
  if (activityLog.length > MAX_LOG_ENTRIES) activityLog.length = MAX_LOG_ENTRIES;
  fs.writeFile(LOG_FILE, JSON.stringify(activityLog), () => {});
  console.log(`[${botName}] ${message}`);
  return entry;
}

// ---------- Bot registry ----------

let bots = [];
if (require.main === module) {
  let selfbotLoginIdx = 0;
  bots = tokenEntries.map(({ token, kind, name }, i) => {
    const id = `${kind === 'selfbot' ? 'selfbot' : 'bot'}${i + 1}`;
    const client =
      kind === 'selfbot'
        ? new SelfClient({
            // Minimal intents; user accounts do not use bot-style privileged intents.
            // checkUpdate false avoids an extra version check request on login.
            checkUpdate: false,
            // Prefer desktop identity so X-Super-Properties / UA match a real client
            // more closely than the library default. Helps reduce immediate invalidation.
            device: 'desktop',
            intents: [Intents.FLAGS.GUILDS, Intents.FLAGS.GUILD_VOICE_STATES],
          })
        : new BotClient({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
    const player = createAudioPlayer();

    const saved = botSettings[id] || {};

    const bot = {
      id,
      name,
      kind,
      token,
      client,
      player,
      lastGuildId: saved.lastGuildId || null,
      lastChannelId: saved.lastChannelId || null,
      sounds: [],
      volume: typeof saved.volume === 'number' ? clampVolume(saved.volume) : MAX_VOLUME,
      loop: !!saved.loop,
      bassBoost: saved.bassBoost ?? true,
      amplify: saved.amplify ?? true,
      distortion: !!saved.distortion,
      playOnJoinSoundId: saved.playOnJoinSoundId || null,
      autoResume: saved.autoResume ?? true,
      manualDisconnect: false,
      reconnectAttempts: 0,
      currentSoundId: saved.currentSoundId || null,
      currentSoundShared: !!saved.currentSoundShared,
      currentStream: saved.currentStream || null,
      wasConnected: !!saved.wasConnected,
      wasPlaying: !!saved.wasPlaying,
      nowPlaying: null,
      muted: false,
      ready: false,
      ffmpeg: null,
    };

    const dir = botSoundsDir(bot);
    bot.sounds = syncSoundsFromDir(dir, soundsManifest.bots[bot.id] || []);

    player.on('error', (err) => addLog(bot.name, `Audio player error: ${err.message}`, false));

    // Looping is handled inside a single ffmpeg process (-stream_loop -1), so
    // there is nothing to replay here; avoid re-spawning on Idle (caused gaps).
    player.on(AudioPlayerStatus.Idle, () => {
      if (!bot.loop) {
        bot.currentSoundId = null;
        bot.currentStream = null;
        bot.nowPlaying = null;
        bot.wasPlaying = false;
        saveSettings();
      }
    });

    client.once('ready', () => {
      bot.ready = true;
      addLog(bot.name, `Logged in as ${client.user.tag}`);

      if (bot.autoResume && bot.wasConnected && bot.lastGuildId && bot.lastChannelId) {
        // Delay auto-resume for self-bots so voice joins don't fire immediately on READY.
        const resumeDelayMs = kind === 'selfbot' ? 4500 + Math.floor(Math.random() * 3500) : 500;
        setTimeout(async () => {
          if (bot.manualDisconnect) return;
          try {
            const skipPlayOnJoin = bot.wasPlaying && (!!bot.currentSoundId || !!(bot.currentStream && bot.currentStream.url));
            await joinChannel(bot, bot.lastGuildId, bot.lastChannelId, { skipPlayOnJoin });
            addLog(bot.name, 'Restored voice connection after restart.');
            if (bot.wasPlaying) {
              if (bot.currentSoundId) {
                await playSound(bot, bot.currentSoundId, undefined, undefined, undefined, undefined, undefined, bot.currentSoundShared);
                addLog(bot.name, `Resumed saved sound after restart.`);
              } else if (bot.currentStream && bot.currentStream.url) {
                await playLiveUrl(bot, bot.currentStream.url);
                addLog(bot.name, `Resumed "${bot.currentStream.title || bot.currentStream.url}" after restart.`);
              }
            }
          } catch (err) {
            addLog(bot.name, `Auto-resume after restart failed: ${err.message}`, false);
          }
        }, resumeDelayMs);
      }
    });
    client.on('error', (err) => addLog(bot.name, `Client error: ${err.message}`, false));

    const loginDelayMs = kind === 'selfbot' ? (selfbotLoginIdx++) * 3500 + (selfbotLoginIdx > 1 ? Math.floor(Math.random() * 1500) : 0) : 0;
    setTimeout(() => {
      client.login(token).catch((err) => {
        const msg = /invalid token|401/i.test(err.message)
          ? `Login failed: ${err.message} (Discord invalidated/reset this token — generate a fresh token and avoid frequent restarts from cloud IPs.)`
          : `Login failed: ${err.message}`;
        addLog(bot.name, msg, false);
      });
    }, loginDelayMs);

    return bot;
  });
}

function getBot(id) {
  const bot = bots.find((b) => b.id === id);
  if (!bot) throw new Error(`Unknown bot id "${id}".`);
  return bot;
}

async function ensureBotReady(bot) {
  if (bot.client.readyAt || bot.ready) return;
  await Promise.race([
    new Promise((resolve) => bot.client.once('ready', resolve)),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`Bot ${bot.name} did not become ready in time.`)), 20_000);
    }),
  ]);
}

function botSoundsDir(bot) {
  const dir = path.join(UPLOADS_DIR, bot.id);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------- Voice helpers ----------

async function joinChannel(bot, guildId, channelId, { skipPlayOnJoin = false } = {}) {
  await ensureBotReady(bot);
  let guild = bot.client.guilds.cache.get(guildId);
  if (!guild) guild = await bot.client.guilds.fetch(guildId);
  let channel = guild.channels.cache.get(channelId);
  if (!channel) channel = await guild.channels.fetch(channelId);
  if (!channel || !isVoiceChannel(channel)) {
    throw new Error('That channel ID is not a voice or stage channel in that server.');
  }

  const existing = getVoiceConnection(guildId, bot.id);
  if (
    existing &&
    existing.state.status === VoiceConnectionStatus.Ready &&
    existing.joinConfig.channelId === channel.id
  ) {
    // Already connected to this channel: keep the connection (and any
    // playing sound) instead of tearing it down.
    existing.subscribe(bot.player);
    bot.lastGuildId = guildId;
    bot.lastChannelId = channelId;
    bot.manualDisconnect = false;
    return channel;
  }
  if (existing) {
    existing.destroy();
  }

  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: false,
    group: bot.id,
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
  } catch (err) {
    connection.destroy();
    throw err;
  }
  connection.subscribe(bot.player);

  connection.on('error', (err) => {
    addLog(bot.name, `Voice connection error: ${err.message}`, false);
  });

  bot.lastGuildId = guildId;
  bot.lastChannelId = channelId;
  bot.wasConnected = true;
  bot.manualDisconnect = false;
  bot.reconnectAttempts = 0;
  saveSettings();

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    if (bot.manualDisconnect) return;

    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      if (bot.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        addLog(bot.name, 'Gave up reconnecting after repeated failures.', false);
        connection.destroy();
        return;
      }
      bot.reconnectAttempts += 1;
      addLog(bot.name, `Voice connection dropped — reconnect attempt ${bot.reconnectAttempts}...`, false);
      try {
        await joinChannel(bot, bot.lastGuildId, bot.lastChannelId);
        addLog(bot.name, 'Reconnected successfully.');
      } catch (err) {
        addLog(bot.name, `Reconnect attempt failed: ${err.message}`, false);
      }
    }
  });

  if (!skipPlayOnJoin && bot.playOnJoinSoundId) {
    playSound(bot, bot.playOnJoinSoundId).catch((err) =>
      addLog(bot.name, `Play-on-join failed: ${err.message}`, false)
    );
  }

  return channel;
}

function disconnect(bot, explicitGuildId) {
  bot.manualDisconnect = true;
  bot.wasConnected = false;
  stopSound(bot);
  const guildId = bot.lastGuildId || explicitGuildId;
  const connection = getVoiceConnection(guildId || undefined, bot.id);
  if (connection) {
    connection.destroy();
    return true;
  }
  return false;
}

async function playSound(bot, soundId, volumeOverride, loopOverride, bassBoostOverride, distortionOverride, amplifyOverride, useSharedLibrary) {
  await ensureBotReady(bot);

  const sound = useSharedLibrary
    ? allSounds.find((s) => s.id === soundId)
    : bot.sounds.find((s) => s.id === soundId);
  if (!sound) throw new Error('That sound was not found in the sound library.');

  const filePath = useSharedLibrary
    ? path.join(ALL_SOUNDS_DIR, sound.filename)
    : path.join(botSoundsDir(bot), sound.filename);
  if (!fs.existsSync(filePath)) throw new Error('Sound file is missing on disk.');

  if (typeof volumeOverride === 'number') bot.volume = clampVolume(volumeOverride);
  if (typeof loopOverride === 'boolean') bot.loop = loopOverride;
  if (typeof bassBoostOverride === 'boolean') bot.bassBoost = bassBoostOverride;
  if (typeof distortionOverride === 'boolean') bot.distortion = distortionOverride;
  if (typeof amplifyOverride === 'boolean') bot.amplify = amplifyOverride;

  bot.currentSoundId = soundId;
  bot.currentSoundShared = !!useSharedLibrary;
  bot.currentStream = null;
  bot.wasPlaying = true;
  bot.nowPlaying = { title: sound.name, source: 'library', isStream: false };
  saveSettings();

  const connection = getVoiceConnection(bot.lastGuildId || undefined, bot.id);
  if (!connection) {
    throw new Error('Join a voice channel before trying to play music.');
  }

  killFfmpeg(bot);
  const resource = createFilteredResource(filePath, bot);

  // bot.volume is a percentage (0–5000); @discordjs/voice expects a linear factor (0–50).
  // Volume is applied in the ffmpeg filter chain (limited, no clipping), not inline.
  bot.muted = false;
  bot.player.play(resource);
  await entersState(bot.player, AudioPlayerStatus.Playing, 10_000);
}

function normalizeSpotifyUrl(rawUrl) {
  if (rawUrl.startsWith('spotify:track:')) {
    const trackId = rawUrl.split(':')[2];
    return `https://open.spotify.com/track/${trackId}`;
  }
  return rawUrl;
}

async function fetchSpotifyTrackQuery(spotifyUrl) {
  const normalized = normalizeSpotifyUrl(spotifyUrl);
  let title = '';
  let artist = '';

  try {
    const oembedRes = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(normalized)}`);
    if (oembedRes.ok) {
      const data = await oembedRes.json();
      if (data && data.title) title = data.title;
    }
  } catch {
    // Fall back to page metadata.
  }

  try {
    const pageRes = await fetch(normalized, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; EXZ-V4/1.0)' },
    });
    if (pageRes.ok) {
      const html = await pageRes.text();
      const descMatch = html.match(/<meta\s+property=["']og:description["']\s+content=["']([^"']+)["']/i)
        || html.match(/<meta\s+name=["']description["']\s+content=["']([^"']+)["']/i);
      if (descMatch && descMatch[1]) {
        const parts = descMatch[1].split('·').map((s) => s.trim());
        if (parts[0] && !parts[0].toLowerCase().includes('listen to')) {
          artist = parts[0];
        }
      }
      if (!title) {
        const titleMatch = html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i);
        if (titleMatch && titleMatch[1]) title = titleMatch[1];
      }
    }
  } catch {
    // Ignore HTML scrape errors if oEmbed worked.
  }

  if (!title) {
    throw new Error('Could not read track details from that Spotify link.');
  }
  return artist ? `${title} ${artist}` : title;
}

async function resolveAudioSource(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) throw new Error('Please provide a link.');

  let parsed;
  try {
    parsed = new URL(normalizeSpotifyUrl(trimmed));
  } catch {
    throw new Error('Invalid URL. Paste a full https:// link from YouTube, Spotify, or an audio stream.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// links are supported.');
  }

  const host = parsed.hostname.toLowerCase();
  const isSpotify = host.includes('spotify.com');
  const isYouTube = host.includes('youtube.com') || host === 'youtu.be' || host.endsWith('.youtu.be');

  if (isSpotify) {
    if (!ytdlp) throw new Error('yt-dlp is not available on this server.');
    const query = await fetchSpotifyTrackQuery(trimmed);
    const info = await ytdlp(`ytsearch1:${query}`, {
      dumpSingleJson: true,
      format: 'bestaudio/best',
      noPlaylist: true,
      noWarnings: true,
    });
    const entry = Array.isArray(info?.entries) ? info.entries[0] : info;
    if (!entry || !entry.url) {
      throw new Error(`Could not find a playable stream for "${query}".`);
    }
    return {
      streamUrl: entry.url,
      title: entry.title || query,
      source: 'spotify',
      originalUrl: trimmed,
      isLive: !!entry.is_live,
    };
  }

  if (isYouTube) {
    if (!ytdlp) throw new Error('yt-dlp is not available on this server.');
    const info = await ytdlp(trimmed, {
      dumpSingleJson: true,
      format: 'bestaudio/best',
      noPlaylist: true,
      noWarnings: true,
    });
    if (!info || !info.url) {
      throw new Error('Could not extract an audio stream from that YouTube link.');
    }
    return {
      streamUrl: info.url,
      title: info.title || 'YouTube Audio',
      source: 'youtube',
      originalUrl: trimmed,
      isLive: !!info.is_live,
    };
  }

  const fallbackName = decodeURIComponent(path.basename(parsed.pathname) || parsed.hostname);
  return {
    streamUrl: trimmed,
    title: fallbackName || 'Live Audio Stream',
    source: 'url',
    originalUrl: trimmed,
    isLive: true,
  };
}

function transcodeUrlToFile(streamUrl, destPath) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-reconnect',
        '1',
        '-reconnect_streamed',
        '1',
        '-reconnect_delay_max',
        '5',
        '-i',
        streamUrl,
        '-vn',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '192k',
        '-y',
        destPath,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
    });
  });
}

async function saveResolvedToLibrary(targetBotOrAll, resolved) {
  const id = `s${Date.now()}${Math.round(Math.random() * 1e4)}`;
  const ext = '.mp3';
  const filename = `${id}${ext}`;
  const isShared = targetBotOrAll === 'all';
  const dir = isShared ? ALL_SOUNDS_DIR : botSoundsDir(targetBotOrAll);
  const destPath = path.join(dir, filename);

  await transcodeUrlToFile(resolved.streamUrl, destPath);
  const sound = {
    id,
    name: resolved.title,
    filename,
    ext,
    sourceUrl: resolved.originalUrl,
    sourceType: resolved.source,
    savedAt: new Date().toISOString(),
  };

  if (isShared) {
    allSounds.push(sound);
  } else {
    targetBotOrAll.sounds.push(sound);
  }
  saveSoundsManifest();
  return sound;
}

async function playLiveUrl(bot, rawUrl, resolvedOverride = null) {
  await ensureBotReady(bot);

  const connection = getVoiceConnection(bot.lastGuildId || undefined, bot.id);
  if (!connection) {
    throw new Error('Join a voice channel before trying to play music.');
  }

  const resolved = resolvedOverride || (await resolveAudioSource(rawUrl));

  bot.currentSoundId = null;
  bot.currentSoundShared = false;
  bot.currentStream = {
    url: resolved.originalUrl,
    title: resolved.title,
    source: resolved.source,
  };
  bot.wasPlaying = true;
  bot.nowPlaying = {
    title: resolved.title,
    source: resolved.source,
    url: resolved.originalUrl,
    isStream: true,
    isLive: !!resolved.isLive,
  };
  saveSettings();

  killFfmpeg(bot);
  const resource = createFilteredResource(resolved.streamUrl, bot, 0, {
    isStream: true,
    isLive: !!resolved.isLive,
  });

  bot.muted = false;
  bot.player.play(resource);
  await entersState(bot.player, AudioPlayerStatus.Playing, 15_000);
  return resolved;
}

function killFfmpeg(bot) {
  const child = bot.ffmpeg;
  bot.ffmpeg = null;
  if (child && child.exitCode === null && !child.killed) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Process already gone.
    }
  }
}

function buildAudioFilters(bot, startSeconds = 0) {
  const volume = clampVolume(bot.volume);
  const filters = [
    // Resume point when settings change mid-playback.
    ...(startSeconds > 0 ? [`atrim=start=${startSeconds.toFixed(3)}`, 'asetpts=PTS-STARTPTS'] : []),
    // High-precision resampling to 48 kHz (Discord's native rate), 32-bit internal precision
    'aresample=48000:resampler=soxr:precision=28',
    'volume=30dB:precision=double',
  ];

  // Deep, hard-hitting bass boost: shelf + sub-bass peak
  if (bot.bassBoost) {
    filters.push('bass=g=18:f=90:w=0.7', 'equalizer=f=55:t=q:w=1:g=8');
  }

  // Optional heavy distortion / audio crunch (disturbance) if enabled
  if (bot.distortion) {
    filters.push('acrusher=bits=8:mode=log:aa=1');
  }

  // Crisp treble extension
  filters.push('treble=g=4');

  // Compress then brickwall-limit last, so boosts above never clip the output.
  filters.push(
    'acompressor=threshold=-14dB:ratio=3:attack=5:release=60:makeup=4',
    'alimiter=limit=0.99:attack=2:release=30:level=disabled'
  );

  // Amplify: drive into a soft clipper for extra loudness beyond the limiter.
  if (bot.amplify) {
    filters.push('volume=12dB', 'asoftclip=type=tanh');
  }

  // The slider goes last, so the limiter cannot cancel it out. 0% is silent.
  const trimDb = VOLUME_RANGE_DB * (volume / MAX_VOLUME - 1);
  filters.push(volume === 0 ? 'volume=0' : `volume=${trimDb.toFixed(2)}dB`);

  return filters;
}

function createFilteredResource(filePath, bot, startSeconds = 0, { isStream = false, isLive = false } = {}) {
  const filters = buildAudioFilters(bot, startSeconds);
  const isHttp = isStream || /^https?:\/\//i.test(filePath);

  const ffmpegProcess = spawn(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      ...(isHttp ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5'] : []),
      ...(bot.loop && !isLive ? ['-stream_loop', '-1'] : []),

      '-i',
      filePath,

      '-map',
      '0:a:0',
      '-vn',
      '-sn',
      '-dn',

      '-af',
      filters.join(','),

      '-ac',
      '2',
      '-ar',
      '48000',
      // Opus is the only codec voice channels accept. Keep it at 256k: at higher
      // rates loud audio yields packets the Ogg demuxer drops, so nothing plays.
      '-c:a',
      'libopus',
      '-b:a',
      '256k',
      '-vbr',
      'on',
      '-application',
      'audio',
      '-compression_level',
      '10',
      '-frame_duration',
      '20',
      '-f',
      'ogg',
      'pipe:1',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  ffmpegProcess.stderr.on('data', (chunk) => {
    const message = chunk.toString().trim();
    if (message) {
      console.error(`[ffmpeg:${bot.name}] ${message}`);
    }
  });

  ffmpegProcess.stdout.on('error', (err) => {
    // Premature close is expected when we kill ffmpeg to stop or restart a sound.
    if (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      addLog(bot.name, `FFmpeg output pipe error: ${err.message}`, false);
    }
  });

  ffmpegProcess.on('error', (err) => {
    if (err.code !== 'EPIPE') {
      addLog(bot.name, `FFmpeg process error: ${err.message}`, false);
    }
  });

  bot.ffmpeg = ffmpegProcess;

  ffmpegProcess.on('close', (code, signal) => {
    if (bot.ffmpeg === ffmpegProcess) bot.ffmpeg = null;
    const expectedStop =
      signal === 'SIGTERM' ||
      signal === 'SIGKILL' ||
      code === 4294967274 ||
      code === -22;

    if (code !== 0 && !expectedStop) {
      console.error(`[ffmpeg:${bot.name}] exited with code ${code}, signal ${signal}`);
    }
  });

  bot.playback = { filePath, startSeconds, isStream, isLive };

  return createAudioResource(ffmpegProcess.stdout, {
    inputType: StreamType.OggOpus,
  });
}

function readDuration(filePath) {
  return new Promise((resolve) => {
    let output = '';
    const probe = spawn(ffmpegPath, ['-hide_banner', '-i', filePath], { stdio: ['ignore', 'ignore', 'pipe'] });
    probe.stderr.on('data', (chunk) => { output += chunk; });
    probe.on('error', () => resolve(0));
    probe.on('close', () => {
      const match = output.match(/Duration: (\d+):(\d+):([\d.]+)/);
      resolve(match ? match[1] * 3600 + match[2] * 60 + Number(match[3]) : 0);
    });
  });
}

// True when ffmpeg can decode audio from the upload. Files that fail here would
// be listed in the library but play as silence.
async function isPlayableAudio(file) {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sound-'));
  const tmpFile = path.join(tmpDir, `upload${path.extname(file.originalname) || '.mp3'}`);
  try {
    await fs.promises.writeFile(tmpFile, file.buffer);
    return await new Promise((resolve) => {
      let decodedBytes = 0;
      const probe = spawn(
        ffmpegPath,
        ['-v', 'error', '-nostdin', '-i', tmpFile, '-map', '0:a:0', '-t', '1', '-f', 's16le', 'pipe:1'],
        { stdio: ['ignore', 'pipe', 'ignore'] }
      );
      probe.stdout.on('data', (chunk) => { decodedBytes += chunk.length; });
      probe.on('error', () => resolve(false));
      probe.on('close', (code) => resolve(code === 0 && decodedBytes > 0));
    });
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
}

// Restart the current sound from where it is, so new settings are heard now.
async function applyLive(bot) {
  const playback = bot.playback;
  if (!playback || bot.player.state.status === AudioPlayerStatus.Idle) return;
  let position = 0;
  if (!playback.isLive) {
    const duration = playback.isStream ? 0 : await readDuration(playback.filePath);
    // The sound may have been stopped or replaced while we were probing.
    const { state } = bot.player;
    if (bot.playback !== playback || state.status === AudioPlayerStatus.Idle) return;

    position = playback.startSeconds + state.resource.playbackDuration / 1000;
    if (duration > 0) position %= duration;
  }

  killFfmpeg(bot);
  bot.player.play(
    createFilteredResource(playback.filePath, bot, position, {
      isStream: !!playback.isStream,
      isLive: !!playback.isLive,
    })
  );
  if (bot.muted) {
    await entersState(bot.player, AudioPlayerStatus.Playing, 10_000);
    bot.player.pause(true);
  }
}

function updateSettings(bot, { volume, loop, bassBoost, distortion, amplify, autoResume }) {
  if (volume !== undefined) bot.volume = clampVolume(volume);
  if (typeof loop === 'boolean') bot.loop = loop;
  if (typeof bassBoost === 'boolean') bot.bassBoost = bassBoost;
  if (typeof distortion === 'boolean') bot.distortion = distortion;
  if (typeof amplify === 'boolean') bot.amplify = amplify;
  if (typeof autoResume === 'boolean') bot.autoResume = autoResume;
}

function stopSound(bot) {
  bot.currentSoundId = null;
  bot.currentSoundShared = false;
  bot.currentStream = null;
  bot.nowPlaying = null;
  bot.wasPlaying = false;
  bot.playback = null;
  killFfmpeg(bot);
  saveSettings();
  return bot.player.stop();
}

function clampVolume(v) {
  const n = Number(v);
  if (Number.isNaN(n) || n < 0) return 0;
  if (n > MAX_VOLUME) return MAX_VOLUME;
  return n;
}

function isVoiceChannel(channel) {
  if (!channel) return false;
  if (typeof channel.isVoiceBased === 'function') return channel.isVoiceBased();
  if (typeof channel.isVoice === 'function') return channel.isVoice();
  return channel.type === 2 || channel.type === 13;
}

function selfMute(bot) {
  bot.muted = true;
  return bot.player.pause(true);
}

function selfUnmute(bot) {
  bot.muted = false;
  return bot.player.unpause();
}

// ---------- Web panel ----------

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use(cookieParser());

const sessions = new Set();

// Unauthenticated liveness probe for Railway / uptime monitors.
app.get('/healthz', (req, res) => {
  res.json({ ok: true, bots: bots.length });
});

app.post('/api/login', (req, res) => {
  const { password } = req.body || {};
  if (password !== PANEL_PASSWORD) {
    return res.status(401).json({ error: 'Incorrect password.' });
  }
  const token = crypto.randomBytes(24).toString('hex');
  sessions.add(token);
  res.cookie('panel_session', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure,
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  const token = req.cookies.panel_session;
  if (token) sessions.delete(token);
  res.clearCookie('panel_session');
  res.json({ ok: true });
});

app.use((req, res, next) => {
  const publicPaths = ['/login.html', '/api/login', '/healthz', '/bg.png', '/mascot.png'];
  if (publicPaths.includes(req.path)) return next();
  const token = req.cookies.panel_session;
  if (token && sessions.has(token)) return next();
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'Not logged in.' });
  }
  return res.redirect('/login.html');
});

app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

function saveSoundForAll(file) {
  const ext = path.extname(file.originalname) || '.mp3';
  const id = `s${Date.now()}${Math.round(Math.random() * 1e4)}`;
  const filename = `${id}${ext}`;
  fs.writeFileSync(path.join(ALL_SOUNDS_DIR, filename), file.buffer);
  const name = path.basename(file.originalname, ext) || filename;
  const sound = { id, name, filename, ext, savedAt: new Date().toISOString() };
  allSounds.push(sound);
  saveSoundsManifest();
  return sound;
}

function saveSoundForBot(bot, file) {
  const ext = path.extname(file.originalname) || '.mp3';
  const id = `s${Date.now()}${Math.round(Math.random() * 1e4)}`;
  const filename = `${id}${ext}`;
  fs.writeFileSync(path.join(botSoundsDir(bot), filename), file.buffer);
  const name = path.basename(file.originalname, ext) || filename;
  const sound = { id, name, filename, ext, savedAt: new Date().toISOString() };
  bot.sounds.push(sound);
  saveSoundsManifest();
  return sound;
}

app.get('/api/bots', (req, res) => {
  res.json({
    bots: bots.map((b) => {
      const connection = getVoiceConnection(b.lastGuildId || undefined, b.id);
      return {
        id: b.id,
        name: b.name,
        tag: b.client.user ? b.client.user.tag : null,
        ready: !!b.client.user,
        ping: b.client.ws ? b.client.ws.ping : null,
        uptimeMs: b.client.readyAt ? Date.now() - b.client.readyAt.getTime() : null,
        connected: !!connection,
        guildId: b.lastGuildId,
        channelId: b.lastChannelId,
        volume: b.volume,
        displayVolume: b.volume,
        loop: b.loop,
        bassBoost: b.bassBoost,
        distortion: b.distortion,
        amplify: b.amplify,
        autoResume: b.autoResume,
        muted: b.muted,
        playOnJoinSoundId: b.playOnJoinSoundId,
        nowPlaying: b.nowPlaying,
        soundCount: b.sounds.length,
      };
    }),
  });
});

app.get('/api/logs', (req, res) => {
  res.json({ logs: activityLog.slice(0, 200) });
});

app.get('/api/channels', async (req, res) => {
  const { botId, guildId } = req.query;
  try {
    const bot = getBot(botId);
    await ensureBotReady(bot);

    // Prefer the READY / GUILD_CREATE cache. A full channels.fetch() on a
    // user-token client is a common Discord detection trigger and frequently
    // invalidates the token right after the panel loads the channel list.
    let guild = bot.client.guilds.cache.get(guildId);
    if (!guild) {
      try {
        guild = await bot.client.guilds.fetch(guildId);
      } catch (fetchErr) {
        return res.status(404).json({
          error: `Guild not found or not accessible: ${fetchErr.message}`,
        });
      }
    }

    let channelCollection = guild.channels.cache;
    // Only hit the REST endpoint when the cache is empty (e.g. partial ready).
    if (!channelCollection || channelCollection.size === 0) {
      try {
        channelCollection = await guild.channels.fetch();
      } catch (fetchErr) {
        return res.status(500).json({
          error: `Could not load channels (cache empty and fetch failed): ${fetchErr.message}`,
        });
      }
    }

    const voice = [...channelCollection.values()]
      .filter((c) => isVoiceChannel(c))
      .map((c) => ({
        id: c.id,
        name: c.name,
        memberCount: c.members ? c.members.size : 0,
      }));
    res.json({ channels: voice, source: channelCollection === guild.channels.cache ? 'cache' : 'fetch' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/channel-members', async (req, res) => {
  const { botId, guildId, channelId } = req.query;
  try {
    const bot = getBot(botId);
    await ensureBotReady(bot);
    let guild = bot.client.guilds.cache.get(guildId);
    if (!guild) guild = await bot.client.guilds.fetch(guildId);
    let channel = guild.channels.cache.get(channelId);
    if (!channel) channel = await guild.channels.fetch(channelId);
    if (!isVoiceChannel(channel)) throw new Error('Not a voice channel.');
    const members = [...(channel.members?.values() || [])].map((m) => ({
      id: m.id, tag: m.user.tag, bot: m.user.bot,
    }));
    res.json({ members });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/join', async (req, res) => {
  const { botId, guildId, channelId } = req.body;
  if (!botId || !guildId || !channelId) {
    return res.status(400).json({ error: 'botId, guildId and channelId are required.' });
  }
  if (botId === 'all') {
    const results = await Promise.all(
      bots.map(async (bot) => {
        try {
          const channel = await joinChannel(bot, guildId, channelId);
          addLog(bot.name, `Joined "${channel.name}".`);
          return { botId: bot.id, name: bot.name, ok: true, joined: channel.name };
        } catch (err) {
          addLog(bot.name, `Join failed: ${err.message}`, false);
          return { botId: bot.id, name: bot.name, ok: false, error: err.message };
        }
      })
    );
    return res.json({ ok: true, results });
  }
  try {
    const bot = getBot(botId);
    const channel = await joinChannel(bot, guildId, channelId);
    addLog(bot.name, `Joined "${channel.name}".`);
    res.json({ ok: true, joined: channel.name });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/rejoin', async (req, res) => {
  const { botId } = req.body;
  if (botId === 'all') {
    const results = [];
    for (const bot of bots) {
      if (!bot.lastGuildId || !bot.lastChannelId) {
        results.push({ botId: bot.id, name: bot.name, ok: false, error: 'No previous channel.' });
        continue;
      }
      try {
        const channel = await joinChannel(bot, bot.lastGuildId, bot.lastChannelId);
        addLog(bot.name, `Rejoined "${channel.name}".`);
        results.push({ botId: bot.id, name: bot.name, ok: true, joined: channel.name });
      } catch (err) {
        addLog(bot.name, `Rejoin failed: ${err.message}`, false);
        results.push({ botId: bot.id, name: bot.name, ok: false, error: err.message });
      }
    }
    return res.json({ ok: true, results });
  }
  try {
    const bot = getBot(botId);
    if (!bot.lastGuildId || !bot.lastChannelId) {
      return res.status(400).json({ error: 'No previous channel to rejoin. Join one first.' });
    }
    const channel = await joinChannel(bot, bot.lastGuildId, bot.lastChannelId);
    addLog(bot.name, `Rejoined "${channel.name}".`);
    res.json({ ok: true, joined: channel.name });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/disconnect', (req, res) => {
  const { botId, guildId } = req.body;
  if (botId === 'all') {
    const results = bots.map((bot) => {
      const was = disconnect(bot, guildId);
      addLog(bot.name, was ? 'Disconnected.' : 'Was not connected.');
      return { botId: bot.id, name: bot.name, wasConnected: was };
    });
    return res.json({ ok: true, results });
  }
  try {
    const bot = getBot(botId);
    const was = disconnect(bot, guildId);
    addLog(bot.name, was ? 'Disconnected.' : 'Was not connected.');
    res.json({ ok: true, wasConnected: was });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/sounds', (req, res) => {
  const { botId } = req.query;
  if (botId === 'all') {
    return res.json({ sounds: allSounds });
  }
  try {
    const bot = getBot(botId);
    res.json({ sounds: bot.sounds });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sounds/upload', upload.single('sound'), async (req, res) => {
  const { botId } = req.body;
  if (!req.file) return res.status(400).json({ error: 'No file uploaded (field name must be "sound").' });

  if (!(await isPlayableAudio(req.file))) {
    const sizeKb = Math.max(1, Math.round(req.file.size / 1024));
    const error = `"${req.file.originalname}" is not playable audio (${sizeKb} KB). The file is broken or incomplete; download it again and re-upload.`;
    addLog(botId === 'all' ? 'All Bots' : 'Upload', `Rejected upload: ${error}`, false);
    return res.status(400).json({ error });
  }

  if (botId === 'all') {
    try {
      const sound = saveSoundForAll(req.file);
      addLog('All Bots', `Added "${sound.name}" to the shared All Bots library.`);
      return res.json({ ok: true, sound });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  try {
    const bot = getBot(botId);
    const sound = saveSoundForBot(bot, req.file);
    addLog(bot.name, `Added "${sound.name}" to sound library.`);
    res.json({ ok: true, sound });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sounds/delete', (req, res) => {
  const { botId, soundId } = req.body;

  if (botId === 'all') {
    const idx = allSounds.findIndex((s) => s.id === soundId);
    if (idx === -1) return res.status(404).json({ error: 'Sound not found.' });
    const [sound] = allSounds.splice(idx, 1);
    fs.unlink(path.join(ALL_SOUNDS_DIR, sound.filename), () => {});
    saveSoundsManifest();
    addLog('All Bots', `Removed "${sound.name}" from the shared All Bots library.`);
    return res.json({ ok: true });
  }

  try {
    const bot = getBot(botId);
    const idx = bot.sounds.findIndex((s) => s.id === soundId);
    if (idx === -1) return res.status(404).json({ error: 'Sound not found.' });
    const [sound] = bot.sounds.splice(idx, 1);
    const filePath = path.join(botSoundsDir(bot), sound.filename);
    fs.unlink(filePath, () => {});
    saveSoundsManifest();
    if (bot.playOnJoinSoundId === soundId) {
      bot.playOnJoinSoundId = null;
      saveSettings();
    }
    addLog(bot.name, `Removed "${sound.name}" from sound library.`);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/play-url', async (req, res) => {
  const { botId, url, saveToLibrary, volume, loop, bassBoost, distortion, amplify } = req.body;
  if (!url || !String(url).trim()) {
    return res.status(400).json({ error: 'Paste a YouTube, Spotify, or audio link first.' });
  }

  let resolved;
  try {
    resolved = await resolveAudioSource(url);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  let savedSound = null;
  if (saveToLibrary) {
    try {
      const target = botId === 'all' ? 'all' : getBot(botId);
      savedSound = await saveResolvedToLibrary(target, resolved);
      addLog(botId === 'all' ? 'All Bots' : target.name, `Saved "${savedSound.name}" to library.`);
    } catch (err) {
      addLog(botId === 'all' ? 'All Bots' : botId, `Could not save track to library: ${err.message}`, false);
    }
  }

  const targets = botId === 'all' ? bots : [getBot(botId)];
  const results = await Promise.all(
    targets.map(async (bot) => {
      try {
        updateSettings(bot, { volume, loop, bassBoost, distortion, amplify });
        if (savedSound) {
          await playSound(bot, savedSound.id, volume, loop, bassBoost, distortion, amplify, botId === 'all');
        } else {
          await playLiveUrl(bot, resolved.originalUrl, resolved);
        }
        addLog(bot.name, `Streaming [${resolved.source}] "${resolved.title}".`);
        return { botId: bot.id, name: bot.name, ok: true, title: resolved.title };
      } catch (err) {
        addLog(bot.name, `Live stream failed: ${err.message}`, false);
        return { botId: bot.id, name: bot.name, ok: false, error: err.message };
      }
    })
  );

  if (botId === 'all') {
    return res.json({ ok: true, title: resolved.title, source: resolved.source, savedSound, results });
  }

  const first = results[0];
  if (!first.ok) {
    return res.status(500).json({ error: first.error });
  }
  return res.json({ ok: true, title: resolved.title, source: resolved.source, savedSound });
});

app.post('/api/play', async (req, res) => {
  const { botId, soundId, volume, loop, bassBoost, distortion, amplify } = req.body;

  if (botId === 'all') {
    const targetSoundId = soundId || (allSounds[0] && allSounds[0].id);

    if (!targetSoundId) {
      return res.status(400).json({ error: 'No sound selected and the "All Bots" library is empty.' });
    }
    if (!allSounds.some((s) => s.id === targetSoundId)) {
      return res.status(400).json({ error: 'That sound is not in the shared All Bots library.' });
    }

    const results = await Promise.all(
      bots.map(async (bot) => {
        try {
          await playSound(bot, targetSoundId, volume, loop, bassBoost, distortion, amplify, true);
          addLog(bot.name, `Playing at ${Math.round(bot.volume)}% volume.`);
          return { botId: bot.id, name: bot.name, ok: true };
        } catch (err) {
          addLog(bot.name, `Play failed: ${err.message}`, false);
          return { botId: bot.id, name: bot.name, ok: false, error: err.message };
        }
      })
    );
    return res.json({ ok: true, results });
  }

  try {
    const bot = getBot(botId);
    const targetSoundId = soundId || bot.currentSoundId || (bot.sounds[0] && bot.sounds[0].id);
    if (!targetSoundId) throw new Error('No sound selected and none uploaded yet.');

    await playSound(bot, targetSoundId, volume, loop, bassBoost, distortion, amplify, false);

    addLog(
      bot.name,
      `Playing at ${Math.round(bot.volume)}% volume${bot.loop ? ' (looping)' : ''}${bot.bassBoost ? ' [HEAVY BASS]' : ''}${bot.distortion ? ' [DISTURBANCE/CRUNCH]' : ''}${bot.amplify ? ' [AMPLIFIED]' : ''}.`
    );

    res.json({
      ok: true,
      volume: bot.volume,
      loop: bot.loop,
      bassBoost: bot.bassBoost,
      distortion: bot.distortion,
      amplify: bot.amplify,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/stop', (req, res) => {
  const { botId } = req.body;
  if (botId === 'all') {
    bots.forEach((bot) => {
      stopSound(bot);
      addLog(bot.name, 'Stopped playback.');
    });
    return res.json({ ok: true });
  }
  try {
    const bot = getBot(botId);
    stopSound(bot);
    addLog(bot.name, 'Stopped playback.');
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/settings', async (req, res) => {
  const { botId } = req.body;
  try {
    const targets = botId === 'all' ? bots : [getBot(botId)];
    targets.forEach((bot) => updateSettings(bot, req.body));
    saveSettings();
    await Promise.all(targets.map(applyLive));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/play-on-join', (req, res) => {
  const { botId, soundId } = req.body;
  try {
    const bot = getBot(botId);
    bot.playOnJoinSoundId = soundId || null;
    saveSettings();
    addLog(bot.name, soundId ? 'Play-on-join enabled.' : 'Play-on-join disabled.');
    res.json({ ok: true, playOnJoinSoundId: bot.playOnJoinSoundId });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/mute', (req, res) => {
  const { botId } = req.body;
  if (botId === 'all') {
    const results = bots.map((bot) => {
      selfMute(bot);
      addLog(bot.name, 'Self-muted (paused own audio output).');
      return { botId: bot.id, name: bot.name, ok: true };
    });
    return res.json({ ok: true, results });
  }
  try {
    const bot = getBot(botId);
    selfMute(bot);
    addLog(bot.name, 'Self-muted (paused own audio output).');
    res.json({ ok: true, muted: bot.muted });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/unmute', (req, res) => {
  const { botId } = req.body;
  if (botId === 'all') {
    const results = bots.map((bot) => {
      selfUnmute(bot);
      addLog(bot.name, 'Unmuted.');
      return { botId: bot.id, name: bot.name, ok: true };
    });
    return res.json({ ok: true, results });
  }
  try {
    const bot = getBot(botId);
    selfUnmute(bot);
    addLog(bot.name, 'Unmuted.');
    res.json({ ok: true, muted: bot.muted });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Web panel running at http://localhost:${PORT}`);
    console.log(`Loaded ${bots.length} bot(s): ${bots.map((b) => b.name).join(', ')}`);
  });
}

module.exports = { buildAudioFilters, parseTokenConfig, isVoiceChannel };
