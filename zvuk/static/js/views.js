// Library pages. Every view is an async function (params, query) that returns a DOM element.
import { sub, api, list } from './api.js';
import {
  h, icon, iconBtn, cover, fmtDuration, fmtDate, plural, toast, showError, confirmDialog, promptDialog,
  dialog, showMenu, statusBadge,
} from './ui.js';
import {
  app, link, albumHref, artistHref, albumSongs, artistSongs, starButton, ratingStars, addToPlaylist, songTable,
  albumCard, artistCard, playlistCard, grid, shelf, empty, section, pager, sourceTag,
} from './components.js';

const PAGE = 60;

function head(title, sub_ = '', ...extra) {
  return h('div', { class: 'page-head' }, h('div', {}, h('h1', { text: title }), sub_ ? h('div', { class: 'sub', text: sub_ }) : null),
    h('div', { class: 'spacer' }), ...extra);
}

function playButtons(getSongs) {
  const run = async (shuffle) => {
    try {
      const songs = await getSongs();
      if (!songs.length) { toast('Nothing to play'); return; }
      app.player.playList(songs, 0, { shuffle });
    } catch (e) { showError(e); }
  };
  return [
    h('button', { class: 'icon-btn big', type: 'button', title: 'Play', 'aria-label': 'Play', onclick: () => run(false) }, icon('play')),
    iconBtn('shuffle', 'Shuffle', () => run(true)),
  ];
}

// ---------------------------------------------------------------- home (dashboard)
function greeting() {
  const hr = new Date().getHours();
  return hr < 5 ? 'Good night' : hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
}

function stat(value, label, href = null, hot = false) {
  const kids = [h('b', { text: String(value) }), h('span', { text: label })];
  return href ? h('a', { class: `stat${hot ? ' hot' : ''}`, href }, ...kids) : h('div', { class: 'stat' }, ...kids);
}

function nowCard() {
  const el = h('div', { class: 'side-card now-card' });
  const p = app.player;
  const paint = () => {
    const song = p.current;
    el.replaceChildren(h('h3', { text: 'Now playing', style: { justifySelf: 'start' } }),
      cover(song ? song.coverArt : null, 400),
      song ? h('div', { class: 't ellipsis' }, song.albumId ? link(albumHref(song.albumId), song.title) : song.title)
        : h('div', { class: 'a', text: 'Nothing is playing. Pick an album to start.' }),
      song ? h('div', { class: 'a ellipsis', text: song.artist }) : null,
      song ? sourceTag(song) : null);
  };
  const onChange = () => {
    if (!el.isConnected) { p.removeEventListener('track', onChange); return; } // the page was left
    paint();
  };
  p.addEventListener('track', onChange);
  paint();
  return el;
}

function requestRow(r) {
  const what = r.kind === 'upload' ? 'Upload' : 'Suggestion';
  let action = null;
  if (r.state === 'accepted' && r.kind === 'upload') {
    action = r.albumId ? h('a', { class: 'btn small open', href: albumHref(r.albumId) }, icon('play'), 'Open')
      : h('span', { class: 'req note', text: 'Being added to the library…' });
  } else if (r.state === 'accepted') {
    action = h('a', { class: 'btn small open', href: `#/search?q=${encodeURIComponent(`${r.artist} ${r.title}`.trim())}` }, icon('search'), 'Find in library');
  }
  return h('div', { class: 'req' },
    h('div', { style: { minWidth: 0 } }, h('div', { class: 't ellipsis', text: r.artist ? `${r.artist} – ${r.title}` : r.title }),
      h('div', { class: 's', text: `${what} · ${fmtDate(r.created)}` })),
    statusBadge(r.state),
    r.state === 'rejected' && r.note ? h('div', { class: 'note', text: `Reason: ${r.note}` }) : null,
    action);
}

