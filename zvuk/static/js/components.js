// Reusable pieces: song tables, album/artist cards, star and rating controls, song menus.
import { sub, api, list, downloadUrl } from './api.js';
import { h, icon, iconBtn, swapIcon, cover, fmtTime, toast, showError, showMenu, dialog, plural } from './ui.js';
import { SONG_FIELDS, nextSort, sortTh } from './sort.js';
import { editSong } from './tagform.js';

// Shared app state (filled in by main.js).
export const app = { player: null, me: null, playlistsChanged: () => {} };

export function link(href, text, cls = '') {
  return h('a', { href, class: cls, text });
}

export const albumHref = (id) => `#/album/${encodeURIComponent(id)}`;
export const artistHref = (id) => `#/artist/${encodeURIComponent(id)}`;

// ---------------------------------------------------------------- loading songs of things
export async function albumSongs(id) {
  return list((await sub('getAlbum', { id })).album.song);
}

/** Everything by one artist, compilation appearances included, grouped by album. */
export function artistSongs(id) {
  return api(`/songs?${new URLSearchParams({ artist: id, sort: 'album' })}`);
}

export async function playAlbum(id, shuffle = false) {
  try {
    const songs = await albumSongs(id);
    app.player.playList(songs, 0, { shuffle });
  } catch (e) { showError(e); }
}

// ---------------------------------------------------------------- star / rating
export function starButton(item, kind) {
  const param = { song: 'id', album: 'albumId', artist: 'artistId' }[kind] || 'id';
  const btn = iconBtn(item.starred ? 'heart' : 'heartOutline', item.starred ? 'Remove from favorites' : 'Add to favorites',
    async (e) => {
      e.stopPropagation();
      const on = !btn.classList.contains('starred'); // another heart for this item may have changed it
      try {
        await sub(on ? 'star' : 'unstar', { [param]: item.id });
        item.starred = on ? new Date().toISOString() : undefined;
        if (kind === 'song') app.player.queue.forEach((s) => { if (s.id === item.id) s.starred = item.starred; });
        swapIcon(btn, on ? 'heart' : 'heartOutline');
        btn.classList.toggle('starred', on);
        btn.title = on ? 'Remove from favorites' : 'Add to favorites';
        document.querySelectorAll(`[data-star="${CSS.escape(item.id)}"]`).forEach((b) => {
          if (b !== btn) { swapIcon(b, on ? 'heart' : 'heartOutline'); b.classList.toggle('starred', on); }
        });
      } catch (err) { showError(err); }
    }, `sm${item.starred ? ' starred' : ''}`);
  btn.dataset.star = item.id;
  return btn;
}

export function ratingStars(item) {
  const box = h('div', { class: 'rating', title: 'Your rating' });
  const paint = () => [...box.children].forEach((b, i) => b.classList.toggle('on', i < (item.userRating || 0)));
  for (let n = 1; n <= 5; n++) {
    box.append(h('button', {
      type: 'button', 'aria-label': `${n} stars`,
      onclick: async (e) => {
        e.stopPropagation();
        const value = item.userRating === n ? 0 : n;
        try {
          await sub('setRating', { id: item.id, rating: value });
          item.userRating = value || undefined;
          paint();
        } catch (err) { showError(err); }
      },
    }, icon('star')));
  }
  paint();
  return box;
}

// ---------------------------------------------------------------- add to playlist
export async function addToPlaylist(songs) {
  songs = list(songs);
  if (!songs.length) return;
  let playlists = [];
  try {
    playlists = list((await sub('getPlaylists')).playlists.playlist).filter((p) => !p.readonly);
  } catch (e) { showError(e); return; }
  const nameInput = h('input', { class: 'input', placeholder: 'New playlist name', maxlength: 200 });
  const add = async (pl) => {
    try {
      await sub('updatePlaylist', { playlistId: pl.id, songIdToAdd: songs.map((s) => s.id) });
      toast(`Added ${plural(songs.length, 'song')} to “${pl.name}”`);
      app.playlistsChanged();
      return true;
    } catch (e) { showError(e); return false; }
  };
  let close;
  const body = h('div', { class: 'form-grid' },
    playlists.length ? h('div', { class: 'pick-list' }, playlists.map((pl) => h('button', {
      type: 'button',
      onclick: async () => { if (await add(pl)) close(); },
    }, icon('playlist'), h('span', { class: 'ellipsis' }, pl.name), h('span', { class: 'spacer' }),
    h('span', { class: 'faint', text: plural(pl.songCount, 'song') })))) : h('p', { class: 'muted', text: 'You have no playlists yet.' }),
    h('label', { class: 'field' }, 'Or create a new one', nameInput));
  const done = dialog(`Add ${plural(songs.length, 'song')} to playlist`, body, [
    { label: 'Cancel', value: null },
    {
      label: 'Create & add', primary: true, submit: true,
      action: async () => {
        const name = nameInput.value.trim();
        if (!name) { nameInput.classList.add('bad'); return false; }
        try {
          await sub('createPlaylist', { name, songId: songs.map((s) => s.id) });
          toast(`Created “${name}”`);
          app.playlistsChanged();
          return true;
        } catch (e) { showError(e); return false; }
      },
    },
  ], { onOpen: (c) => { close = () => c(true); } });
  await done;
}

