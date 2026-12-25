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
import { SONG_FIELDS, ALBUM_FIELDS, ARTIST_FIELDS, matches, sortControl, sortedList, sorter } from './sort.js';

const PAGE = 60;

function head(title, sub_ = '', ...extra) {
  return h('div', { class: 'page-head' }, h('div', {}, h('h1', { text: title }), sub_ ? h('div', { class: 'sub', text: sub_ }) : null),
    h('div', { class: 'spacer' }), ...extra);
}

function playButtons(getSongs, playlist = false) {
  const run = async (shuffle) => {
    try {
      const songs = await getSongs();
      if (!songs.length) { toast('Nothing to play'); return; }
      app.player.playList(songs, 0, { shuffle, playlist });
    } catch (e) { showError(e); }
  };
  return [
    h('button', { class: 'icon-btn big', type: 'button', title: 'Play', 'aria-label': 'Play', onclick: () => run(false) }, icon('play')),
    iconBtn('shuffle', 'Shuffle', () => run(true)),
  ];
}

/** The sort control on its own line above a list. */
function sortRow({ control, box }) {
  return [h('div', { class: 'sort-row' }, control), box];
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
      h('div', { class: 'opens-player', onclick: () => app.openPlayer() }, cover(song ? song.coverArt : null, 400)),
      song ? h('div', { class: 't ellipsis' }, h('a', { href: '#', onclick: (e) => { e.preventDefault(); app.openPlayer(); } }, song.title))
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
/** Sort key and direction from the address; old links are translated. */
function sortFromQuery(q, fields, first) {
  const old = { alphabeticalByName: ['name'], alphabeticalByArtist: ['artist'], byYear: ['year'], year_asc: ['year', 'asc'], name_desc: ['name', 'desc'] };
  let key = q.get('sort') || q.get('type');
  let dir = q.get('dir');
  if (old[key]) [key, dir = dir] = old[key];
  const field = fields.find((f) => f[0] === key) || fields.find((f) => f[0] === first);
  return [field[0], dir === 'asc' || dir === 'desc' ? dir : field[2]];
}

/** A sort control whose choice lives in the address, so the server sorts the whole list. */
function urlSort(path, q, fields, first) {
  const [sort, dir] = sortFromQuery(q, fields, first);
  const control = sortControl(fields, sort, dir, (k, d) => {
    const next = new URLSearchParams(q);
    next.delete('type');
    next.set('sort', k);
    next.set('dir', d);
    location.hash = `${path}?${next}`;
  });
  return { sort, dir, control, field: fields.find((f) => f[0] === sort) };
}

/** Song table sorting kept in the address, so the server sorts the whole library. */
function urlSongSort(path, q) {
  const raw = q.get('sort') || '';
  const field = SONG_FIELDS.find((f) => f[0] === raw);
  const key = field || raw === 'random' ? raw : '';
  const dir = q.get('dir') === 'desc' ? 'desc' : 'asc';
  const set = (k, d) => {
    const next = new URLSearchParams(q);
    ['sort', 'dir', 'seed'].forEach((name) => next.delete(name));
    if (k) next.set('sort', k);
    if (k === 'random') next.set('seed', 1 + Math.floor(Math.random() * 1e9));
    else if (k) next.set('dir', d);
    location.hash = `${path}?${next}`;
  };
  const params = key ? { sort: key, dir, ...(key === 'random' ? { seed: q.get('seed') || 0 } : {}) } : {};
  return { field, params, table: { fields: SONG_FIELDS, key, dir, set } };
}

/** Songs from the server, 100 at a time, already sorted. */
function pagedSongs(el, params, opts) {
  const box = h('div');
  el.append(box);
  const all = [];
  return pager(el, (offset) => api(`/songs?${new URLSearchParams({ ...params, offset, limit: 100 })}`), (items) => {
    all.push(...items);
    box.replaceChildren(all.length ? songTable(all, opts) : empty('No songs found.'));
  }, 100);
}

const SIZES = ['normal', 'big', 'small']; // big = 50% larger, small = 50% smaller
const gridSize = () => (SIZES.includes(localStorage.getItem('zvuk.gridSize')) ? localStorage.getItem('zvuk.gridSize') : 'normal');

/** The page for Albums and Artists: title, size button and sort menu on one row, then the same grid. */
async function browsePage(kind, title, fields, card, emptyText, q) {
  const { sort, dir, control } = urlSort(`#/${kind}`, q, fields, 'name');
  const query = q.get('q') || '';
  const items = (await api(`/browse/${kind}?sort=${sort}&dir=${dir}`)).items.filter((x) => matches(query, x.name, x.artist || ''));
  const sizeBtn = h('button', { class: 'icon-btn size-btn', type: 'button' }, icon('grid'));
  const paint = (turns) => {
    const now = gridSize();
    sizeBtn.title = `Size: ${now} (click for ${SIZES[(SIZES.indexOf(now) + 1) % 3]})`;
    sizeBtn.setAttribute('aria-label', sizeBtn.title);
    sizeBtn.firstElementChild.style.rotate = `${turns * 90}deg`;
  };
  let turns = 0;
  sizeBtn.addEventListener('click', () => {
    localStorage.setItem('zvuk.gridSize', SIZES[(SIZES.indexOf(gridSize()) + 1) % 3]);
    g.className = `grid size-${gridSize()}`;
    paint(++turns);
  });
  const el = h('div', {}, h('div', { class: 'page-head browse-head' }, h('h1', { text: title }), h('div', { class: 'spacer' }), sizeBtn, control));
  if (!items.length) { el.append(empty(query ? 'Nothing found.' : emptyText, kind === 'albums' ? 'album' : 'artist')); return el; }

  // The grid fills in batches as you scroll.
  const g = h('div', { class: `grid size-${gridSize()}` });
  const sentinel = h('div', { class: 'load-more' });
  let shown = 0;
  const fill = (upTo) => {
    const end = Math.min(items.length, Math.max(upTo, shown + PAGE));
    for (; shown < end; shown++) g.append(card(items[shown]));
    if (shown >= items.length) { io.disconnect(); sentinel.remove(); } else { io.unobserve(sentinel); io.observe(sentinel); } // re-check: a small grid may still not fill the screen
  };
  const io = new IntersectionObserver((entries) => { if (entries.some((x) => x.isIntersecting)) fill(0); }, { rootMargin: '600px' });
  el.append(g, sentinel);
  io.observe(sentinel);
  fill(0);
  paint(0);
  return el;
}

export function albums(_p, q) {
  return browsePage('albums', 'Albums', ALBUM_FIELDS, albumCard, 'No albums here yet.', q);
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
    sortedList(SONG_FIELDS.filter((f) => f[0] !== 'album'), 'Track order', songs,
      (shown, by) => songTable(shown, { album: false, number: 'track', discs: !by.key, sorted: by.field, sort: by.table })).box);
}