export async function home() {
  const [dash, newest, recent, random, pls] = await Promise.all([
    api('/dashboard'),
    ...['newest', 'recent', 'random'].map((type) => sub('getAlbumList2', { type, size: 14 })
      .then((r) => list(r.albumList2.album)).catch(() => [])),
    sub('getPlaylists').then((r) => list(r.playlists.playlist)).catch(() => []),
  ]);
  const main = h('div', { style: { minWidth: 0 } }, h('div', { class: 'page-head' }, h('div', {},
    h('h1', { class: 'dash-hello', text: `${greeting()}, ${dash.name}` }),
    h('div', { class: 'sub', text: 'Here is what is happening in your music.' }))));

  if (dash.admin) {
    const a = dash.admin;
    main.append(section('To do', h('div', { class: 'todo' },
      stat(a.pendingUploads, a.pendingUploads === 1 ? 'upload to review' : 'uploads to review', '#/admin/review', a.pendingUploads > 0),
      stat(a.openSuggestions, a.openSuggestions === 1 ? 'new suggestion' : 'new suggestions', '#/suggestions', a.openSuggestions > 0),
      stat(a.pendingInvites, a.pendingInvites === 1 ? 'invite not used yet' : 'invites not used yet', '#/admin/users'),
      stat(a.scanning ? 'Scanning…' : a.lastError ? 'Problem' : a.tracks,
        a.scanning ? 'library scan running' : a.lastError ? 'last scan failed – open' : `songs · scanned ${a.lastScan ? fmtDate(a.lastScan) : 'not yet'}`,
        '#/admin/library', Boolean(a.lastError)))));
  }
  if (!newest.length) {
    main.append(empty(app.me.isAdmin
      ? 'Your library is empty. Check that the music folder is mounted, then scan it under Admin → Library.'
      : 'The library is empty for now.', 'album'));
  } else {
    if (recent.length) main.append(section('Continue listening', shelf(recent, albumCard), '#/albums?type=recent'));
    if (pls.length) main.append(section('Your playlists', shelf(pls, playlistCard), '#/playlists'));
    main.append(section('New in the library', shelf(newest, albumCard), '#/albums?type=newest'));
    main.append(section('Discover', shelf(random, albumCard), '#/albums?type=random'));
  }

  const hours = dash.seconds / 3600;
  const metric = (label, value, href) => h(href ? 'a' : 'div', { class: 'metric', ...(href ? { href } : {}) }, h('span', { text: label }), h('b', { text: String(value) }));
  const side = h('aside', { class: 'home-side', 'aria-label': 'Overview' }, nowCard());
  if (dash.requests.length) {
    side.append(h('div', { class: 'side-card' }, h('h3', { text: 'Your requests' }), ...dash.requests.slice(0, 8).map(requestRow)));
  }
  side.append(h('div', { class: 'side-card' }, h('h3', { text: 'Your listening' }),
    metric('Plays', dash.plays, '#/history'),
    hours >= 1 ? metric('Hours listened', hours >= 10 ? Math.round(hours) : hours.toFixed(1), '#/history')
      : metric('Minutes listened', Math.round(dash.seconds / 60), '#/history'),
    metric('Favorites', dash.favorites, '#/favorites'),
    dash.topArtist ? h('a', { class: 'metric', href: artistHref(dash.topArtist.id) }, h('span', { text: 'Top artist this month' }),
      h('b', { class: 'ellipsis', text: dash.topArtist.name, style: { fontSize: '16px', maxWidth: '150px' } })) : null));
  return h('div', { class: 'home' }, main, side);
}

// ---------------------------------------------------------------- albums
// ---------------------------------------------------------------- albums and artists (one page layout)
const ALBUM_SORTS = [
  ['name', 'Name (A–Z)'], ['artist', 'Artist (A–Z)'], ['year', 'Year (newest first)'], ['year_asc', 'Year (oldest first)'],
  ['newest', 'Recently added'], ['recent', 'Recently played'], ['frequent', 'Most played'], ['starred', 'Favorites'],
  ['highest', 'Top rated'], ['random', 'Random'],
];
const ARTIST_SORTS = [
  ['name', 'Name (A–Z)'], ['name_desc', 'Name (Z–A)'], ['albums', 'Most albums'], ['songs', 'Most songs'],
  ['newest', 'Recently added'], ['recent', 'Recently played'], ['frequent', 'Most played'], ['starred', 'Favorites'],
  ['random', 'Random'],
];
const LEGACY_SORT = { alphabeticalByName: 'name', alphabeticalByArtist: 'artist' }; // old links used ?type=