// ---------------------------------------------------------------- song menu
export function songMenu(ev, song, extra = []) {
  const p = app.player;
  const rate = ratingStars(song);
  showMenu(ev, [
    { label: 'Play next', icon: 'playNext', action: () => p.playNext([song]) },
    { label: 'Add to queue', icon: 'queue', action: () => p.enqueue([song]) },
    { label: 'Add to playlist…', icon: 'add', action: () => addToPlaylist([song]) },
    app.me.isAdmin ? { label: 'Edit…', icon: 'edit', action: () => editSong(song) } : null,
    'sep',
    song.albumId ? { label: 'Go to album', icon: 'album', action: () => { location.hash = albumHref(song.albumId); } } : null,
    song.artistId ? { label: 'Go to artist', icon: 'artist', action: () => { location.hash = artistHref(song.artistId); } } : null,
    app.me.canDownload ? { label: 'Download', icon: 'download', action: () => { location.href = downloadUrl(song.id); } } : null,
    'sep',
    { node: h('div', { class: 'menu-row' }, 'Rating', h('span', { class: 'spacer' }), rate) },
    ...extra,
  ]);
}

// ---------------------------------------------------------------- song table
const DETAILS = ['year', 'genre', 'track', 'plays', 'rating', 'bitrate'];

/** The small third line of a song row. Album and source only show where their columns are hidden. */
function songNote(s, opts, album) {
  const key = opts.sorted && opts.sorted[0];
  const keys = opts.details ? DETAILS.filter((k) => k !== 'rating' || s.userRating) : [];
  if (key && !keys.includes(key)) keys.push(key);
  const bits = keys.map((k) => {
    const show = SONG_FIELDS.find((f) => f[0] === k)[4];
    const value = show && show(s);
    return value ? h('span', { text: value }) : null;
  }).filter(Boolean);
  if (album && (opts.details || key === 'album') && s.album) bits.push(h('span', { class: 'narrow-album', text: s.album }));
  if (key === 'source') bits.push(h('span', { class: 'narrow-src' }, sourceTag(s)));
  return bits.length ? h('div', { class: 't-note' }, bits) : null;
}

/** Above a sortable table: the sorts that have no column, and the Random button. */
function sortBar(sort, shown, extra) {
  const hidden = (width) => window.matchMedia(`(max-width: ${width}px)`).matches;
  const columns = () => shown.filter((k) => !((k === 'album' || k === extra) && hidden(900)) && !(k === 'source' && hidden(1100)));
  const others = () => sort.fields.filter((f) => !columns().includes(f[0]));
  const arrow = sort.dir === 'desc' ? 'down' : 'up';
  const current = others().find((f) => f[0] === sort.key);
  const more = h('button', { class: `btn small${current ? ' on' : ''}`, type: 'button' },
    current ? [`Sorted by ${current[1]}`, icon(arrow)] : 'More sorts');
  more.addEventListener('click', (e) => showMenu(e, [
    sort.key ? { label: 'Original order', action: () => sort.set('', '') } : null,
    ...others().map(([key, label]) => ({
      label, icon: key === sort.key ? arrow : null, action: () => sort.set(...nextSort(sort.key, sort.dir, key)),
    })),
  ]));
  return h('div', { class: 'sort-row' }, more,
    h('button', { class: `btn small${sort.key === 'random' ? ' on' : ''}`, type: 'button', title: 'Shuffle the list, differently each time', onclick: () => sort.set('random', 'asc') },
      icon('dice'), 'Random'));
}

/**
 * opts: { album: show album column, cover: show cover, number: 'track' | 'index',
 *         discs: group by disc, extra: (song) => text, menuExtra: (song, i) => items,
 *         reorder: (from, to) => void,
 *         details: show year, genre, plays… under each title, sorted: the SONG_FIELDS entry sorted by,
 *         playlist: these rows are a playlist,
 *         sort: { fields, key, dir, set } makes the column names sort, extraSort: the extra column's key }
 */
