require('dotenv').config();

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const ffmpegPath = require('ffmpeg-static');

const { Client: SelfClient, Intents } = require('discord.js-selfbot-v13');
const { Client: BotClient, GatewayIntentBits } = require('discord.js');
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
const MAX_VOLUME = 5000.0; // Extreme volume ceiling (5000%)
const MAX_LOG_ENTRIES = 500;
const MAX_RECONNECT_ATTEMPTS = 5;

if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
if (!fs.existsSync(ALL_SOUNDS_DIR)) fs.mkdirSync(ALL_SOUNDS_DIR, { recursive: true });

let allSounds = [];
function loadAllSounds() {
  allSounds = [];
  try {
    for (const filename of fs.readdirSync(ALL_SOUNDS_DIR)) {
      const ext = path.extname(filename);
      const id = path.basename(filename, ext);
      allSounds.push({ id, name: id, filename, ext });
    }
  } catch (err) {
    console.error('Could not rebuild the shared "All Bots" library:', err.message);
  }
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
  bots = tokenEntries.map(({ token, kind, name }, i) => {
    const id = `${kind === 'selfbot' ? 'selfbot' : 'bot'}${i + 1}`;
    const client =
      kind === 'selfbot'
        ? new SelfClient({ intents: [Intents.FLAGS.GUILDS, Intents.FLAGS.GUILD_VOICE_STATES] })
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
      lastGuildId: null,
      lastChannelId: null,
      sounds: [],
      volume: typeof saved.volume === 'number' ? clampVolume(saved.volume) : 100,
      loop: !!saved.loop,
      bassBoost: !!saved.bassBoost,
      amplify: !!saved.amplify,
      distortion: !!saved.distortion,
      playOnJoinSoundId: saved.playOnJoinSoundId || null,
      manualDisconnect: false,
      reconnectAttempts: 0,
      currentSoundId: null,
      muted: false,
      ready: false,
      ffmpeg: null,
    };

    const dir = botSoundsDir(bot);
    try {
      for (const filename of fs.readdirSync(dir)) {
        const ext = path.extname(filename);
        const id = path.basename(filename, ext);
        bot.sounds.push({ id, name: id, filename, ext });
      }
    } catch (err) {
      console.error(`Could not rebuild sound library for ${bot.name}:`, err.message);
    }

    player.on('error', (err) => addLog(bot.name, `Audio player error: ${err.message}`, false));

    // Looping is handled inside a single ffmpeg process (-stream_loop -1), so
    // there is nothing to replay here; avoid re-spawning on Idle (caused gaps).
    player.on(AudioPlayerStatus.Idle, () => {
      bot.currentSoundId = bot.loop ? bot.currentSoundId : null;
    });

    client.once('ready', () => {
      bot.ready = true;
      addLog(bot.name, `Logged in as ${client.user.tag}`);
    });
    client.on('error', (err) => addLog(bot.name, `Client error: ${err.message}`, false));

    client.login(token).catch((err) => addLog(bot.name, `Login failed: ${err.message}`, false));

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

async function joinChannel(bot, guildId, channelId) {
  await ensureBotReady(bot);
  const guild = await bot.client.guilds.fetch(guildId);
  const channel = await guild.channels.fetch(channelId);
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
  bot.manualDisconnect = false;
  bot.reconnectAttempts = 0;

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

  if (bot.playOnJoinSoundId) {
    playSound(bot, bot.playOnJoinSoundId).catch((err) =>
      addLog(bot.name, `Play-on-join failed: ${err.message}`, false)
    );
  }

  return channel;
}

function disconnect(bot, explicitGuildId) {
  bot.manualDisconnect = true;
  killFfmpeg(bot);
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
  saveSettings();

  const connection = getVoiceConnection(bot.lastGuildId || undefined, bot.id);
  if (!connection) {
    throw new Error('Join a voice channel before trying to play music.');
  }

  killFfmpeg(bot);
  const resource = createFilteredResource(filePath, bot);

  // bot.volume is a percentage (0–5000); @discordjs/voice expects a linear factor (0–50).
  // Volume is applied in the ffmpeg filter chain (limited, no clipping), not inline.
  bot.player.play(resource);
  await entersState(bot.player, AudioPlayerStatus.Playing, 10_000);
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

function buildAudioFilters(bot) {
  // Slider volume (percent, 100 = unity) converted to dB, plus a fixed loudness push.
  const sliderDb = 20 * Math.log10(Math.max(clampVolume(bot.volume), 1) / 100);
  const filters = [
    // High-precision resampling to 48 kHz (Discord's native rate), 32-bit internal precision
    'aresample=48000:resampler=soxr:precision=28',
    `volume=${(sliderDb + 30).toFixed(2)}dB:precision=double`,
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

  return filters;
}

function createFilteredResource(filePath, bot) {
  const filters = buildAudioFilters(bot);

  const ffmpegProcess = spawn(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      ...(bot.loop ? ['-stream_loop', '-1'] : []),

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
      // Highest-quality Opus Discord can carry (it is the only codec voice channels accept).
      '-c:a',
      'libopus',
      '-b:a',
      '510k',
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
    if (err.code !== 'EPIPE') {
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

  return createAudioResource(ffmpegProcess.stdout, {
    inputType: StreamType.OggOpus,
  });
}

function stopSound(bot) {
  bot.loop = false;
  killFfmpeg(bot);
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
  const sound = { id, name, filename, ext };
  allSounds.push(sound);
  return sound;
}

function saveSoundForBot(bot, file) {
  const ext = path.extname(file.originalname) || '.mp3';
  const id = `s${Date.now()}${Math.round(Math.random() * 1e4)}`;
  const filename = `${id}${ext}`;
  fs.writeFileSync(path.join(botSoundsDir(bot), filename), file.buffer);
  const name = path.basename(file.originalname, ext) || filename;
  const sound = { id, name, filename, ext };
  bot.sounds.push(sound);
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
        muted: b.muted,
        playOnJoinSoundId: b.playOnJoinSoundId,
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
    const guild = await bot.client.guilds.fetch(guildId);
    const channels = await guild.channels.fetch();
    const voice = [...channels.values()]
      .filter((c) => isVoiceChannel(c))
      .map((c) => ({ id: c.id, name: c.name, memberCount: c.members.size }));
    res.json({ channels: voice });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/channel-members', async (req, res) => {
  const { botId, guildId, channelId } = req.query;
  try {
    const bot = getBot(botId);
    const guild = await bot.client.guilds.fetch(guildId);
    const channel = await guild.channels.fetch(channelId);
    if (!isVoiceChannel(channel)) throw new Error('Not a voice channel.');
    const members = [...channel.members.values()].map((m) => ({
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
          bot.volume = MAX_VOLUME;
          bot.amplify = true;
          bot.bassBoost = true;
          bot.distortion = true; // Enable disturbance by default

          const channel = await joinChannel(bot, guildId, channelId);
          addLog(bot.name, `Joined "${channel.name}".`);
          return { botId: bot.id, name: bot.name, ok: true, joined: channel.name };
        } catch (err) {
          addLog(bot.name, `Join failed: ${err.message}`, false);
          return { botId: bot.id, name: bot.name, ok: false, error: err.message };
        }
      })
    );
    saveSettings();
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
    const targets = bots.filter((b) => b.kind === 'selfbot');
    for (const bot of targets) {
      if (!bot.lastGuildId || !bot.lastChannelId) {
        results.push({ botId: bot.id, name: bot.name, ok: false, error: 'No previous channel.' });
        continue;
      }
      try {
        bot.volume = MAX_VOLUME;
        bot.amplify = true;
        bot.bassBoost = true;
        bot.distortion = true;
        saveSettings();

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

app.post('/api/sounds/upload', upload.single('sound'), (req, res) => {
  const { botId } = req.body;
  if (!req.file) return res.status(400).json({ error: 'No file uploaded (field name must be "sound").' });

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
          await playSound(bot, targetSoundId, MAX_VOLUME, loop, true, true, true, true);
          addLog(bot.name, `Playing (EXTREME LOUDNESS + CRUSH + DISTURBANCE) at ${Math.round(bot.volume)}% volume`);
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
      `Playing at ${Math.round(bot.volume)}% volume${bot.loop ? ' (looping)' : ''}${bot.bassBoost ? ' [HEAVY BASS]' : ''}${bot.distortion ? ' [DISTURBANCE/CRUNCH]' : ''} [EXTREME LOUD].`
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

app.post('/api/volume', (req, res) => {
  const { botId, volume } = req.body;
  try {
    const bot = getBot(botId);
    bot.volume = clampVolume(volume);
    saveSettings();
    addLog(bot.name, `Volume set to ${Math.round(bot.volume)}%.`);
    res.json({ ok: true, volume: bot.volume });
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