/** The page for Albums and Artists: title and sort menu on one row, the same grid, and a strip on the right edge. */
async function browsePage(kind, title, sorts, card, emptyText, q) {
  const type = q.get('type');
  const wanted = q.get('sort') || LEGACY_SORT[type] || type;
  const sort = sorts.some(([v]) => v === wanted) ? wanted : 'name';
  const { items, keys } = await api(`/browse/${kind}?sort=${sort}`);
  const view = document.getElementById('view');

  const sortSel = h('select', { class: 'input sort-select', 'aria-label': 'Sort' },
    sorts.map(([v, label]) => h('option', { value: v, text: label, selected: v === sort })));
  sortSel.addEventListener('change', () => { location.hash = `#/${kind}?sort=${sortSel.value}`; });
  const el = h('div', {}, h('div', { class: 'page-head' }, h('h1', { text: title }), h('div', { class: 'spacer' }), sortSel));
  if (!items.length) { el.append(empty(emptyText, kind === 'albums' ? 'album' : 'artist')); view.classList.remove('hide-scroll'); return el; }

  // The grid fills in batches as you scroll; jumping from the strip fills it up to the target first.
  const g = h('div', { class: 'grid' });
  const sentinel = h('div', { class: 'load-more' });
  let shown = 0;
  const fill = (upTo) => {
    const end = Math.min(items.length, Math.max(upTo, shown + PAGE));
    for (; shown < end; shown++) g.append(card(items[shown]));
    if (shown >= items.length) { io.disconnect(); sentinel.remove(); }
  };
  const io = new IntersectionObserver((entries) => { if (entries.some((x) => x.isIntersecting)) fill(0); }, { rootMargin: '600px' });
  el.append(g, sentinel);
  io.observe(sentinel);
  fill(0);

  const strip = keys.length > 1 ? jumpStrip(keys, view, (index) => {
    fill(index + 1);
    g.children[index]?.scrollIntoView({ block: 'start' });
  }, g) : null;
  view.classList.toggle('hide-scroll', Boolean(strip)); // the strip takes the scrollbar's place
  if (strip) el.append(strip);
  return el;
}

let stopStrip = null;

/** Letters or years along the right edge: tap or drag to jump; the current one is highlighted. */
function jumpStrip(allKeys, view, jump, grid) {
  const box = view.getBoundingClientRect();
  const room = Math.max(5, Math.floor((box.height - 24) / 17));
  const step = Math.ceil(allKeys.length / room); // too many years for the height: show every nth
  const keys = allKeys.filter((_, i) => i % step === 0);
  const strip = h('div', { class: 'jump-strip', role: 'navigation', 'aria-label': 'Jump to',
    style: { top: `${box.top + 12}px`, bottom: `${innerHeight - box.bottom + 12}px` } },
  keys.map(([label, index]) => h('span', { text: label, dataset: { index: String(index) } })));
  const goTo = (x, y) => {
    const t = document.elementFromPoint(x, y);
    if (t && t.parentElement === strip) jump(Number(t.dataset.index));
  };
  strip.addEventListener('pointerdown', (e) => { strip.setPointerCapture(e.pointerId); goTo(e.clientX, e.clientY); });
  strip.addEventListener('pointermove', (e) => { if (strip.hasPointerCapture(e.pointerId)) goTo(e.clientX, e.clientY); });
  let queued = false;
  const mark = (tries = 0) => {
    queued = false;
    if (!strip.isConnected) { // the page is still fading in; try again in a moment
      if (tries < 60) requestAnimationFrame(() => mark(tries + 1));
      return;
    }
    const top = view.getBoundingClientRect().top + 8;
    let lo = 0;
    let hi = grid.children.length - 1;
    while (lo < hi) { // last card whose top has passed the top edge of the view
      const mid = (lo + hi + 1) >> 1;
      if (grid.children[mid].getBoundingClientRect().top <= top + 4) lo = mid; else hi = mid - 1;
    }
    let current = null;
    for (const s of strip.children) { if (Number(s.dataset.index) <= lo) current = s; s.classList.remove('on'); }
    (current || strip.firstElementChild)?.classList.add('on');
  };
  const onScroll = () => { if (!queued) { queued = true; requestAnimationFrame(() => mark()); } };
  stopStrip?.(); // one scroll listener at a time
  view.addEventListener('scroll', onScroll, { passive: true });
  stopStrip = () => view.removeEventListener('scroll', onScroll);
  requestAnimationFrame(() => mark());
  return strip;
}