export function songTable(songs, opts = {}) {
  songs = list(songs);
  const { album = true, number = 'index' } = opts;
  const table = h('table', { class: 'songs' });
  const { sort } = opts;
  const head = h('tr', {},
    number === 'track' ? sortTh(sort, { class: 'c-num' }, ['track', 'Track number', '#']) : h('th', { class: 'c-num', text: '#' }),
    opts.cover ? h('th', { class: 'c-cover' }) : null,
    sortTh(sort, {}, ['title', 'Title'], ...(sort ? [['artist', 'Artist']] : [])),
    album ? sortTh(sort, { class: 'c-album' }, ['album', 'Album']) : null,
    sortTh(sort, { class: 'c-src' }, ['source', 'Source']),
    opts.extra ? sortTh(sort, { class: 'c-extra' }, [opts.extraSort, opts.extraLabel || '']) : null,
    sortTh(sort, { class: 'c-dur' }, ['duration', 'Duration', icon('history')]),
    sort ? sortTh(sort, { class: 'c-act' }, ['favorite', 'Favorited', icon('heart')]) : h('th', { class: 'c-act' }));
  table.append(h('thead', {}, head));
  const tbody = h('tbody');
  const multiDisc = opts.discs && new Set(songs.map((s) => s.discNumber || 1)).size > 1;
  let lastDisc = null;
  const cols = 5 + (opts.cover ? 1 : 0) + (album ? 1 : 0) + (opts.extra ? 1 : 0);
  songs.forEach((s, i) => {
    if (multiDisc && (s.discNumber || 1) !== lastDisc) {
      lastDisc = s.discNumber || 1;
      tbody.append(h('tr', { class: 'disc' }, h('td', { colspan: cols }, icon('album'), ` Disc ${lastDisc}`)));
    }
    const play = () => app.player.playList(songs, i, { playlist: opts.playlist });
    const row = h('tr', { class: 'song', dataset: { id: s.id, i: String(i) } },
      h('td', { class: 'c-num' },
        h('span', { class: 'n', text: number === 'track' ? (s.track || '') : i + 1 }),
        h('button', { class: 'p play-btn-sm', 'aria-label': 'Play', type: 'button', onclick: play }, icon('play'))),
      opts.cover ? h('td', { class: 'c-cover' }, cover(s.coverArt, 80)) : null,
      h('td', {},
        h('div', { class: 't-title ellipsis', text: s.title }),
        h('div', { class: 't-sub ellipsis' }, s.artistId ? link(artistHref(s.artistId), s.artist) : s.artist),
        songNote(s, opts, album)),
      album ? h('td', { class: 'c-album ellipsis' }, s.albumId ? link(albumHref(s.albumId), s.album, 'muted') : s.album) : null,
      h('td', { class: 'c-src' }, sourceTag(s)),
      opts.extra ? h('td', { class: 'c-extra ellipsis', text: opts.extra(s, i) }) : null,
      h('td', { class: 'c-dur', text: fmtTime(s.duration) }),
      h('td', { class: 'c-act' }, starButton(s, 'song'),
        iconBtn('more', 'More', (e) => { e.stopPropagation(); songMenu(e, s, opts.menuExtra ? opts.menuExtra(s, i) : []); }, 'sm')));
    row.addEventListener('dblclick', (e) => { if (!e.target.closest('a,button')) play(); });
    row.addEventListener('click', (e) => {
      if (e.target.closest('a,button')) return;
      if (window.matchMedia('(max-width: 900px)').matches) play();
    });
    row.addEventListener('contextmenu', (e) => { e.preventDefault(); songMenu(e, s, opts.menuExtra ? opts.menuExtra(s, i) : []); });
    if (opts.reorder) makeDraggable(row, i, opts.reorder, tbody);
    tbody.append(row);
  });
  table.append(tbody);
  markPlaying(table);
  if (!sort) return table;
  const shown = ['title', 'artist', 'source', 'duration', 'favorite', album && 'album', number === 'track' && 'track', opts.extraSort];
  return h('div', {}, sortBar(sort, shown, opts.extraSort), table);
}

/** Where a song came from: the account that uploaded it, or Zvuk for everything else. */
export function sourceTag(s) {
  return h('span', { class: `src${s.zvukAddedBy ? ' user' : ''}`, text: s.zvukAddedBy ? `Requested by ${s.zvukAddedBy}` : 'Zvuk' });
}

