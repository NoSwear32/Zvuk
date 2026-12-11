# Zvuk

Zvuk is a self-hosted music server for your own music collection. It runs as a Docker app on TrueNAS SCALE, has a web player, and speaks the **Subsonic API**, so phone and desktop apps like Symfonium, Tempo, DSub, Substreamer or Feishin can use it too.

## What it does

- **Web player:** browse by artist, album, genre, year, song list or folder, and search (accents don't matter: `cevapi` finds `Ćevapi`). It has a play queue with drag-and-drop, shuffle, repeat, lyrics (synced when the file has LRC lyrics), lock-screen and media-key controls, and a layout for phones.
- **Accounts:** only the admin creates accounts. The admin enters the person's name and rights, and Zvuk makes a 40-character invite key (valid 1, 7 or 30 days, or forever, and only once). The person clicks *I have an invite key* on the login page, pastes it and chooses their own username and password. The admin can lock and unlock accounts, log people out, and create a temporary password that must be changed at the next login. Each user has their own favorites (♥), 1–5 star ratings, play counts, listening history and stats, and playlists. A playlist can be shared read-only with everyone.
- **Home dashboard:** a greeting with the person's name, their listening stats, recently played albums and playlists, new albums, and for the admin a to-do list (uploads to review, new suggestions, unused invites, last scan).
- **Request status:** every upload and suggestion has a status that only the admin can change: Awaiting Review, Getting Checked, Working on it, Accepted, Rejected. Users see the status on their home page; an accepted upload has an Open button, a rejected one shows the reason.
- **Where a song came from:** songs from approved uploads are tagged "Requested by <name>"; everything else says "Zvuk".
- **Look:** albums and songs are shown as discs that rotate while music plays. Colors and logo are in `zvuk/static/app.css` and `zvuk/static/img/`.
- **Suggestions:** users with the Suggestions right can suggest music (title, and optionally artist, a link and a comment). They see only their own suggestions; the admin sees all of them and marks them as added or declined.
- **Uploads with review:** users with the upload right can send songs (MP3, FLAC, M4A, OGG, Opus, WAV, or a ZIP of them). Uploads wait in a review queue, and nobody else sees them yet. The admin listens to them, fixes the tags (title, artist, album, track, year, genre, cover), sees a warning when the song is probably in the library already, and then approves or rejects. An approved file gets its tags written and is moved into your music folder as `Artist/Album/NN Title.ext`.
- **Converting on the fly:** ffmpeg turns songs into MP3, Opus or AAC at a lower bitrate for phones on mobile data. Seeking still works.
- **Your music is safe:** Zvuk never changes or deletes files in your music folder. It only adds the uploads you approve. Favorites, playlists and play counts survive rescans.
