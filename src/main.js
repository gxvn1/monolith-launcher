'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const https = require('node:https');
const { extractDll } = require('./unzip');
const { autoUpdater } = require('electron-updater');

// ---------------------------------------------------------------------------
//  Monolith launcher.
//
//  Three jobs: check the user's key, keep the mod up to date, start the game.
//
//  The key check lives here rather than in the mod on purpose. Whatever a mod
//  checks at runtime can be removed by editing the DLL; a launcher check
//  happens before the DLL is ever fetched. See README for where that still
//  falls short.
// ---------------------------------------------------------------------------

/**
 * Fixed by the build, not by the user.
 *
 * Where the mod comes from and where keys are checked are not preferences -
 * a launcher pointed at somebody else's repo is a different product, and an
 * editable key-list URL is an invitation to point it at a list you wrote
 * yourself. These are re-applied over whatever is on disk on every load, so
 * hand-editing config.json does not move them either.
 */
const LOCKED = {
  repo: 'gxvn1/monolith',
  // The launcher updates itself from its OWN repo, deliberately not the one
  // the mod ships from. electron-updater reads latest.yml off the newest
  // release; publishing a mod build to a shared repo would leave the newest
  // release without that file and the self-update would start 404ing until
  // the next launcher build went out.
  launcherRepo: 'gxvn1/monolith-launcher',
  keysUrl: 'https://raw.githubusercontent.com/gxvn1/monolith/main/public/keys.json',
  // Live endpoint, when one is hosted. Empty means fall back to the list above.
  validateUrl: '',
  assetName: 'Monolith.dll',
};

const DEFAULTS = {
  ...LOCKED,

  gameDir: 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Gorilla Tag',
  steamAppId: '1533390',

  key: '',
  installedTag: '',
  autoUpdate: true,
  launchAfterUpdate: true,
};

const CONFIG_FILE = () => path.join(app.getPath('userData'), 'config.json');

/**
 * Values that were only ever placeholders. A saved config wins over DEFAULTS,
 * so anyone who ran an earlier build kept "YOURNAME/monolith" forever and the
 * launcher could never resolve anything - changing the default did not reach
 * them. Treat these as unset and let the current default through.
 */
const STALE = [/YOURNAME/i];

function isStale(value) {
  return typeof value === 'string' && STALE.some((re) => re.test(value));
}

function loadConfig() {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8'));
  } catch {
    return { ...DEFAULTS };
  }

  let migrated = false;
  for (const key of Object.keys(saved)) {
    if (isStale(saved[key])) {
      delete saved[key];
      migrated = true;
    }
  }

  // LOCKED last: a saved value can never win over it.
  const cfg = { ...DEFAULTS, ...saved, ...LOCKED };
  if (migrated) {
    try { saveConfig(cfg); } catch { }
  }
  return cfg;
}

function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
  fs.writeFileSync(CONFIG_FILE(), JSON.stringify(cfg, null, 2));
}

// -- tiny fetch helper ------------------------------------------------------
// Node's https rather than a dependency: this ships to end users and every
// package added is another thing that can break an install.

function get(url, { json = false, binary = false, headers = {} } = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('Too many redirects'));

    const req = https.get(url, {
      headers: { 'User-Agent': 'MonolithLauncher', ...headers },
      timeout: 20000,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(get(res.headers.location, { json, binary, headers }, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }

      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (binary) return resolve(buf);
        const text = buf.toString('utf8');
        if (!json) return resolve(text);
        try { resolve(JSON.parse(text)); }
        catch (e) { reject(new Error(`Bad JSON from ${url}: ${e.message}`)); }
      });
    });

    req.on('timeout', () => req.destroy(new Error('Timed out')));
    req.on('error', reject);
  });
}

const hashKey = (key) => crypto.createHash('sha256').update(key.trim(), 'utf8').digest('hex');

// -- key validation ---------------------------------------------------------