export function albums(_p, q) {
  return browsePage('albums', 'Albums', ALBUM_SORTS, albumCard, 'No albums here yet.', q);
}

// ---------------------------------------------------------------- album
export async function album([id]) {
  const al = (await sub('getAlbum', { id })).album;
  const songs = list(al.song);
  const meta = [
    al.artistId ? link(artistHref(al.artistId), al.artist) : al.artist,
    al.year ? ` · ${al.year}` : '',
    al.genre ? ' · ' : '', al.genre ? link(`#/genre/${encodeURIComponent(al.genre)}`, al.genre) : '',
    ` · ${plural(al.songCount, 'song')}, ${fmtDuration(al.duration)}`,
  ];
  const more = iconBtn('more', 'More', (e) => showMenu(e, [
    { label: 'Play next', icon: 'playNext', action: () => app.player.playNext(songs) },
    { label: 'Add to queue', icon: 'queue', action: () => app.player.enqueue(songs) },
    { label: 'Add to playlist…', icon: 'add', action: () => addToPlaylist(songs) },
  ]));
  return h('div', {},
    h('div', { class: 'hero' }, cover(al.coverArt, 600),
      h('div', { class: 'info' }, h('div', { class: 'kind', text: al.isCompilation ? 'Compilation' : 'Album' }),
        h('h1', { text: al.name }), h('div', { class: 'meta' }, meta),
        h('div', { class: 'actions' }, ...playButtons(async () => songs), starButton(al, 'album'), ratingStars(al), more))),
    songTable(songs, { album: false, number: 'track', discs: true }));
}

// ---------------------------------------------------------------- artists
export function artists(_p, q) {
  return browsePage('artists', 'Artists', ARTIST_SORTS, artistCard, 'No artists yet.', q);
}

export async function artist([id]) {
  const ar = (await sub('getArtist', { id })).artist;
  const albumsList = list(ar.album);
  const top = list((await sub('getTopSongs', { artist: ar.name, count: 10 }).catch(() => ({ topSongs: {} }))).topSongs.song);
  const el = h('div', {},
    h('div', { class: 'hero' }, cover(ar.coverArt, 600, { round: true, fallback: 'artist' }),
      h('div', { class: 'info' }, h('div', { class: 'kind', text: 'Artist' }), h('h1', { text: ar.name }),
        h('div', { class: 'meta', text: plural(ar.albumCount, 'album') }),
        h('div', { class: 'actions' }, ...playButtons(() => artistSongs(id)), starButton(ar, 'artist')))));
  if (top.length) el.append(section('Popular songs', songTable(top, { cover: true })));
  el.append(section('Albums', grid(albumsList, albumCard)));
  return el;
}

// ---------------------------------------------------------------- genres
export async function genres() {
  const gs = list((await sub('getGenres')).genres.genre).sort((a, b) => b.songCount - a.songCount);
  const el = h('div', {}, head('Genres', plural(gs.length, 'genre')));
  if (!gs.length) { el.append(empty('No genres found in your tags.', 'genre')); return el; }
  el.append(h('div', { class: 'chips' }, gs.map((g) => h('a', { class: 'chip', href: `#/genre/${encodeURIComponent(g.value)}` },
    g.value, h('small', { text: `${g.albumCount} albums · ${g.songCount} songs` })))));
  return el;
}

export async function genre([name], q) {
  const tab = q.get('tab') || 'albums';
  const el = h('div', {}, head(name, 'Genre',
    h('button', {
      class: 'btn primary', type: 'button',
      onclick: async () => {
        try {
          const songs = list((await sub('getRandomSongs', { genre: name, size: 200 })).randomSongs.song);
          app.player.playList(songs, 0);
        } catch (e) { showError(e); }
      },
    }, icon('shuffle'), 'Shuffle genre')));
  el.append(h('div', { class: 'tabs' }, ['albums', 'songs'].map((t) => h('a', {
    class: `tab${t === tab ? ' on' : ''}`, href: `#/genre/${encodeURIComponent(name)}?tab=${t}`, text: t === 'albums' ? 'Albums' : 'Songs',
  }))));
  if (tab === 'songs') {
    const box = h('div');
    el.append(box);
    const all = [];
    await pager(el, async (offset) => list((await sub('getSongsByGenre', { genre: name, count: 100, offset })).songsByGenre.song),
      (items) => { all.push(...items); box.replaceChildren(songTable(all, { cover: true })); }, 100);
  } else {
    const g = h('div', { class: 'grid' });
    el.append(g);
    await pager(el, async (offset) => list((await sub('getAlbumList2', { type: 'byGenre', genre: name, size: PAGE, offset })).albumList2.album),
      (items) => items.forEach((a) => g.append(albumCard(a))), PAGE);
  }
  return el;
}