// ---------------------------------------------------------------- artists
export function artists(_p, q) {
  return browsePage('artists', 'Artists', ARTIST_FIELDS, artistCard, 'No artists yet.', q);
}

export async function artist([id]) {
  const [ar, songs] = await Promise.all([sub('getArtist', { id }).then((r) => r.artist), artistSongs(id)]);
  const albumsList = list(ar.album);
  // "Album order" follows the albums above (by year); appearances on other artists' albums come last.
  const rank = new Map(albumsList.map((a, i) => [a.id, i]));
  const at = (s) => (rank.has(s.albumId) ? rank.get(s.albumId) : albumsList.length);
  songs.sort((a, b) => at(a) - at(b));
  let shownSongs = songs;
  const all = sortedList(SONG_FIELDS, 'Album order', songs, (shown, by) => {
    shownSongs = shown;
    return shown.length ? songTable(shown, { cover: true, details: true, sorted: by.field, sort: by.table }) : empty('No songs found.');
  }, 'artist');
  const el = h('div', {},
    h('div', { class: 'hero' }, cover(ar.coverArt, 600, { round: true, fallback: 'artist' }),
      h('div', { class: 'info' }, h('div', { class: 'kind', text: 'Artist' }), h('h1', { text: ar.name }),
        h('div', { class: 'meta', text: `${plural(ar.albumCount, 'album')} · ${plural(songs.length, 'song')}` }),
        h('div', { class: 'actions' }, ...playButtons(async () => shownSongs), starButton(ar, 'artist')))));
  if (albumsList.length) el.append(section('Albums', shelf(albumsList, albumCard)));
  el.append(section('All songs', all.box));
  return el;
}