async function validateKey(cfg, key) {
  const trimmed = (key ?? '').trim();
  if (!trimmed) return { ok: false, error: 'Enter your key. Run /getkey in Discord to get one.' };

  // Live endpoint first, when configured: it sees revocations at once.
  if (cfg.validateUrl) {
    try {
      const res = await get(`${cfg.validateUrl}?key=${encodeURIComponent(trimmed)}`, { json: true });
      if (res.ok) return { ok: true, role: res.role ?? 'None', source: 'live' };
      return { ok: false, error: res.error === 'revoked' ? 'That key has been revoked.' : 'Key not recognised.' };
    } catch {
      // Endpoint down - fall through to the published list rather than
      // locking out everybody because one host is offline.
    }
  }

  try {
    const fetchUrl = cfg.keysUrl.includes('?') ? `${cfg.keysUrl}&_t=${Date.now()}` : `${cfg.keysUrl}?_t=${Date.now()}`;
    const list = await get(fetchUrl, { json: true, headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' } });
    const entry = list?.hashes?.[hashKey(trimmed)];
    if (!entry) return { ok: false, error: 'Key not recognised. Run /getkey again if you rotated it.' };
    return { ok: true, role: entry.role ?? 'None', source: 'published' };
  } catch (e) {
    return { ok: false, error: `Could not reach the key list (${e.message}).` };
  }
}

// -- updates ----------------------------------------------------------------

const pluginDir = (cfg) => path.join(cfg.gameDir, 'BepInEx', 'plugins', 'Monolith');
const dllPath = (cfg) => path.join(pluginDir(cfg), cfg.assetName);

async function latestRelease(cfg) {
  const rel = await get(`https://api.github.com/repos/${cfg.repo}/releases/latest`, { json: true });
  const assets = rel.assets ?? [];

  // A bare .dll is preferred, but GitHub rejects one dropped into the release
  // description box, so a zip is accepted too rather than making the upload
  // step depend on hitting the right drop zone.
  const dll = assets.find((a) => a.name.toLowerCase() === cfg.assetName.toLowerCase());
  const zip = assets.find((a) => a.name.toLowerCase().endsWith('.zip'));
  const asset = dll ?? zip;

  if (!asset) {
    const had = assets.length ? assets.map((a) => a.name).join(', ') : 'no files at all';
    throw new Error(`Release ${rel.tag_name} has no ${cfg.assetName} or .zip (found: ${had})`);
  }

  return {
    tag: rel.tag_name,
    url: asset.browser_download_url,
    size: asset.size,
    name: asset.name,
    zipped: asset === zip && !dll,
    notes: rel.body ?? '',
  };
}

async function checkUpdate(cfg) {
  const installed = fs.existsSync(dllPath(cfg));
  let rel;
  try {
    rel = await latestRelease(cfg);
  } catch (e) {
    return { ok: false, error: e.message, installed };
  }
  const current = installed ? cfg.installedTag : '';
  return { ok: true, installed, current, latest: rel.tag, needsUpdate: current !== rel.tag, notes: rel.notes };
}

async function installUpdate(cfg, send) {
  if (!fs.existsSync(cfg.gameDir)) {
    return { ok: false, error: 'Game folder not found. Set it in Settings.' };
  }
  const bepin = path.join(cfg.gameDir, 'BepInEx');
  if (!fs.existsSync(bepin)) {
    return { ok: false, error: 'BepInEx is not installed. Install it and run the game once.' };
  }

  send('Looking up the latest release...');
  let rel;
  try { rel = await latestRelease(cfg); }
  catch (e) { return { ok: false, error: e.message }; }

  send(`Downloading ${rel.tag}...`);
  let buf;
  try { buf = await get(rel.url, { binary: true }); }
  catch (e) { return { ok: false, error: `Download failed: ${e.message}` }; }

  if (rel.zipped) {
    send('Unpacking...');
    try {
      const found = extractDll(buf, cfg.assetName);
      if (!found) return { ok: false, error: `${rel.name} contains no .dll` };
      buf = found.data;
    } catch (e) {
      return { ok: false, error: `Could not read ${rel.name}: ${e.message}` };
    }
  }

  // A DLL is a PE file; anything else means we were handed an error page or a
  // truncated download, and writing it would break the install.
  if (buf.length < 1024 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
    return { ok: false, error: 'That download does not look like a DLL. Aborted.' };
  }

  send('Installing...');
  try {
    await fsp.mkdir(pluginDir(cfg), { recursive: true });
    const target = dllPath(cfg);
    const tmp = `${target}.new`;
    await fsp.writeFile(tmp, buf);
    // Replace last, so a failure part-way leaves the working copy in place.
    await fsp.rm(target, { force: true });
    await fsp.rename(tmp, target);
  } catch (e) {
    const hint = e.code === 'EBUSY' || e.code === 'EPERM'
      ? ' Close Gorilla Tag first.'
      : '';
    return { ok: false, error: `Could not write the mod: ${e.message}.${hint}` };
  }

  cfg.installedTag = rel.tag;
  saveConfig(cfg);
  send(`Installed ${rel.tag}.`);
  return { ok: true, tag: rel.tag };
}

// -- launching --------------------------------------------------------------

/**
 * True for the Steamworks build. The give-away is steam_api64.dll shipped with
 * the player; the path is only corroborating, since a library can live
 * anywhere and people move folders around.
 */
function isSteamInstall(cfg) {
  const api = path.join(cfg.gameDir, 'Gorilla Tag_Data', 'Plugins', 'x86_64', 'steam_api64.dll');
  if (fs.existsSync(api)) return true;
  return /steamapps[\\/]/i.test(cfg.gameDir);
}

/**
 * Starts the game.
 *
 * The Steam build MUST be started by Steam. Gorilla Tag authenticates to
 * Photon with a Steam auth ticket, and that ticket only exists when Steam is
 * the parent process - launching the exe directly produces a game that loads
 * and renders perfectly but can never reach the servers, which looks like a
 * mod bug and is not one.
 *
 * The old code had this backwards: it preferred the exe whenever it existed,
 * so the Steam path never ran.
 */
async function launchGame(cfg) {
  const exe = path.join(cfg.gameDir, 'Gorilla Tag.exe');

  if (isSteamInstall(cfg)) {
    try {
      await shell.openExternal(`steam://rungameid/${cfg.steamAppId}`);
      return { ok: true, via: 'steam' };
    } catch (e) {
      // Deliberately not falling back to the exe: a game that cannot connect
      // is worse than one that did not start, because it wastes far more of
      // the player's time before they work out why.
      return {
        ok: false,
        error: `Could not hand off to Steam (${e.message}). `
             + 'Start Gorilla Tag from Steam instead - the Steam build has to be '
             + 'launched by Steam or it cannot sign in to the game servers.',
      };
    }
  }

  // Non-Steam build (Meta store, sideloaded): direct launch is correct there.
  if (fs.existsSync(exe)) {
    // detached so closing the launcher does not take the game with it
    try {
      spawn(exe, [], { detached: true, stdio: 'ignore', cwd: cfg.gameDir }).unref();
      return { ok: true, via: 'exe' };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  return { ok: false, error: 'Could not find Gorilla Tag.exe. Check the game folder in Settings.' };
}

// -- self-update -------------------------------------------------------------
//
//  Updating the mod and updating the launcher are separate problems. The mod
//  is a DLL we download and drop in a folder, so the code above can just do
//  it. The launcher is the running executable, which cannot overwrite itself
//  while it is open - that is what electron-updater is for: it stages the
//  installer and swaps it in on quit.

let updateState = { stage: 'idle', version: null, percent: 0, error: null };

function pushUpdate(patch) {
  updateState = { ...updateState, ...patch };
  win?.webContents.send('selfupdate', updateState);
}

function initSelfUpdate() {
  // Downloads are triggered explicitly so a slow connection never delays the
  // thing the user actually opened the launcher to do.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = null;

  autoUpdater.on('checking-for-update', () => pushUpdate({ stage: 'checking', error: null }));
  autoUpdater.on('update-not-available', () => pushUpdate({ stage: 'current', percent: 0 }));
  autoUpdater.on('update-available', (info) => {
    pushUpdate({ stage: 'available', version: info?.version || null });
    autoUpdater.downloadUpdate().catch((e) =>
      pushUpdate({ stage: 'error', error: String(e?.message || e) }));
  });
  autoUpdater.on('download-progress', (p) =>
    pushUpdate({ stage: 'downloading', percent: Math.round(p?.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) =>
    pushUpdate({ stage: 'ready', version: info?.version || null, percent: 100 }));
  autoUpdater.on('error', (e) => {
    // A launcher that cannot reach its own update feed must still launch the
    // game, so this is reported and otherwise ignored.
    pushUpdate({ stage: 'error', error: String(e?.message || e) });
  });
}

async function checkSelfUpdate() {
  // Unpackaged runs have no installer to replace, and electron-updater throws
  // rather than no-oping, so skip it during development.
  if (!app.isPackaged) {
    pushUpdate({ stage: 'dev' });
    return { ok: true, stage: 'dev' };
  }
  try {
    await autoUpdater.checkForUpdates();
    return { ok: true, stage: updateState.stage };
  } catch (e) {
    const error = String(e?.message || e);
    pushUpdate({ stage: 'error', error });
    return { ok: false, error };
  }
}

// -- window -----------------------------------------------------------------

let win;

function createWindow() {
  win = new BrowserWindow({
    width: 1000,
    height: 700,
    minWidth: 880,
    minHeight: 620,
    autoHideMenuBar: true,
    backgroundColor: '#0a0a0b',
    icon: path.join(__dirname, '..', 'assets', 'Monolith.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  createWindow();
  initSelfUpdate();

  // After the window exists, so the first status can be delivered to it.
  win.webContents.once('did-finish-load', () => { checkSelfUpdate(); });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// -- ipc --------------------------------------------------------------------

const send = (msg) => win?.webContents.send('status', msg);

ipcMain.handle('config:get', () => loadConfig());
/** Only these can be changed from the UI; everything else is build-fixed. */
const EDITABLE = new Set(['gameDir', 'key', 'autoUpdate']);

ipcMain.handle('config:set', (_, patch) => {
  const clean = {};
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (EDITABLE.has(k)) clean[k] = v;
  }
  const cfg = { ...loadConfig(), ...clean };
  saveConfig(cfg);
  return cfg;
});

ipcMain.handle('config:reset', () => {
  // Keep the key and the detected game folder: those are the user's, not
  // settings, and making them retype the key to reset a URL is hostile.
  const cur = loadConfig();
  const cfg = { ...DEFAULTS, key: cur.key, gameDir: cur.gameDir, installedTag: cur.installedTag };
  saveConfig(cfg);
  return cfg;
});

ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('selfupdate:state', () => updateState);
ipcMain.handle('selfupdate:check', async () => checkSelfUpdate());
ipcMain.handle('selfupdate:install', () => {
  if (updateState.stage !== 'ready') return { ok: false, error: 'No update is staged yet.' };
  // isSilent false so the user sees the installer; isForceRunAfter reopens us.
  setImmediate(() => autoUpdater.quitAndInstall(false, true));
  return { ok: true };
});

ipcMain.handle('mod:open', async () => {
  const cfg = loadConfig();
  const dir = pluginDir(cfg);
  try {
    await fsp.mkdir(dir, { recursive: true });
    await shell.openPath(dir);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('key:validate', async (_, key) => validateKey(loadConfig(), key));
ipcMain.handle('update:check', async () => checkUpdate(loadConfig()));
ipcMain.handle('update:install', async () => installUpdate(loadConfig(), send));
ipcMain.handle('game:launch', async () => launchGame(loadConfig()));

ipcMain.handle('game:browse', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Select your Gorilla Tag folder',
    properties: ['openDirectory'],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  const cfg = { ...loadConfig(), gameDir: r.filePaths[0] };
  saveConfig(cfg);
  return cfg.gameDir;
});

ipcMain.handle('game:detect', () => {
  const guesses = [
    'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Gorilla Tag',
    'D:\\SteamLibrary\\steamapps\\common\\Gorilla Tag',
    'E:\\SteamLibrary\\steamapps\\common\\Gorilla Tag',
    'F:\\SteamLibrary\\steamapps\\common\\Gorilla Tag',
  ];
  for (const g of guesses) {
    if (fs.existsSync(path.join(g, 'Gorilla Tag.exe'))) {
      const cfg = { ...loadConfig(), gameDir: g };
      saveConfig(cfg);
      return g;
    }
  }
  return null;
});

/**
 * The whole start-up sequence in one call, so the button does what it says
 * even when several steps are involved.
 */
ipcMain.handle('play', async () => {
  const cfg = loadConfig();

  send('Checking your key...');
  const auth = await validateKey(cfg, cfg.key);
  if (!auth.ok) return { ok: false, stage: 'key', error: auth.error };

  if (cfg.autoUpdate) {
    send('Checking for updates...');
    const upd = await checkUpdate(cfg);
    if (upd.ok && upd.needsUpdate) {
      const res = await installUpdate(cfg, send);
      if (!res.ok) return { ok: false, stage: 'update', error: res.error };
    } else if (!upd.ok) {
      // Offline is not a reason to refuse to play with what is already there.
      send(`Update check failed (${upd.error}). Launching what is installed.`);
    } else {
      send('Mod is up to date.');
    }
  }

  const finalCfg = loadConfig();
  send(isSteamInstall(finalCfg) ? 'Handing off to Steam...' : 'Starting Gorilla Tag...');

  const launched = await launchGame(finalCfg);
  if (!launched.ok) return { ok: false, stage: 'launch', error: launched.error };
  return { ok: true, role: auth.role, via: launched.via };
});