// ---------------------------------------------------------------- years
export async function years() {
  const ys = await api('/years');
  const el = h('div', {}, head('Years'));
  if (!ys.length) { el.append(empty('No years found in your tags.', 'calendar')); return el; }
  const decades = new Map();
  ys.forEach((y) => {
    const d = Math.floor(y.year / 10) * 10;
    if (!decades.has(d)) decades.set(d, []);
    decades.get(d).push(y);
  });
  for (const [d, items] of [...decades.entries()].sort((a, b) => b[0] - a[0])) {
    el.append(section(`${d}s`, h('div', { class: 'chips' }, items.map((y) => h('a', { class: 'chip', href: `#/year/${y.year}` },
      String(y.year), h('small', { text: plural(y.albums, 'album') }))))));
  }
  return el;
}

export async function year([y]) {
  const n = Number(y);
  const items = list((await sub('getAlbumList2', { type: 'byYear', fromYear: n, toYear: n, size: 500 })).albumList2.album);
  return h('div', {}, head(String(n), plural(items.length, 'album'),
    h('a', { class: 'btn', href: `#/year/${n - 1}` }, '← ', String(n - 1)), h('a', { class: 'btn', href: `#/year/${n + 1}` }, String(n + 1), ' →')),
  items.length ? grid(items, albumCard) : empty('No albums from this year.', 'calendar'));
}

// ---------------------------------------------------------------- songs
export async function songs(_p, q) {
  const filter = q.get('q') || '';
  const input = h('input', { class: 'input', placeholder: 'Filter songs…', value: filter, style: { maxWidth: '320px' } });
  let t;
  input.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => { location.hash = `#/songs${input.value.trim() ? `?q=${encodeURIComponent(input.value.trim())}` : ''}`; }, 400);
  });
  const el = h('div', {}, head('Songs', '', input));
  const box = h('div');
  el.append(box);
  const all = [];
  await pager(el, async (offset) => list((await sub('search3', {
    query: filter, songCount: 100, songOffset: offset, artistCount: 0, albumCount: 0,
  })).searchResult3.song), (items) => {
    all.push(...items);
    box.replaceChildren(all.length ? songTable(all, { cover: true }) : empty('No songs found.'));
  }, 100);
  setTimeout(() => { if (filter) { input.focus(); input.setSelectionRange(filter.length, filter.length); } }, 0);
  return el;
}

// ---------------------------------------------------------------- folders
export async function folders([id]) {
  let dirs; let songsHere; let title = 'Folders'; let parent = null;
  if (!id) {
    const idx = (await sub('getIndexes')).indexes;
    dirs = list(idx.index).flatMap((i) => list(i.artist));
    songsHere = list(idx.child);
  } else {
    const d = (await sub('getMusicDirectory', { id })).directory;
    title = d.name;
    parent = d.parent;
    const children = list(d.child);
    dirs = children.filter((c) => c.isDir).map((c) => ({ id: c.id, name: c.title }));
    songsHere = children.filter((c) => !c.isDir);
  }
  const el = h('div', {}, head(title, id ? '' : 'Browse the music folder as it is on disk',
    id ? h('a', { class: 'btn', href: parent ? `#/folders/${encodeURIComponent(parent)}` : '#/folders' }, icon('back'), 'Up') : null));
  if (dirs.length) {
    el.append(h('div', { class: 'grid' }, dirs.map((d) => h('div', { class: 'card' },
      cover(d.id, 300, { fallback: 'folder' }),
      h('div', { class: 'title ellipsis' }, h('a', { class: 'stretch', href: `#/folders/${encodeURIComponent(d.id)}`, text: d.name }))))));
  }
  if (songsHere.length) {
    el.append(section('Songs', h('div', {}, h('div', { class: 'actions row', style: { marginBottom: '8px' } }, ...playButtons(async () => songsHere)),
      songTable(songsHere, { cover: true }))));
  }
  if (!dirs.length && !songsHere.length) el.append(empty('This folder is empty.', 'folder'));
  return el;
}