// ---------------------------------------------------------------- genres
const GENRE_FIELDS = [
  ['name', 'Name', 'asc', (g) => g.value],
  ['albums', 'Album count', 'desc', (g) => g.albumCount],
  ['songs', 'Song count', 'desc', (g) => g.songCount],
];

export async function genres() {
  const gs = list((await sub('getGenres')).genres.genre).sort((a, b) => b.songCount - a.songCount);
  if (!gs.length) return h('div', {}, head('Genres', plural(gs.length, 'genre')), empty('No genres found in your tags.', 'genre'));
  const all = sortedList(GENRE_FIELDS, 'Most songs', gs, (shown) => h('div', { class: 'chips' }, shown.map((g) => h('a', { class: 'chip', href: `#/genre/${encodeURIComponent(g.value)}` },
    g.value, h('small', { text: `${g.albumCount} albums · ${g.songCount} songs` })))), 'genres');
  return h('div', {}, head('Genres', plural(gs.length, 'genre'), all.control), all.box);
}

export async function genre([name], q) {
  const tab = q.get('tab') || 'albums';
  const path = `#/genre/${encodeURIComponent(name)}`;
  const by = tab === 'songs' ? urlSongSort(path, q) : urlSort(path, q, ALBUM_FIELDS, 'name');
  const el = h('div', {}, head(name, 'Genre', by.control,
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
    class: `tab${t === tab ? ' on' : ''}`, href: `${path}?tab=${t}`, text: t === 'albums' ? 'Albums' : 'Songs',
  }))));
  if (tab === 'songs') await pagedSongs(el, { genre: name, ...by.params }, { cover: true, sorted: by.field, sort: by.table });
  else el.append(grid((await api(`/browse/albums?${new URLSearchParams({ genre: name, sort: by.sort, dir: by.dir })}`)).items, albumCard));
  return el;
}

// ---------------------------------------------------------------- years
const YEAR_FIELDS = [['year', 'Year', 'desc', (y) => y.year], ['albums', 'Album count', 'desc', (y) => y.albums]];

const yearChip = (y) => h('a', { class: 'chip', href: `#/year/${y.year}` }, String(y.year), h('small', { text: plural(y.albums, 'album') }));

export async function years(_p, q) {
  const query = q.get('q') || '';
  const ys = (await api('/years')).filter((y) => matches(query, y.year)); // newest first
  if (!ys.length) return h('div', {}, head('Years'), empty(query ? 'Nothing found.' : 'No years found in your tags.', 'calendar'));
  const all = sortedList(YEAR_FIELDS, 'Newest first', ys, (shown, by) => {
    if (by.key === 'albums') return h('div', { class: 'chips' }, shown.map(yearChip));
    const decades = new Map();
    shown.forEach((y) => {
      const d = Math.floor(y.year / 10) * 10;
      if (!decades.has(d)) decades.set(d, []);
      decades.get(d).push(y);
    });
    return h('div', {}, [...decades].map(([d, items]) => section(`${d}s`, h('div', { class: 'chips' }, items.map(yearChip)))));
  }, 'years');
  return h('div', {}, head('Years', '', all.control), all.box);
}

export async function year([y], q) {
  const n = Number(y);
  const by = urlSort(`#/year/${n}`, q, ALBUM_FIELDS.filter((f) => f[0] !== 'year'), 'name');
  const { items } = await api(`/browse/albums?${new URLSearchParams({ year: n, sort: by.sort, dir: by.dir })}`);
  return h('div', {}, head(String(n), plural(items.length, 'album'), by.control,
    h('a', { class: 'btn', href: `#/year/${n - 1}` }, '← ', String(n - 1)), h('a', { class: 'btn', href: `#/year/${n + 1}` }, String(n + 1), ' →')),
  items.length ? grid(items, albumCard) : empty('No albums from this year.', 'calendar'));
}

