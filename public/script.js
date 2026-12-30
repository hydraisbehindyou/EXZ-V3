const logEl = document.getElementById('log');
const statusEl = document.getElementById('botStatus');
const botSelect = document.getElementById('botSelect');
const botHealthEl = document.getElementById('botHealth');
const toastHost = document.getElementById('toastHost');

let selectedSoundId = null;
let latestBotsData = [];

const VOLUME_MAX_PERCENT = 5000;

function headers(extra = {}) {
  return extra;
}

function clampPercent(value) {
  const v = Number(value);

  if (!Number.isFinite(v)) {
    return 0;
  }

  return Math.min(Math.max(v, 0), VOLUME_MAX_PERCENT);
}

function syncVolumeDisplay(value) {
  const percent = Math.round(clampPercent(value));
  const slider = document.getElementById('volumeSlider');
  const readout = document.getElementById('volumeReadout');

  if (slider) {
    slider.min = '0';
    slider.max = String(VOLUME_MAX_PERCENT);
    slider.step = '1';
    slider.value = String(percent);
  }

  if (readout) {
    readout.textContent = `${percent}%`;
  }
}

async function api(path, options = {}) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));

  if (res.status === 401) {
    window.location.href = '/login.html';
    throw new Error('Session expired — redirecting to login.');
  }

  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }

  return data;
}

const themeToggle = document.getElementById('themeToggle');

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);

  if (themeToggle) {
    themeToggle.textContent = theme === 'light' ? '☀️' : '🌙';
  }

  localStorage.setItem('theme', theme);
}

applyTheme(localStorage.getItem('theme') || 'dark');

if (themeToggle) {
  themeToggle.addEventListener('click', () => {
    const next =
      document.documentElement.getAttribute('data-theme') === 'light'
        ? 'dark'
        : 'light';

    applyTheme(next);
  });
}

function toast(message, ok = true) {
  const el = document.createElement('div');
  el.className = `toast${ok ? '' : ' fail'}`;
  el.textContent = message;
  toastHost.appendChild(el);

  setTimeout(() => el.remove(), 3800);
}

const MAX_LOG_ITEMS = 200;
let serverLogEntries = [];
let localLogEntries = [];

function renderLogs() {
  const combined = [...localLogEntries, ...serverLogEntries]
    .sort((a, b) => b.timeMs - a.timeMs)
    .slice(0, MAX_LOG_ITEMS);

  const frag = document.createDocumentFragment();
  const seen = new Set();

  for (const item of combined) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);

    const line = document.createElement('div');
    if (!item.ok) line.className = 'fail';
    line.textContent = `[${new Date(item.timeMs).toLocaleTimeString()}] ${item.text}`;
    frag.appendChild(line);
  }

  logEl.replaceChildren(frag);
}

function log(msg, ok = true) {
  const timeMs = Date.now();
  const key = `local|${Math.floor(timeMs / 1000)}|${msg}|${ok ? 'ok' : 'fail'}`;
  if (!localLogEntries.some((e) => e.key === key)) {
    localLogEntries.unshift({ timeMs, text: msg, ok, key });
    if (localLogEntries.length > 50) localLogEntries.length = 50;
    renderLogs();
  }
}

function currentBotId() {
  return botSelect.value;
}

function bots0() {
  return latestBotsData[0] ? latestBotsData[0].id : '';
}

function logResults(results, verb) {
  results.forEach((result) => {
    if (result.ok !== false) {
      toast(
        `${result.name}: ${verb} ok${
          result.joined ? ` — "${result.joined}"` : ''
        }.`
      );
    } else {
      toast(
        `${result.name}: ${verb} failed — ${result.error}`,
        false
      );
    }

    log(
      `${result.name}: ${verb} ${
        result.ok !== false ? 'ok' : `failed — ${result.error}`
      }`,
      result.ok !== false
    );
  });
}

function fmtUptime(ms) {
  if (!ms) {
    return '—';
  }

  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}

function getBotDisplayVolume(bot) {
  if (!bot) {
    return 0;
  }

  if (Number.isFinite(Number(bot.displayVolume))) {
    return clampPercent(bot.displayVolume);
  }

  const internalVolume = Number(bot.volume);

  if (!Number.isFinite(internalVolume)) {
    return 0;
  }

  return clampPercent(internalVolume);
}