function makeDraggable(row, index, onMove, container) {
  row.draggable = true;
  row.addEventListener('dragstart', (e) => {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(index));
    row.classList.add('dragging');
  });
  row.addEventListener('dragend', () => {
    row.classList.remove('dragging');
    container.querySelectorAll('.drop-above').forEach((r) => r.classList.remove('drop-above'));
  });
  row.addEventListener('dragover', (e) => { e.preventDefault(); row.classList.add('drop-above'); });
  row.addEventListener('dragleave', () => row.classList.remove('drop-above'));
  row.addEventListener('drop', (e) => {
    e.preventDefault();
    row.classList.remove('drop-above');
    const source = container.querySelector('.dragging'); // nothing: a file or some text was dropped here
    if (!source) return;
    const from = Number(source.dataset.i);
    let to = index;
    if (from < to) to -= 1;
    if (from !== to) onMove(from, to);
  });
}

export function markPlaying(root = document) {
  const cur = app.player && app.player.current;
  root.querySelectorAll('tr.song').forEach((tr) => tr.classList.toggle('playing', !!cur && tr.dataset.id === cur.id));
}

// ---------------------------------------------------------------- cards
export function albumCard(al) {
  return h('div', { class: 'card' },
    h('div', { class: 'cover-box' }, cover(al.coverArt, 300),
      h('button', {
        class: 'play-fab', type: 'button', 'aria-label': `Play ${al.name}`,
        onclick: (e) => { e.preventDefault(); playAlbum(al.id); },
      }, icon('play'))),
    h('div', { class: 'title ellipsis' }, h('a', { class: 'stretch', href: albumHref(al.id), text: al.name || al.title })),
    h('div', { class: 'meta ellipsis' },
      al.artistId ? link(artistHref(al.artistId), al.artist) : al.artist,
      al.year ? ` · ${al.year}` : ''));
}

export function artistCard(ar) {
  return h('div', { class: 'card' },
    h('div', { class: 'cover-box' }, cover(ar.coverArt, 300, { round: true, fallback: 'artist' })),
    h('div', { class: 'title ellipsis' }, h('a', { class: 'stretch', href: artistHref(ar.id), text: ar.name })),
    h('div', { class: 'meta', text: ar.albumCount !== undefined ? plural(ar.albumCount, 'album') : '' }));
}

export function playlistCard(pl) {
  return h('div', { class: 'card' },
    cover(pl.coverArt, 300, { fallback: 'playlist' }),
    h('div', { class: 'title ellipsis' }, h('a', { class: 'stretch', href: `#/playlist/${pl.id}`, text: pl.name })),
    h('div', { class: 'meta ellipsis', text: `${plural(pl.songCount, 'song')}${pl.readonly ? ` · by ${pl.owner}` : (pl.public ? ' · shared' : '')}` }));
}

export function grid(items, card) {
  const g = h('div', { class: 'grid' });
  list(items).forEach((it) => g.append(card(it)));
  return g;
}

export function shelf(items, card) {
  const s = h('div', { class: 'shelf' });
  list(items).forEach((it) => s.append(card(it)));
  return s;
}

export function empty(text, iconName = 'note') {
  return h('div', { class: 'empty' }, icon(iconName), text);
}

export function section(title, content, moreHref, control) {
  return h('section', { class: 'section' },
    h('div', { class: 'section-head' }, h('h2', { text: title }), moreHref ? link(moreHref, 'Show all') : null,
      control ? h('div', { class: 'spacer' }) : null, control),
    content);
}

/** Button that loads further pages. loader(offset) -> items. */
export function pager(container, loader, render, pageSize) {
  let offset = 0;
  let done = false;
  let busy = false;
  const btn = h('button', { class: 'btn', type: 'button', text: 'Load more' });
  const wrap = h('div', { class: 'load-more' }, btn);
  const more = async () => {
    if (busy || done) return;
    busy = true;
    btn.disabled = true;
    try {
      const items = await loader(offset);
      offset += items.length;
      render(items);
      if (items.length < pageSize) { done = true; io.disconnect(); wrap.remove(); }
    } catch (e) { showError(e); } finally { busy = false; btn.disabled = false; }
  };
  btn.addEventListener('click', more);
  const io = new IntersectionObserver((entries) => { if (entries.some((x) => x.isIntersecting)) more(); }, { rootMargin: '400px' });
  io.observe(wrap);
  container.append(wrap);
  return more();
}