// ---------------------------------------------------------------- favorites
export async function favorites(_p, q) {
  const tab = q.get('tab') || 'songs';
  const st = (await sub('getStarred2')).starred2;
  const counts = { songs: list(st.song).length, albums: list(st.album).length, artists: list(st.artist).length };
  const el = h('div', {}, head('Favorites'));
  el.append(h('div', { class: 'tabs' }, Object.keys(counts).map((t) => h('a', {
    class: `tab${t === tab ? ' on' : ''}`, href: `#/favorites?tab=${t}`, text: `${t[0].toUpperCase()}${t.slice(1)} (${counts[t]})`,
  }))));
  if (tab === 'albums') el.append(counts.albums ? grid(st.album, albumCard) : empty('Tap the heart on an album to add it here.', 'heart'));
  else if (tab === 'artists') el.append(counts.artists ? grid(st.artist, artistCard) : empty('Tap the heart on an artist to add it here.', 'heart'));
  else {
    const s = list(st.song);
    el.append(s.length ? h('div', {}, h('div', { class: 'row', style: { marginBottom: '12px' } }, ...playButtons(async () => s)),
      songTable(s, { cover: true })) : empty('Tap the heart on a song to add it here.', 'heart'));
  }
  return el;
}

// ---------------------------------------------------------------- history & stats
export async function history() {
  const [stats, plays] = await Promise.all([api('/stats'), api('/history?limit=100')]);
  const el = h('div', {}, head('Your listening', stats.since ? `Since ${fmtDate(stats.since)}` : ''));
  el.append(h('div', { class: 'stats' },
    h('div', { class: 'stat' }, h('b', { text: stats.plays }), h('span', { text: 'plays' })),
    h('div', { class: 'stat' }, h('b', { text: fmtDuration(stats.seconds) }), h('span', { text: 'listened' })),
    h('div', { class: 'stat' }, h('b', { text: stats.distinctSongs }), h('span', { text: 'different songs' }))));
  if (!stats.plays) { el.append(empty('Play some music and your stats will show up here.', 'history')); return el; }
  if (stats.topArtists.length) el.append(section('Top artists', shelf(stats.topArtists, artistCard)));
  if (stats.topAlbums.length) el.append(section('Top albums', shelf(stats.topAlbums, albumCard)));
  el.append(section('Top songs', songTable(stats.topSongs, { cover: true, extra: (s) => plural(s.playCount, 'play'), extraLabel: 'Plays' })));
  el.append(section('Recently played', songTable(plays.map((p) => p.song), {
    cover: true, extra: (s, i) => fmtDate(plays[i].playedAt), extraLabel: 'Played',
  })));
  return el;
}

// ---------------------------------------------------------------- playlists
export async function playlists() {
  const pls = list((await sub('getPlaylists')).playlists.playlist);
  const mine = pls.filter((p) => !p.readonly);
  const shared = pls.filter((p) => p.readonly);
  const el = h('div', {}, head('Playlists', '', h('button', {
    class: 'btn primary', type: 'button',
    onclick: async () => {
      const name = await promptDialog('New playlist', 'Name', '', 'Create');
      if (!name) return;
      try {
        const pl = (await sub('createPlaylist', { name })).playlist;
        app.playlistsChanged();
        location.hash = `#/playlist/${pl.id}`;
      } catch (e) { showError(e); }
    },
  }, icon('add'), 'New playlist')));
  el.append(section('Your playlists', mine.length ? grid(mine, playlistCard) : empty('No playlists yet. Create one, or use “Add to playlist” on any song.', 'playlist')));
  if (shared.length) el.append(section('Shared with everyone', grid(shared, playlistCard)));
  return el;
}