async function loadBots() {
  try {
    const data = await api('/api/bots', {
      headers: headers(),
    });

    latestBotsData = Array.isArray(data.bots) ? data.bots : [];

    const previouslySelected = botSelect.value;
    botSelect.innerHTML = '';

    const allOption = document.createElement('option');
    allOption.value = 'all';
    allOption.textContent = `ALL BOTS (${latestBotsData.length})`;
    botSelect.appendChild(allOption);

    latestBotsData.forEach((bot) => {
      const option = document.createElement('option');
      option.value = bot.id;
      option.textContent = `${bot.name}${
        bot.tag ? ` (${bot.tag})` : ' (connecting…)'
      }`;
      botSelect.appendChild(option);
    });

    if (
      previouslySelected &&
      [...botSelect.options].some(
        (option) => option.value === previouslySelected
      )
    ) {
      botSelect.value = previouslySelected;
    }

    renderHealth();
    updateControlsForCurrentBot();
  } catch (err) {
    log(`Could not load bot list: ${err.message}`, false);
  }
}

function renderHealth() {
  if (currentBotId() === 'all') {
    botHealthEl.innerHTML = latestBotsData
      .map(
        (bot) =>
          `<div>${bot.name}: ${
            bot.ready
              ? `${bot.ping ?? '—'}ms ping, up ${fmtUptime(bot.uptimeMs)}`
              : 'connecting…'
          }</div>`
      )
      .join('');

    return;
  }

  const bot = latestBotsData.find(
    (item) => item.id === currentBotId()
  );

  botHealthEl.textContent =
    bot && bot.ready
      ? `Ping: ${bot.ping ?? '—'}ms · Uptime: ${fmtUptime(bot.uptimeMs)}`
      : 'Connecting…';
}

const TOGGLES = {
  loopToggle: 'loop',
  amplifyToggle: 'amplify',
  bassBoostToggle: 'bassBoost',
  distortionToggle: 'distortion',
  autoResumeToggle: 'autoResume',
};

let draggingVolume = false;
let pendingSaves = 0;

// Show the server's settings. For "ALL BOTS": the loudest volume, and a box is
// ticked only when every bot has that setting on.
function updateControlsForCurrentBot() {
  const isAll = currentBotId() === 'all';
  const targets = isAll
    ? latestBotsData
    : latestBotsData.filter((bot) => bot.id === currentBotId());

  const playOnJoin = document.getElementById('playOnJoinToggle');
  playOnJoin.disabled = isAll;
  playOnJoin.checked = !isAll && !!targets[0]?.playOnJoinSoundId;

  if (!targets.length || pendingSaves) return;

  if (!draggingVolume) {
    syncVolumeDisplay(Math.max(...targets.map(getBotDisplayVolume)));
  }

  Object.entries(TOGGLES).forEach(([id, key]) => {
    document.getElementById(id).checked = targets.every((bot) => bot[key]);
  });
}

async function saveSettings(changes) {
  pendingSaves += 1;
  try {
    await api('/api/settings', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ botId: currentBotId(), ...changes }),
    });
  } catch (err) {
    toast(`Could not save: ${err.message}`, false);
  } finally {
    pendingSaves -= 1;
    await loadBots();
  }
}

function renderNowPlaying() {
  const box = document.getElementById('nowPlayingBox');
  const sourceEl = document.getElementById('nowPlayingSource');
  const titleEl = document.getElementById('nowPlayingTitle');
  if (!box || !sourceEl || !titleEl) return;

  const isAll = currentBotId() === 'all';
  const activeBot = isAll
    ? latestBotsData.find((b) => b.nowPlaying)
    : latestBotsData.find((b) => b.id === currentBotId());

  if (!activeBot || !activeBot.nowPlaying) {
    box.classList.add('hidden');
    return;
  }

  sourceEl.textContent = (activeBot.nowPlaying.source || 'LIVE').toUpperCase();
  titleEl.textContent = activeBot.nowPlaying.title || 'Playing audio';
  box.classList.remove('hidden');
}