// ---------------------------------------------------------------- songs
export async function songs(_p, q) {
  const filter = q.get('q') || '';
  const by = urlSongSort('#/songs', q);
  const el = h('div', {}, head('Songs', filter ? `Matching “${filter}”` : ''));
  await pagedSongs(el, { q: filter, ...by.params }, { cover: true, sorted: by.field, sort: by.table });
  return el;
}

// ---------------------------------------------------------------- folders
const FOLDER_FIELDS = [['name', 'Name', 'asc', (d) => d.name]];

export async function folders([id], q) {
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
  const query = q.get('q') || '';
  dirs = dirs.filter((d) => matches(query, d.name));
  songsHere = songsHere.filter((s) => matches(query, s.title, s.artist));
  const el = h('div', {}, head(title, id ? '' : 'Browse the music folder as it is on disk',
    id ? h('a', { class: 'btn', href: parent ? `#/folders/${encodeURIComponent(parent)}` : '#/folders' }, icon('back'), 'Up') : null));
  if (dirs.length) {
    const sorted = sortedList(FOLDER_FIELDS, 'Default order', dirs, (shown) => h('div', { class: 'grid' }, shown.map((d) => h('div', { class: 'card' },
      cover(d.id, 300, { fallback: 'folder' }),
      h('div', { class: 'title ellipsis' }, h('a', { class: 'stretch', href: `#/folders/${encodeURIComponent(d.id)}`, text: d.name }))))), 'folders');
    el.append(...sortRow(sorted));
  }
  if (songsHere.length) {
    let shownSongs = songsHere;
    const sorted = sortedList(SONG_FIELDS, 'Default order', songsHere, (shown, by) => {
      shownSongs = shown;
      return songTable(shown, { cover: true, sorted: by.field, sort: by.table });
    }, 'folder-songs');
    el.append(section('Songs', h('div', {}, h('div', { class: 'actions row', style: { marginBottom: '8px' } }, ...playButtons(async () => shownSongs)),
      sorted.box)));
  }
  if (!dirs.length && !songsHere.length) el.append(empty(query ? 'Nothing found in this folder.' : 'This folder is empty.', 'folder'));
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
  // only the sorts whose values these lists carry
  const artistFields = ARTIST_FIELDS.filter((f) => f[3]);
  if (tab === 'albums') {
    el.append(...(counts.albums ? sortRow(sortedList(ALBUM_FIELDS.filter((f) => f[3]), 'Default order', list(st.album), (shown) => grid(shown, albumCard), 'fav-albums'))
      : [empty('Tap the heart on an album to add it here.', 'heart')]));
  } else if (tab === 'artists') {
    el.append(...(counts.artists ? sortRow(sortedList(artistFields, 'Default order', list(st.artist), (shown) => grid(shown, artistCard), 'fav-artists'))
      : [empty('Tap the heart on an artist to add it here.', 'heart')]));
  } else if (counts.songs) {
    let shownSongs = list(st.song);
    const sorted = sortedList(SONG_FIELDS, 'Default order', list(st.song), (shown, by) => {
      shownSongs = shown;
      return songTable(shown, { cover: true, sorted: by.field, sort: by.table });
    }, 'fav-songs');
    el.append(h('div', { class: 'actions row' }, ...playButtons(async () => shownSongs)), sorted.box);
  } else el.append(empty('Tap the heart on a song to add it here.', 'heart'));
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
  const top = sortedList(SONG_FIELDS, 'Most played', stats.topSongs, (shown, by) => songTable(shown,
    { cover: true, sorted: by.field, sort: by.table, extra: (s) => plural(s.playCount, 'play'), extraLabel: 'Plays', extraSort: 'plays' }));
  el.append(section('Top songs', top.box));
  // each row carries its own play time, so it stays right in any order
  const recent = sortedList(SONG_FIELDS, 'Latest first', plays.map((p) => ({ ...p.song, playedAt: p.playedAt, played: p.playedAt })), (shown, by) => songTable(shown,
    { cover: true, sorted: by.field, sort: by.table, extra: (s) => fmtDate(s.playedAt), extraLabel: 'Played', extraSort: 'played' }));
  el.append(section('Recently played', recent.box));
  return el;
}

