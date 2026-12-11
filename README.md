# Zvuk

Zvuk is a self-hosted music server for your own music collection. It runs as a Docker app on TrueNAS SCALE, has a web player, and speaks the **Subsonic API**, so phone and desktop apps like Symfonium, Tempo, DSub, Substreamer or Feishin can use it too.

## What it does

- **Web player:** browse by artist, album, genre, year, song list or folder, and search (accents don't matter: `cevapi` finds `Ćevapi`). It has a play queue with drag-and-drop, shuffle, repeat, lyrics (synced when the file has LRC lyrics), lock-screen and media-key controls, and a layout for phones.
- **Accounts:** only the admin creates accounts. The admin enters the person's name and rights, and Zvuk makes a 40-character invite key (valid 1, 7 or 30 days, or forever, and only once). The person clicks *I have an invite key* on the login page, pastes it and chooses their own username and password. The admin can lock and unlock accounts, log people out, and create a temporary password that must be changed at the next login. Each user has their own favorites (♥), 1–5 star ratings, play counts, listening history and stats, and playlists. A playlist can be shared read-only with everyone.
- **Home dashboard:** a greeting with the person's name, their listening stats, recently played albums and playlists, new albums, and for the admin a to-do list (uploads to review, new suggestions, unused invites, last scan).
- **Request status:** every upload and suggestion has a status that only the admin can change: Awaiting Review, Getting Checked, Working on it, Accepted, Rejected. Users see the status on their home page; an accepted upload has an Open button, a rejected one shows the reason.
- **Where a song came from:** songs from approved uploads are tagged "Added by <name>"; everything else says "Added from Zvuk".
- **Look:** albums and songs are shown as discs that rotate while music plays. Colors and logo are in `zvuk/static/app.css` and `zvuk/static/img/`.
- **Suggestions:** users with the Suggestions right can suggest music (title, and optionally artist, a link and a comment). They see only their own suggestions; the admin sees all of them and marks them as added or declined.
- **Uploads with review:** users with the upload right can send songs (MP3, FLAC, M4A, OGG, Opus, WAV, or a ZIP of them). Uploads wait in a review queue, and nobody else sees them yet. The admin listens to them, fixes the tags (title, artist, album, track, year, genre, cover), sees a warning when the song is probably in the library already, and then approves or rejects. An approved file gets its tags written and is moved into your music folder as `Artist/Album/NN Title.ext`.
- **Converting on the fly:** ffmpeg turns songs into MP3, Opus or AAC at a lower bitrate for phones on mobile data. Seeking still works.
- **Your music is safe:** Zvuk never changes or deletes files in your music folder. It only adds the uploads you approve. Favorites, playlists and play counts survive rescans.

## Install on TrueNAS SCALE (24.10 "Electric Eel" or newer)

### 1. Datasets and permissions

You need two datasets:

| Purpose | Example | Mounted at |
|---|---|---|
| Your music (already exists) | `tank/media/music` | `/music` |
| Zvuk's own data | `tank/apps/zvuk` (create it) | `/data` |

Zvuk runs as TrueNAS's built-in **`apps`** user (uid 568):

- **Data dataset:** *Datasets → tank/apps/zvuk → Permissions → Edit*, set the owner user and group to `apps`, and apply.
- **Music dataset:** *Edit Permissions → Add item*, user `apps`, permission **Modify**, *Apply permissions recursively*, then save. Modify (write) is needed so approved uploads can be moved in. If you only want to listen and never approve uploads, Read is enough.

### 2. Install the app

1. *Apps → Discover Apps → ⋮ (top right) → Install via YAML*.
2. Name it `zvuk` and paste the contents of [`deploy/truenas-compose.yaml`](deploy/truenas-compose.yaml).
3. **Change the two `/mnt/...` paths** to your datasets. Optionally set `ZVUK_ADMIN_PASSWORD` (at least 8 characters).
4. Save. TrueNAS pulls `ghcr.io/noswear32/zvuk:latest` and starts it.

### 3. First login

Open `http://<truenas-ip>:4747`.

- If you set `ZVUK_ADMIN_PASSWORD`, log in as `admin` with that password.
- If you didn't, open *Apps → zvuk → Logs*. On the very first start, Zvuk prints a generated admin password there.

Next:

1. Change the password under *Settings*.
2. Under *Admin → Library & scan* you can watch the first scan (big libraries take a few minutes). After that, Zvuk scans every 60 minutes and after each approved upload.
3. Create accounts under *Admin → Users → New account*: enter the name, tick the rights (upload, suggestions, download), and send the key Zvuk shows you to that person.

### 4. Reaching it from the internet (do this with HTTPS!)

Subsonic apps send the password, or a weak MD5 token of it, with every request. **Never forward port 4747 to the internet directly.** Put a reverse proxy with HTTPS in front, for example:

- Nginx Proxy Manager, Caddy or Traefik (all available as TrueNAS apps), with a Let's Encrypt certificate, or
- a Cloudflare Tunnel, or
- no public exposure at all: use Tailscale or WireGuard as a VPN.

Point the proxy at `http://<truenas-ip>:4747`. Zvuk trusts `X-Forwarded-For` and `X-Forwarded-Proto` from private network addresses by default (see `ZVUK_TRUSTED_PROXIES`). That way it sees real visitor IPs for its login rate limit and marks cookies as HTTPS-only.

Built-in protection:

- After 8 failed logins from one IP for one username, or 30 failed logins from one IP, further logins from that IP are refused for up to 15 minutes.
- Web sessions use HttpOnly, SameSite=Strict cookies.
- Every write request needs a custom header, which blocks CSRF.
- The web page has a strict Content-Security-Policy.
- Access logs are off, so passwords in Subsonic URLs never land in log files.

### Updating

Every push to `main` builds a new `latest` image. Release tags like `v0.2.0` also build a `0.2.0` image. To get a new version in TrueNAS, open *Apps → zvuk* and use **Update** when it's offered. Otherwise *Edit* the app and save it again: that pulls the image again. To control when updates happen, use a version tag instead of `latest`.

### Backups

Back up the **data dataset**. It holds `zvuk.db` (users, playlists, favorites, history, review queue), `secret.key` and `uploads/` (files waiting for review). **Keep `secret.key` together with `zvuk.db`.** Passwords are encrypted with it, so without it every password has to be reset. The `cache/` folder can be deleted at any time.

## Apps (Subsonic clients)

Add a server in the app:

- **Server address:** the Zvuk address, e.g. `https://music.example.com`
- **Username and password:** your Zvuk account

Zvuk works with Subsonic API 1.16.1 plus several OpenSubsonic extensions. Favorites, ratings, playlists, play counts and the play queue (“continue on another device”) are shared between all apps and the website.

**Not supported:** podcasts, internet radio, share links, jukebox mode, chat, and artist biographies or images from the internet.

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `ZVUK_MUSIC_DIR` | `/music` | Music folder |
| `ZVUK_DATA_DIR` | `/data` | Database, key, cache |
| `ZVUK_UPLOAD_DIR` | `$ZVUK_DATA_DIR/uploads` | Where uploads wait for review |
| `ZVUK_PORT` | `4747` | Web port |
| `ZVUK_ADMIN_USER` / `ZVUK_ADMIN_PASSWORD` | `admin` / generated | Only used on the very first start, when no account exists |
| `ZVUK_SCAN_INTERVAL_MIN` | `60` | Minutes between automatic scans (`0` = only manual) |
| `ZVUK_UPLOAD_MAX_MB` | `200` | Max size per uploaded file (also per ZIP; FLAC album ZIPs are often bigger) |
| `ZVUK_UPLOAD_PENDING_MAX_GB` | `20` | Max total size one user can have waiting for review |
| `ZVUK_TRUSTED_PROXIES` | private ranges + localhost | IPs/networks whose `X-Forwarded-*` headers are trusted |
| `ZVUK_SESSION_DAYS` | `30` | How long a web login lasts |
| `ZVUK_FFMPEG` | `ffmpeg` | ffmpeg command |
| `ZVUK_LOG_LEVEL` | `info` | `debug`, `info`, `warning` |

## How the library is organised

- **Artists and albums** come from the tags. An album is grouped by *album artist + album name*. Files without an album artist use the track artist. Files marked as compilations go under “Various Artists”.
- **Genres** are split on `;` and `/`, so `Rock/Pop` counts as both Rock and Pop.
- **Cover art:** the picture embedded in the file comes first. Otherwise Zvuk uses `cover.jpg`, `folder.jpg`, `front.jpg` or another image in the album folder.
- **Missing tags:** the title falls back to the file name, and the artist and album become `[Unknown Artist]` / `[Unknown Album]`.
- **Folders view:** shows the music folder exactly as it is on disk.

## Development

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m unittest discover -s tests -t .
ZVUK_MUSIC_DIR=~/Music ZVUK_DATA_DIR=./data ZVUK_ADMIN_PASSWORD=devpassword1 .venv/bin/python -m zvuk
```

Then open http://localhost:4747. The web player is plain JavaScript modules in `zvuk/static`, with no build step.

Code layout: `scanner.py` (library scan), `tags.py` (reading and writing tags with mutagen), `subsonic.py` (the `/rest` API), `media.py` (streaming, ffmpeg, covers), `uploads.py` (review queue), `webapi.py` (the `/api` used by the web player), `auth.py` (accounts, sessions, rate limiting).