async function refreshStatus() {
  if (!currentBotId()) {
    return;
  }

  if (currentBotId() === 'all') {
    statusEl.textContent =
      '"ALL BOTS" selected — actions below apply to every bot.';

    updateControlsForCurrentBot();
    renderHealth();
    renderNowPlaying();
    return;
  }

  try {
    const bot = latestBotsData.find(
      (item) => item.id === currentBotId()
    );

    if (bot) {
      statusEl.textContent = bot.tag
        ? `${bot.tag} — ${
            bot.connected
              ? `connected (guild ${bot.guildId})`
              : 'not connected'
          } — ${bot.soundCount} sound(s) in library${
            bot.muted ? ' — 🔇 muted' : ''
          }`
        : 'Bot is starting…';

      updateControlsForCurrentBot();
    }

    renderHealth();
    renderNowPlaying();
  } catch {
    statusEl.textContent = 'Could not reach server.';
  }
}

botSelect.addEventListener('change', async () => {
  await refreshStatus();
  await loadSounds();
});

document
  .getElementById('loadChannelsBtn')
  .addEventListener('click', async () => {
    const guildId = document
      .getElementById('guildId')
      .value
      .trim();

    const botId =
      currentBotId() === 'all' ? bots0() : currentBotId();

    if (!guildId) {
      return toast('Enter a Guild ID first.', false);
    }

    if (!botId) {
      return toast('No bot is available yet.', false);
    }

    try {
      const data = await api(
        `/api/channels?botId=${encodeURIComponent(
          botId
        )}&guildId=${encodeURIComponent(guildId)}`,
        {
          headers: headers(),
        }
      );

      const select = document.getElementById('channelSelect');
      select.innerHTML = '';

      if (!data.channels.length) {
        select.innerHTML =
          '<option value="">No voice channels found</option>';
      } else {
        data.channels.forEach((channel) => {
          const option = document.createElement('option');
          option.value = channel.id;
          option.textContent = `${channel.name} (${channel.memberCount} in VC)`;
          select.appendChild(option);
        });
      }

      toast(`Loaded ${data.channels.length} voice channel(s).`);
    } catch (err) {
      toast(`Could not load channels: ${err.message}`, false);
      log(`Load channels failed: ${err.message}`, false);
    }
  });

document
  .getElementById('previewMembersBtn')
  .addEventListener('click', async () => {
    const membersElement =
      document.getElementById('membersPreview');

    if (membersElement.dataset.open === 'true') {
      membersElement.innerHTML = '';
      membersElement.dataset.open = 'false';
      return;
    }

    const guildId = document
      .getElementById('guildId')
      .value
      .trim();

    const channelId = document.getElementById('channelSelect').value;
    const botId =
      currentBotId() === 'all' ? bots0() : currentBotId();

    if (!guildId || !channelId) {
      return toast('Pick a server and channel first.', false);
    }

    if (!botId) {
      return toast('No bot is available yet.', false);
    }

    try {
      const data = await api(
        `/api/channel-members?botId=${encodeURIComponent(
          botId
        )}&guildId=${encodeURIComponent(
          guildId
        )}&channelId=${encodeURIComponent(channelId)}`,
        {
          headers: headers(),
        }
      );

      if (!data.members.length) {
        membersElement.innerHTML =
          '<div>No one in that channel right now.</div>';
      } else {
        membersElement.innerHTML = data.members
          .map(
            (member) =>
              `<div class="member${
                member.bot ? ' is-bot' : ''
              }">${member.tag}${member.bot ? ' 🤖' : ''}</div>`
          )
          .join('');
      }
      membersElement.dataset.open = 'true';
    } catch (err) {
      toast(`Could not preview members: ${err.message}`, false);
    }
  });

document.getElementById('joinBtn').addEventListener('click', async () => {
  const guildId = document
    .getElementById('guildId')
    .value
    .trim();

  const channelId = document.getElementById('channelSelect').value;

  if (!guildId || !channelId) {
    return toast(
      'Enter a Guild ID and pick a channel first.',
      false
    );
  }

  try {
    const data = await api('/api/join', {
      method: 'POST',
      headers: headers({
        'Content-Type': 'application/json',
      }),
      body: JSON.stringify({
        botId: currentBotId(),
        guildId,
        channelId,
      }),
    });

    if (data.results) {
      logResults(data.results, 'join');
    } else {
      toast(`Joined "${data.joined}".`);
      log(`Joined "${data.joined}".`);
    }
  } catch (err) {
    toast(`Join failed: ${err.message}`, false);
    log(`Join failed: ${err.message}`, false);
  } finally {
    await loadBots();
    refreshStatus();
  }
});