export async function playlist([id]) {
  const pl = (await sub('getPlaylist', { id })).playlist;
  let entries = list(pl.entry);
  const own = !pl.readonly;
  const save = async (ids) => {
    await sub('createPlaylist', { playlistId: pl.id, songId: ids });
    app.playlistsChanged();
  };
  const el = h('div');
  const render = () => {
    const table = songTable(entries, {
      cover: true,
      reorder: own ? async (from, to) => {
        const moved = entries.slice();
        const [x] = moved.splice(from, 1);
        moved.splice(to, 0, x);
        try { await save(moved.map((s) => s.id)); entries = moved; render(); } catch (e) { showError(e); }
      } : null,
      menuExtra: own ? (s, i) => ['sep', {
        label: 'Remove from playlist', icon: 'trash', danger: true,
        action: async () => {
          try {
            await sub('updatePlaylist', { playlistId: pl.id, songIndexToRemove: i });
            entries.splice(i, 1);
            app.playlistsChanged();
            render();
          } catch (e) { showError(e); }
        },
      }] : null,
    });
    el.replaceChildren(
      h('div', { class: 'hero' }, cover(pl.coverArt, 600, { fallback: 'playlist' }),
        h('div', { class: 'info' }, h('div', { class: 'kind', text: pl.public ? 'Shared playlist' : 'Playlist' }),
          h('h1', { text: pl.name }),
          pl.comment ? h('div', { class: 'muted', text: pl.comment }) : null,
          h('div', { class: 'meta', text: `By ${pl.owner} · ${plural(entries.length, 'song')}, ${fmtDuration(entries.reduce((n, s) => n + (s.duration || 0), 0))}` }),
          h('div', { class: 'actions' }, ...playButtons(async () => entries),
            own ? h('button', { class: 'btn', type: 'button', onclick: () => editPlaylist(pl) }, icon('edit'), 'Edit') : null,
            own ? h('button', {
              class: 'btn danger', type: 'button',
              onclick: async () => {
                if (!await confirmDialog('Delete playlist', `Delete “${pl.name}”? The songs stay in the library.`, 'Delete', true)) return;
                try { await sub('deletePlaylist', { id: pl.id }); app.playlistsChanged(); location.hash = '#/playlists'; } catch (e) { showError(e); }
              },
            }, icon('trash'), 'Delete') : null))),
      entries.length ? table : empty(own ? 'Empty playlist. Use “Add to playlist” in any song menu.' : 'This playlist is empty.', 'playlist'),
      own && entries.length > 1 ? h('p', { class: 'faint', text: 'Tip: drag songs to change their order.' }) : null);
  };
  render();
  return el;
}

async function editPlaylist(pl) {
  const name = h('input', { class: 'input', value: pl.name, maxlength: 200 });
  const comment = h('textarea', { class: 'input', rows: 3, maxlength: 1000 });
  comment.value = pl.comment || '';
  const pub = h('input', { type: 'checkbox', checked: pl.public });
  const ok = await dialog('Edit playlist', h('div', { class: 'form-grid' },
    h('label', { class: 'field' }, 'Name', name),
    h('label', { class: 'field' }, 'Description', comment),
    h('label', { class: 'check' }, pub, 'Share with all users (they can listen, not change it)')), [
    { label: 'Cancel', value: false },
    {
      label: 'Save', primary: true, submit: true,
      action: async () => {
        if (!name.value.trim()) { name.classList.add('bad'); return false; }
        try {
          await sub('updatePlaylist', { playlistId: pl.id, name: name.value.trim(), comment: comment.value, public: pub.checked });
          return true;
        } catch (e) { showError(e); return false; }
      },
    },
  ]);
  if (ok) { app.playlistsChanged(); window.dispatchEvent(new Event('hashchange')); }
}

// ---------------------------------------------------------------- search
export async function search(_p, q) {
  const query = (q.get('q') || '').trim();
  const el = h('div', {}, head(query ? `Results for “${query}”` : 'Search'));
  if (!query) { el.append(empty('Type in the search box at the top.', 'search')); return el; }
  const r = (await sub('search3', { query, artistCount: 12, albumCount: 18, songCount: 50 })).searchResult3;
  const [ars, als, sgs] = [list(r.artist), list(r.album), list(r.song)];
  if (!ars.length && !als.length && !sgs.length) { el.append(empty('Nothing found.', 'search')); return el; }
  if (sgs.length) el.append(section('Songs', songTable(sgs, { cover: true }), sgs.length >= 50 ? `#/songs?q=${encodeURIComponent(query)}` : null));
  if (als.length) el.append(section('Albums', grid(als, albumCard)));
  if (ars.length) el.append(section('Artists', grid(ars, artistCard)));
  return el;
}

export { albumSongs };
