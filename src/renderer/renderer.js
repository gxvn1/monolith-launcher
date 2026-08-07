'use strict';

const $ = (id) => document.getElementById(id);
const api = window.monolith;

let cfg = {};
let busy = false;
let lastUpdate = null;

// -- shared bits ------------------------------------------------------------

function setStatus(el, textEl, msg, kind = '') {
  textEl.textContent = msg;
  el.className = `status ${kind}`;
  const i = el.querySelector('[data-icon]');
  if (i) {
    i.dataset.icon = kind === 'ok' ? 'check' : kind === 'err' ? 'alert' : kind === 'busy' ? 'spinner' : 'info';
    paintIcons(el);
  }
}

const status = (msg, kind) => setStatus($('status'), $('statusText'), msg, kind);
const keyStatus = (msg, kind) => setStatus($('keyResult'), $('keyResultText'), msg, kind);

function railState(msg, kind = '') {
  const el = $('railState');
  el.className = `pill ${kind}`;
  el.querySelector('span').textContent = msg;
  const i = el.querySelector('[data-icon]');
  i.dataset.icon = kind === 'ok' ? 'check' : kind === 'err' ? 'alert' : 'info';
  paintIcons(el);
}

function setBusy(on) {
  busy = on;
  for (const b of ['play', 'modCheck', 'modInstall', 'keyCheck']) $(b).disabled = on;
  $('play').querySelector('span').textContent = on ? 'WORKING' : 'PLAY';
}

function showRole(role) {
  const el = $('heroRole');
  if (!role || role === 'None') { el.classList.add('hidden'); return; }
  el.querySelector('span').textContent = role;
  el.classList.remove('hidden');
}

// -- navigation -------------------------------------------------------------

document.querySelectorAll('.nav').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav').forEach((b) => b.classList.toggle('is-active', b === btn));
    const want = `page-${btn.dataset.page}`;
    document.querySelectorAll('.page').forEach((p) => p.classList.toggle('is-active', p.id === want));
  });
});

// -- boot -------------------------------------------------------------------

async function boot() {
  paintIcons();
  cfg = await api.getConfig();

  $('key').value = cfg.key ?? '';
  $('gameDir').value = cfg.gameDir ?? '';
  $('autoUpdate').checked = cfg.autoUpdate !== false;
  $('modPath').textContent = `${cfg.gameDir}\\BepInEx\\plugins\\Monolith\\${cfg.assetName ?? 'Monolith.dll'}`;

  if (!cfg.gameDir || !cfg.installedTag) {
    const found = await api.detectGame();
    if (found) {
      cfg.gameDir = found;
      $('gameDir').value = found;
      $('modPath').textContent = `${found}\\BepInEx\\plugins\\Monolith\\${cfg.assetName ?? 'Monolith.dll'}`;
    }
  }

  const ver = await api.appVersion?.();
  if (ver) { $('aboutVersion').textContent = ver; $('railVersion').textContent = `v${ver}`; }

  await verifyKey(false);
  await refreshUpdate(false);
  initSelfUpdate();
}

// -- launcher self-update ----------------------------------------------------
//
//  Separate from the mod updater above: that one downloads a DLL, this one
//  replaces the running launcher, which can only happen on quit.

function initSelfUpdate() {
  const el = $('selfUpdate');
  if (!el) return;

  api.selfUpdate?.onChange?.(renderSelfUpdate);
  api.selfUpdate?.state?.().then(renderSelfUpdate).catch(() => {});
  $('selfUpdateBtn')?.addEventListener('click', installSelfUpdate);
}

function renderSelfUpdate(s) {
  const el = $('selfUpdate');
  if (!el || !s) return;

  const btn = $('selfUpdateBtn');
  let text = '';
  let show = true;

  switch (s.stage) {
    case 'checking':    text = 'Checking for a launcher update...'; break;
    case 'available':   text = `Launcher ${s.version} found, downloading...`; break;
    case 'downloading': text = `Downloading launcher update... ${s.percent}%`; break;
    case 'ready':       text = `Launcher ${s.version} is ready to install.`; break;
    case 'error':       text = `Launcher update failed: ${s.error}`; break;
    // 'current' and 'dev' are the normal quiet cases - saying nothing is the
    // right amount of noise for "there is nothing to do".
    default: show = false;
  }

  el.hidden = !show;
  if (show) $('selfUpdateText').textContent = text;
  if (btn) btn.hidden = s.stage !== 'ready';
}

async function installSelfUpdate() {
  const r = await api.selfUpdate?.install?.();
  if (r && !r.ok) $('selfUpdateText').textContent = r.error || 'Could not install.';
}

// -- key --------------------------------------------------------------------