document
  .getElementById('rejoinBtn')
  .addEventListener('click', async () => {
    try {
      const data = await api('/api/rejoin', {
        method: 'POST',
        headers: headers({
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          botId: currentBotId(),
        }),
      });

      if (data.results) {
        logResults(data.results, 'rejoin');
      } else {
        toast(`Rejoined "${data.joined}".`);
        log(`Rejoined "${data.joined}".`);
      }
    } catch (err) {
      toast(`Rejoin failed: ${err.message}`, false);
      log(`Rejoin failed: ${err.message}`, false);
    } finally {
      await loadBots();
      refreshStatus();
    }
  });

document
  .getElementById('disconnectBtn')
  .addEventListener('click', async () => {
    if (
      currentBotId() === 'all' &&
      !confirm('Disconnect ALL bots from voice?')
    ) {
      return;
    }

    const guildId = document
      .getElementById('guildId')
      .value
      .trim();

    try {
      const data = await api('/api/disconnect', {
        method: 'POST',
        headers: headers({
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          botId: currentBotId(),
          guildId,
        }),
      });

      if (data.results) {
        data.results.forEach((result) => {
          const message = result.wasConnected
            ? 'disconnected.'
            : 'was not connected.';

          toast(`${result.name}: ${message}`);
          log(`${result.name}: ${message}`);
        });
      } else {
        const message = data.wasConnected
          ? 'Disconnected.'
          : 'Was not connected.';

        toast(message);
        log(message);
      }
    } catch (err) {
      toast(`Disconnect failed: ${err.message}`, false);
    } finally {
      await loadBots();
      refreshStatus();
    }
  });

async function loadSounds() {
  const element = document.getElementById('soundList');

  try {
    const data = await api(
      `/api/sounds?botId=${encodeURIComponent(currentBotId())}`,
      {
        headers: headers(),
      }
    );

    if (!data.sounds.length) {
      element.innerHTML =
        '<div class="sound-list-empty">No sounds uploaded yet.</div>';
      selectedSoundId = null;
      return;
    }

    if (
      !data.sounds.some((sound) => sound.id === selectedSoundId)
    ) {
      selectedSoundId = data.sounds[0].id;
    }

    element.innerHTML = data.sounds
      .map(
        (sound) => `
          <div class="sound-item${
            sound.id === selectedSoundId ? ' selected' : ''
          }" data-id="${sound.id}">
            <span class="name">${sound.name}</span>
            <button data-delete="${sound.id}">delete</button>
          </div>
        `
      )
      .join('');

    element
      .querySelectorAll('.sound-item .name')
      .forEach((nameElement) => {
        nameElement.addEventListener('click', () => {
          selectedSoundId =
            nameElement.parentElement.dataset.id;
          loadSounds();
        });
      });

    element
      .querySelectorAll('[data-delete]')
      .forEach((button) => {
        button.addEventListener('click', async (event) => {
          event.stopPropagation();

          const soundId = button.dataset.delete;

          if (!confirm('Delete this sound?')) {
            return;
          }

          try {
            await api('/api/sounds/delete', {
              method: 'POST',
              headers: headers({
                'Content-Type': 'application/json',
              }),
              body: JSON.stringify({
                botId: currentBotId(),
                soundId,
              }),
            });

            toast('Sound deleted.');
            loadSounds();
          } catch (err) {
            toast(`Delete failed: ${err.message}`, false);
          }
        });
      });
  } catch {
    element.innerHTML =
      '<div class="sound-list-empty">Could not load library.</div>';
  }
}

document
  .getElementById('uploadBtn')
  .addEventListener('click', async () => {
    const fileInput = document.getElementById('soundFile');

    if (!fileInput.files.length) {
      return toast('Choose a sound file first.', false);
    }

    const formData = new FormData();
    formData.append('sound', fileInput.files[0]);
    formData.append('botId', currentBotId());

    try {
      const data = await api('/api/sounds/upload', {
        method: 'POST',
        headers: headers(),
        body: formData,
      });

      if (data.results) {
        logResults(data.results, 'upload');
      } else {
        toast(`Uploaded "${data.sound.name}".`);
        log(`Uploaded "${data.sound.name}".`);
      }

      loadSounds();
    } catch (err) {
      toast(`Upload failed: ${err.message}`, false);
    }
  });

