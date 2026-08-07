# Monolith Launcher

Checks your key, keeps the mod current, starts the game.

```bash
cd MonolithLauncher
npm install
npm start          # run it
npm run dist       # build a Windows installer
```

## First run

Open **⚙ Settings** and set:

| Field | What |
|-------|------|
| Gorilla Tag folder | **Detect** usually finds it; **Browse** if not |
| Release repo | `owner/name` — where `Monolith.dll` is published as a release asset |
| Key list URL | raw URL of the bot's `public/keys.json` |
| Live validate URL | optional; the bot's `/validate` if you run it with `PORT` set |

Then paste the key from `/getkey` and press **PLAY**. That one button
validates the key, updates the mod if a newer release exists, and launches the
game.

## How the key check works

The key never leaves as plaintext against a list — the launcher SHA-256 hashes
it and looks the hash up in the published `keys.json`. That file therefore
contains no usable keys, which is why it is safe to host publicly.

If **Live validate URL** is set it is tried first, because it sees revocations
immediately rather than at the next publish. When that host is unreachable the
launcher falls back to the published list rather than locking everyone out
because one machine is down.

## What this does and does not protect

It gates the **download**, which is the only place gating means anything. A key
check compiled into the mod would be deleted by anyone willing to open the DLL
in a decompiler.

It is still not a wall. If your GitHub release is public, somebody can read the
URL out of this launcher and fetch `Monolith.dll` directly, never running the
key check at all. Closing that means serving the file from something that can
refuse — run the bot with `PORT` set, or put an equivalent host in front of the
artifact, and point the launcher at it.

Treat the key as *"who are you"*, not *"can you have this"*. It is what maps a
player to a Discord role badge, and that part is solid: roles are looked up per
player from published data, so nobody can award themselves one.

## Update safety

- The download is rejected unless it starts with `MZ`, so an error page or a
  truncated transfer never overwrites a working mod.
- The new file is written alongside and renamed into place last, so a failure
  part-way leaves the previous version intact.
- A locked file reports "Close Gorilla Tag first" instead of a raw `EBUSY`.
- A failed update check does not block launching what is already installed —
  being offline is not a reason to refuse to play.

---

## Publishing a launcher update

The launcher self-updates with `electron-updater`, reading `latest.yml` from the
newest **published** release of `gxvn1/monolith-launcher`.

That repo is deliberately *not* the one the mod ships from. `electron-updater`
looks at the newest release in whatever repo it is pointed at; mod releases
contain only `Monolith.dll` and no `latest.yml`, so sharing a repo would break
self-update every time a mod build went out.

### One-time setup

1. Create the repo **`gxvn1/monolith-launcher`** on GitHub. It must be public,
   or every user needs a token to reach it.
2. Make a personal access token with **`repo`** scope:
   github.com → Settings → Developer settings → Tokens.

### Each update

1. **Make your changes** in `src/`.

2. **Bump `version` in `package.json`.** This is the whole trigger - the updater
   compares it against `latest.yml` and does nothing unless the published one is
   higher. Same number, no update.

   ```
   "version": "1.2.0"
   ```

3. **Build and upload:**

   ```powershell
   npm run release
   ```

   The token is read from `MonolithLauncher/.env.local`, which is gitignored:

   ```
   GH_TOKEN=your_token_here
   ```

   Keeping it in a file rather than on the command line keeps it out of shell
   history. Treat it like a password - a `repo`-scoped token can rewrite or
   delete every repository on the account, not just this one. If one is ever
   pasted somewhere it should not be, revoke it rather than hoping: GitHub ->
   Settings -> Developer settings -> Personal access tokens -> Delete.

4. **Publish the draft.** This is the step that is easy to miss:
   electron-builder creates the release as a **draft**, and a draft is invisible
   to the updater. Go to the repo's Releases page, open the new draft, and press
   **Publish release**. Nobody gets the update until you do.

5. **Check the release has both files:**

   ```
   Monolith-Launcher-Setup-1.2.0.exe
   latest.yml
   ```

   If `latest.yml` is missing, self-update cannot work at all.

### Without a token

`npm run dist` builds into `dist/` without uploading. If you then upload by
hand, **rename the installer** first:

```
built as : Monolith Launcher Setup 1.2.0.exe     (spaces)
must be  : Monolith-Launcher-Setup-1.2.0.exe     (hyphens)
```

electron-builder renames the asset when it publishes, so `latest.yml` refers to
the hyphenated name. Upload the spaced version and every launcher will 404
looking for a file that is not there. Upload the renamed `.exe`, `latest.yml`
and the `.blockmap`, tag it `v1.2.0`, and make sure it is not left as a draft.

### What users see

The launcher checks on startup. If there is a newer version it downloads in the
background and shows **Restart** in the rail; `quitAndInstall` swaps it in on
exit. Downloads are not automatic-on-launch by design, so a slow connection
never delays starting the game, and a failed check is logged and ignored rather
than blocking anything.

### Known rough edges

- **Unsigned.** The build logs `no signing info identified, signing is skipped`,
  so Windows SmartScreen warns on first run until the installer builds
  reputation. Signing needs a code-signing certificate.
- **Dev runs skip it.** `npm start` is unpackaged, and there is no installer to
  replace, so the check is skipped rather than throwing.