// ---------------------------------------------------------------- playlists
const PLAYLIST_FIELDS = [
  ['name', 'Name', 'asc', (p) => p.name],
  ['songs', 'Song count', 'desc', (p) => p.songCount],
  ['duration', 'Duration', 'desc', (p) => p.duration],
  ['created', 'Date created', 'desc', (p) => p.created],
  ['changed', 'Last changed', 'desc', (p) => p.changed],
  ['owner', 'Owner', 'asc', (p) => p.owner],
];

export async function playlists() {
  const pls = list((await sub('getPlaylists')).playlists.playlist);
  const by = sorter(PLAYLIST_FIELDS, 'Default order', () => draw(), 'playlists');
  const lists = h('div');
  const draw = () => {
    const shown = by.apply(pls);
    const mine = shown.filter((p) => !p.readonly);
    const shared = shown.filter((p) => p.readonly);
    lists.replaceChildren(section('Your playlists', mine.length ? grid(mine, playlistCard) : empty('No playlists yet. Create one, or use “Add to playlist” on any song.', 'playlist')),
      ...(shared.length ? [section('Shared with everyone', grid(shared, playlistCard))] : []));
  };
  const el = h('div', {}, head('Playlists', '', by.control, h('button', {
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
  el.append(lists);
  draw();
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
  // Sorting only changes the view; dragging works in playlist order, so positions stay true.
  const by = sorter(SONG_FIELDS, 'Playlist order', () => render());
  const render = () => {
    const table = songTable(by.apply(entries), {
      cover: true,
      sorted: by.field,
      sort: by.table,
      playlist: true,
      reorder: own && !by.key ? async (from, to) => {
        const moved = entries.slice();
        const [x] = moved.splice(from, 1);
        moved.splice(to, 0, x);
        try { await save(moved.map((s) => s.id)); entries = moved; render(); } catch (e) { showError(e); }
      } : null,
      menuExtra: own ? (song) => ['sep', {
        label: 'Remove from playlist', icon: 'trash', danger: true,
        action: async () => {
          try {
            const at = entries.indexOf(song); // its place in the playlist, not in the sorted view
            await sub('updatePlaylist', { playlistId: pl.id, songIndexToRemove: at });
            entries.splice(at, 1);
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
          h('div', { class: 'actions' }, ...playButtons(async () => by.apply(entries), true),
            own ? h('button', { class: 'btn', type: 'button', onclick: () => editPlaylist(pl) }, icon('edit'), 'Edit') : null,
            own ? h('button', {
              class: 'btn danger', type: 'button',
              onclick: async () => {
                if (!await confirmDialog('Delete playlist', `Delete “${pl.name}”? The songs stay in the library.`, 'Delete', true)) return;
                try { await sub('deletePlaylist', { id: pl.id }); app.playlistsChanged(); location.hash = '#/playlists'; } catch (e) { showError(e); }
              },
            }, icon('trash'), 'Delete') : null))),
      entries.length ? table : empty(own ? 'Empty playlist. Use “Add to playlist” in any song menu.' : 'This playlist is empty.', 'playlist'),
      own && entries.length > 1 ? h('p', { class: 'faint', text: by.key ? 'Choose “Original order” under the sort button to drag songs around.' : 'Tip: drag songs to change their order.' }) : null);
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
  if (sgs.length) {
    const found = sortedList(SONG_FIELDS, 'Default order', sgs, (shown, by) => songTable(shown, { cover: true, sorted: by.field, sort: by.table }));
    el.append(section('Songs', found.box, sgs.length >= 50 ? `#/songs?q=${encodeURIComponent(query)}` : null));
  }
  if (als.length) {
    const found = sortedList(ALBUM_FIELDS.filter((f) => f[3]), 'Default order', als, (shown) => grid(shown, albumCard));
    el.append(section('Albums', found.box, null, found.control));
  }
  if (ars.length) {
    const found = sortedList(ARTIST_FIELDS.filter((f) => f[3]), 'Default order', ars, (shown) => grid(shown, artistCard));
    el.append(section('Artists', found.box, null, found.control));
  }
  return el;
}

export { albumSongs };