const volumeSlider = document.getElementById('volumeSlider');
const volumeReadout = document.getElementById('volumeReadout');

if (volumeSlider) {
  volumeSlider.min = '0';
  volumeSlider.max = String(VOLUME_MAX_PERCENT);
  volumeSlider.step = '1';

  volumeSlider.addEventListener('input', () => {
    draggingVolume = true;
    syncVolumeDisplay(volumeSlider.value);
  });

  volumeSlider.addEventListener('change', () => {
    draggingVolume = false;
    saveSettings({ volume: clampPercent(volumeSlider.value) });
  });
}

Object.entries(TOGGLES).forEach(([id, key]) => {
  document.getElementById(id).addEventListener('change', (event) => {
    saveSettings({ [key]: event.target.checked });
  });
});

document
  .getElementById('playOnJoinToggle')
  .addEventListener('change', async (event) => {
    if (currentBotId() === 'all') {
      return;
    }

    try {
      await api('/api/play-on-join', {
        method: 'POST',
        headers: headers({
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          botId: currentBotId(),
          soundId: event.target.checked
            ? selectedSoundId
            : null,
        }),
      });

      toast(
        event.target.checked
          ? 'Play-on-join enabled.'
          : 'Play-on-join disabled.'
      );
    } catch (err) {
      toast(`Failed: ${err.message}`, false);
    }
  });

document
  .getElementById('playBtn')
  .addEventListener('click', async () => {
    try {
      const displayVolume = clampPercent(
        volumeSlider ? volumeSlider.value : VOLUME_MAX_PERCENT
      );

      const data = await api('/api/play', {
        method: 'POST',
        headers: headers({
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          botId: currentBotId(),
          soundId: selectedSoundId,
          volume: displayVolume,
          loop: document.getElementById('loopToggle').checked,
          amplify: document.getElementById('amplifyToggle').checked,
          bassBoost: document.getElementById('bassBoostToggle').checked,
          distortion: document.getElementById('distortionToggle').checked,
        }),
      });

      if (data.results) {
        logResults(data.results, 'play');
      } else {
        toast('Playing sound.');
        log('Playing sound.');
      }
      await loadBots();
      refreshStatus();
    } catch (err) {
      toast(`Play failed: ${err.message}`, false);
      log(`Play failed: ${err.message}`, false);
    }
  });

async function streamLiveUrl() {
  const input = document.getElementById('liveUrlInput');
  const btn = document.getElementById('playUrlBtn');
  const saveToggle = document.getElementById('saveUrlToggle');
  const url = input ? input.value.trim() : '';

  if (!url) {
    return toast('Paste a YouTube, Spotify, or audio link first.', false);
  }

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Loading…';
  }

  try {
    const displayVolume = clampPercent(
      volumeSlider ? volumeSlider.value : VOLUME_MAX_PERCENT
    );

    const data = await api('/api/play-url', {
      method: 'POST',
      headers: headers({
        'Content-Type': 'application/json',
      }),
      body: JSON.stringify({
        botId: currentBotId(),
        url,
        saveToLibrary: !!(saveToggle && saveToggle.checked),
        volume: displayVolume,
        loop: document.getElementById('loopToggle').checked,
        amplify: document.getElementById('amplifyToggle').checked,
        bassBoost: document.getElementById('bassBoostToggle').checked,
        distortion: document.getElementById('distortionToggle').checked,
      }),
    });

    if (data.results) {
      logResults(data.results, 'stream');
    } else {
      toast(`Streaming: ${data.title || 'Live audio'}`);
      log(`Streaming [${data.source || 'url'}]: ${data.title || url}`);
    }

    if (data.savedSound) {
      toast(`Saved "${data.savedSound.name}" to library.`);
      await loadSounds();
    }
    await loadBots();
    refreshStatus();
  } catch (err) {
    toast(`Stream failed: ${err.message}`, false);
    log(`Stream failed: ${err.message}`, false);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '▶ Stream';
    }
  }
}

const playUrlBtn = document.getElementById('playUrlBtn');
if (playUrlBtn) {
  playUrlBtn.addEventListener('click', streamLiveUrl);
}