async function verifyKey(loud) {
  const key = $('key').value.trim();
  if (!key) {
    $('cardKey').textContent = 'No key entered.';
    railState('No key', 'warn');
    if (loud) keyStatus('Enter your key first. Run /getkey in Discord.', 'err');
    return null;
  }

  if (loud) keyStatus('Checking...', 'busy');
  const auth = await api.validateKey(key);

  if (auth.ok) {
    showRole(auth.role);
    $('cardKey').textContent = `Accepted — ${auth.role}`;
    railState(auth.role === 'None' ? 'Key ok' : auth.role, 'ok');
    keyStatus(`Key accepted. Role: ${auth.role}.`, 'ok');
  } else {
    showRole(null);
    $('cardKey').textContent = auth.error;
    railState('Key rejected', 'err');
    keyStatus(auth.error, 'err');
  }
  return auth;
}

// -- updates ----------------------------------------------------------------

async function refreshUpdate(loud) {
  if (loud) status('Checking for updates...', 'busy');
  const upd = await api.checkUpdate();
  lastUpdate = upd;

  if (!upd.ok) {
    $('modInstalled').textContent = cfg.installedTag || (upd.installed ? 'unknown' : 'not installed');
    $('modLatest').textContent = 'unavailable';
    $('cardMod').textContent = 'Update check unavailable.';
    $('heroSub').textContent = cfg.installedTag ? `Mod ${cfg.installedTag} installed` : 'Mod not installed yet';
    if (loud) status(`Could not check: ${upd.error}`, 'err');
    $('modInstall').disabled = false;
    return;
  }

  $('modInstalled').textContent = upd.current || (upd.installed ? 'unknown' : 'not installed');
  $('modLatest').textContent = upd.latest;
  $('modNotes').textContent = (upd.notes ?? '').trim() || 'No notes for this release.';
  $('modInstall').disabled = !upd.needsUpdate;

  if (upd.needsUpdate) {
    $('cardMod').textContent = `${upd.latest} available`;
    $('heroTitle').textContent = 'Update available';
    $('heroSub').textContent = `${upd.current || 'Nothing'} installed, ${upd.latest} ready`;
    if (loud) status(`${upd.latest} is available.`, '');
  } else {
    $('cardMod').textContent = `Up to date (${upd.latest})`;
    $('heroTitle').textContent = 'Ready when you are';
    $('heroSub').textContent = `Mod ${upd.latest} installed`;
    if (loud) status(`Already on ${upd.latest}.`, 'ok');
  }
}

// -- actions ----------------------------------------------------------------

$('play').addEventListener('click', async () => {
  if (busy) return;
  setBusy(true);
  cfg = await api.setConfig({ key: $('key').value.trim() });

  const res = await api.play();
  if (res.ok) {
    showRole(res.role);
    status(res.via === 'steam'
      ? 'Handed off to Steam. Gorilla Tag is starting.'
      : 'Gorilla Tag is starting.', 'ok');
  } else {
    const where = { key: 'Key', update: 'Update', launch: 'Launch' }[res.stage] ?? 'Error';
    status(`${where}: ${res.error}`, 'err');
    // Send them where the problem actually is.
    if (res.stage === 'key') document.querySelector('.nav[data-page="account"]').click();
  }

  setBusy(false);
  await refreshUpdate(false);
});

$('keyCheck').addEventListener('click', async () => {
  if (busy) return;
  setBusy(true);
  await api.setConfig({ key: $('key').value.trim() });
  await verifyKey(true);
  setBusy(false);
});

$('modCheck').addEventListener('click', async () => {
  if (busy) return;
  setBusy(true);
  await refreshUpdate(true);
  setBusy(false);
});

$('modInstall').addEventListener('click', async () => {
  if (busy) return;
  setBusy(true);
  status('Installing...', 'busy');

  const res = await api.installUpdate();
  if (res.ok) {
    cfg = await api.getConfig();
    status(`Installed ${res.tag}.`, 'ok');
  } else {
    status(res.error, 'err');
  }

  setBusy(false);
  await refreshUpdate(false);
});

$('modFolder').addEventListener('click', () => api.openModFolder?.());

// -- settings ---------------------------------------------------------------

$('save').addEventListener('click', async () => {
  cfg = await api.setConfig({
    gameDir: $('gameDir').value.trim(),
    autoUpdate: $('autoUpdate').checked,
  });
  $('modPath').textContent = `${cfg.gameDir}\\BepInEx\\plugins\\Monolith\\${cfg.assetName ?? 'Monolith.dll'}`;

  const saved = $('settingsSaved');
  saved.classList.remove('hidden');
  setTimeout(() => saved.classList.add('hidden'), 2200);

  await refreshUpdate(false);
});

$('reset').addEventListener('click', async () => {
  cfg = await api.resetConfig?.() ?? cfg;
  $('gameDir').value = cfg.gameDir ?? '';
  $('autoUpdate').checked = cfg.autoUpdate !== false;
  await refreshUpdate(false);
});

$('browse').addEventListener('click', async () => {
  const dir = await api.browseGame();
  if (dir) $('gameDir').value = dir;
});

$('detect').addEventListener('click', async () => {
  const dir = await api.detectGame();
  if (dir) $('gameDir').value = dir;
  else status('Could not find Gorilla Tag automatically. Use Browse.', 'err');
});

api.onStatus((msg) => status(msg, 'busy'));

boot();
