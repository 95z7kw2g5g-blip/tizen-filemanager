# File Browser for TizenBrew

A modern, dark-mode file browser for Samsung Smart TVs, built as a
[TizenBrew](https://github.com/reisxd/TizenBrew) **app module**. It is designed
around the TV remote: D-pad to move, OK to open, Back to go up.

## What it can browse

- **The TV's filesystem** — root (`/`), home, internal media/storage, app data,
  temp, and anywhere else the TV's own permissions allow reading.
- **External drives** — USB sticks and hard drives are detected from the TV's
  mount table and appear in the sidebar automatically when plugged in
  (press Refresh / reopen the module after plugging one in).
- **Network**
  - **DLNA media servers** — Network → *Find DLNA media servers* scans your
    home network (NAS, Plex/Jellyfin DLNA, Windows media sharing, …) and lets
    you browse and play from them.
  - **WebDAV servers** — Network → *Add WebDAV server…* for NAS boxes and
    Nextcloud. Saved servers stay in the sidebar.
  - **Already-mounted shares** — if the TV itself has a CIFS/NFS share mounted,
    it shows up under Places.
  - Plain **SMB / Windows shares cannot be opened directly** by a Tizen web
    app or by TizenBrew's Node service (there is no SMB client in the TV
    runtime). Turn on WebDAV or DLNA media sharing on the NAS instead — most
    Synology/QNAP/TrueNAS/Nextcloud setups have both.

## What it can do

- Grid and list views, sorting (name / size / date / type), hidden-file toggle
- Search a folder and everything inside it
- Play video and audio (with seek), view images (◀ ▶ for prev/next), read
  text/code/log files
- Create folders, rename, delete (with confirmation), copy / cut / paste
- Details panel with size, modified date, permissions and full path
- Storage usage bars where the TV reports capacity

## Remote controls

| Key | Action |
| --- | --- |
| D-pad | Move (Left from the first column goes to the sidebar, Up from the top row goes to the toolbar) |
| OK | Open / play |
| Back | Close viewer → previous folder → back to TizenBrew |
| Blue | Options menu (copy, cut, paste, rename, delete…) |
| Green | New folder |
| Yellow | Rename |
| Red | Delete |
| Channel ▲▼ | Page up / down |
| Info | Show / hide details panel |
| ◀ ▶ in player | Seek ∓10s (or prev/next image) |
| Play/Pause, FF, RW | Player controls |

## How it works

```
package.json      TizenBrew module metadata (packageType: "app")
app/index.html    The whole UI (dark, remote-first, no dependencies)
service.js        Node service that runs on the TV inside TizenBrew
icon.png          Module icon
```

The UI alone would be sandboxed like any TV web page. The trick is
`service.js`: TizenBrew runs it in its Node.js service component on the TV,
where Node's `fs` module can see the real filesystem. The UI talks to it at
`http://127.0.0.1:8097`.

**Security:** the service binds to `127.0.0.1` only, so nothing on your home
network can reach it. It refuses to delete system folders (`/`, `/usr`,
`/etc`, …) and mounted drives, and deleting always asks for confirmation.
Still, treat it like a root file manager: it can delete anything the TV lets
it delete.

If the service does not answer, the UI falls back to Samsung's read-only
`tizen.filesystem` API (internal storage + USB only), and if that is missing
too (e.g. opening the page on a PC) it shows a clearly-labelled demo.

## Installing it through TizenBrew

TizenBrew installs modules from **npm**, from **GitHub**, or from a **URL** —
there is no "upload a zip to the TV" button. Pick whichever you prefer:

### Option A: GitHub (easiest to update)

1. Create a new GitHub repository, e.g. `tizenbrew-filebrowser`.
2. Put the contents of this folder in the repo root (`package.json` must be at
   the top level) and push.
3. On the TV: **TizenBrew → Module Manager → Add GitHub module** and enter
   `yourusername/tizenbrew-filebrowser@main`
   (keep the `@main` so you always get your latest push).
4. Open **File Browser** from the module list.

### Option B: Host it yourself (e.g. on a Raspberry Pi)

1. Copy this folder into your web server's document root, e.g.
   `/var/www/html/filebrowser/` on nginx.
2. Make sure `http://<pi-address>/filebrowser/package.json` loads in a browser.
3. On the TV: **TizenBrew → Module Manager → Add module** and enter the URL
   `http://<pi-address>/filebrowser`

This is also the fastest way to develop: edit, refresh the module on the TV.

### Option C: npm

```sh
cd tizenbrew-filebrowser
npm login
npm publish --access public
```

Then **TizenBrew → Module Manager → Add NPM module** →
`tizenbrew-filebrowser`. Bump `version` in `package.json` for every publish.
(If that package name is taken by the time you publish, rename it — the name
only matters for npm.)

## Troubleshooting

- **"Demo preview" banner on the TV** — the UI could not reach the service on
  `127.0.0.1:8097`. Reopen the module (the service starts with it), and make
  sure no other module is using port 8097.
- **Read-only fallback banner** — same cause; the app fell back to Samsung's
  filesystem API. Reopen the module to retry the service.
- **USB drive missing** — plug it in, wait a few seconds, then Refresh or
  reopen the module. The TV itself must recognise the drive (FAT32 / exFAT /
  NTFS); check it appears in the TV's own Source / Media player first.
- **A folder shows "Permission denied"** — that part of the filesystem is
  locked down by the TV. Browsing root shows everything that exists, but
  Samsung still decides what is readable.
- **Video will not play** — the TV's codec support is the limit (some MKV
  audio tracks, DTS, etc.). The file is fine; the TV cannot decode it.
- **No DLNA servers found** — media sharing must be enabled on the NAS/PC and
  the TV must be on the same network (not a guest Wi-Fi).

## Updating

Edit the files, then either push to GitHub (`@main` picks it up), re-copy to
your Pi, or bump the version and `npm publish` again. Remove and re-add the
module in TizenBrew if it seems to be caching an old copy.

## License

MIT