const liveUrlInput = document.getElementById('liveUrlInput');
if (liveUrlInput) {
  liveUrlInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      streamLiveUrl();
    }
  });
}

document
  .getElementById('stopBtn')
  .addEventListener('click', async () => {
    try {
      await api('/api/stop', {
        method: 'POST',
        headers: headers({
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          botId: currentBotId(),
        }),
      });

      toast('Stopped.');
      log('Stopped playback.');
      await loadBots();
      refreshStatus();
    } catch (err) {
      toast(`Stop failed: ${err.message}`, false);
    }
  });

document
  .getElementById('muteBotsBtn')
  .addEventListener('click', async () => {
    try {
      const data = await api('/api/mute', {
        method: 'POST',
        headers: headers({
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          botId: currentBotId(),
        }),
      });

      if (data.results) {
        logResults(data.results, 'mute');
      } else {
        toast('Muted (own audio paused).');
        log('Muted (own audio paused).');
      }
    } catch (err) {
      toast(`Mute failed: ${err.message}`, false);
    } finally {
      await loadBots();
      refreshStatus();
    }
  });

document
  .getElementById('unmuteBotsBtn')
  .addEventListener('click', async () => {
    try {
      const data = await api('/api/unmute', {
        method: 'POST',
        headers: headers({
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          botId: currentBotId(),
        }),
      });

      if (data.results) {
        logResults(data.results, 'unmute');
      } else {
        toast('Unmuted.');
        log('Unmuted.');
      }
    } catch (err) {
      toast(`Unmute failed: ${err.message}`, false);
    } finally {
      await loadBots();
      refreshStatus();
    }
  });

async function loadPersistedLogs() {
  try {
    const data = await api('/api/logs', {
      headers: headers(),
    });

    serverLogEntries = (data.logs || []).slice(0, MAX_LOG_ITEMS).map((entry, idx) => {
      const parsedMs = Date.parse(entry.time);
      const timeMs = Number.isFinite(parsedMs) ? parsedMs : Date.now() - idx;
      const text = entry.botName ? `${entry.botName}: ${entry.message}` : entry.message;
      const ok = entry.ok !== false;
      return {
        timeMs,
        text,
        ok,
        key: `srv|${entry.time}|${entry.botName}|${entry.message}|${ok ? 'ok' : 'fail'}`,
      };
    });

    renderLogs();
  } catch {
    // Non-fatal.
  }
}

document
  .getElementById('logoutBtn')
  .addEventListener('click', async () => {
    try {
      await api('/api/logout', {
        method: 'POST',
      });
    } catch {
      // Ignore logout errors.
    }

    window.location.href = '/login.html';
  });

(async function init() {
  syncVolumeDisplay(VOLUME_MAX_PERCENT);

  await loadBots();
  await loadPersistedLogs();
  await refreshStatus();
  await loadSounds();

  setInterval(refreshStatus, 8000);
  setInterval(loadBots, 15000);
  setInterval(loadPersistedLogs, 5000);
})();

const soundSearchInput = document.getElementById('soundSearch');
if (soundSearchInput) {
  soundSearchInput.addEventListener('input', () => {
    const query = soundSearchInput.value.trim().toLowerCase();
    document.querySelectorAll('#soundList .sound-item').forEach((item) => {
      const nameEl = item.querySelector('.name');
      const text = nameEl ? nameEl.textContent.toLowerCase() : '';
      item.style.display = !query || text.includes(query) ? '' : 'none';
    });
  });
}

const DSP_PRESETS = {
  clean: { volume: 4500, bassBoost: false, amplify: false, distortion: false },
  bass: { volume: 5000, bassBoost: true, amplify: false, distortion: false },
  loud: { volume: 5000, bassBoost: true, amplify: true, distortion: false },
  chaos: { volume: 5000, bassBoost: true, amplify: true, distortion: true },
};

document.querySelectorAll('.preset-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = DSP_PRESETS[btn.dataset.preset];
    if (!preset) return;
    syncVolumeDisplay(preset.volume);
    document.getElementById('bassBoostToggle').checked = preset.bassBoost;
    document.getElementById('amplifyToggle').checked = preset.amplify;
    document.getElementById('distortionToggle').checked = preset.distortion;
    saveSettings(preset);
    toast(`Applied "${btn.textContent}" preset.`);
  });
});
