// Entry point: login screen, page layout, router, player bar and the queue/lyrics drawer.
import { api, sub, list } from './api.js';
import { h, icon, iconBtn, cover, fmtTime, showError, debounce, paintRange, closeMenu } from './ui.js';
import { app, link, albumHref, artistHref, starButton, markPlaying, addToPlaylist, songMenu } from './components.js';
import { Player } from './player.js';
import * as V from './views.js';
import * as A from './admin.js';

const root = document.getElementById('app');

// ---------------------------------------------------------------- login
function card(...children) {
  const form = h('form', { class: 'login-card' }, h('h1', {}, h('img', { src: '/static/icon.svg', alt: '' }), 'Zvuk'), ...children);
  root.className = '';
  root.replaceChildren(h('div', { class: 'login-wrap' }, form));
  return form;
}

function submitBtn(text) {
  return h('button', { class: 'btn primary', type: 'submit', text, style: { justifyContent: 'center' } });
}

function onSubmit(form, btn, err, work) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    btn.disabled = true;
    err.textContent = '';
    try { await work(); } catch (ex) { err.textContent = ex.message; } finally { btn.disabled = false; }
  });
}

function loginScreen(message = '') {
  const user = h('input', { class: 'input', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true });
  const pass = h('input', { class: 'input', type: 'password', autocomplete: 'current-password', required: true });
  const err = h('div', { class: 'login-error', role: 'alert', text: message });
  const btn = submitBtn('Log in');
  const form = card(
    h('label', { class: 'field' }, 'Username', user),
    h('label', { class: 'field' }, 'Password', pass), err, btn,
    h('button', { class: 'link-btn', type: 'button', onclick: () => keyScreen(), text: 'I have an invite key' }));
  onSubmit(form, btn, err, async () => {
    try {
      start(await api('/login', { method: 'POST', json: { username: user.value.trim(), password: pass.value } }));
    } catch (ex) { pass.select(); throw ex; }
  });
  setTimeout(() => user.focus(), 30);
}

/** New account: paste the key from the admin, then choose a username and password. */
function keyScreen() {
  const keyInput = h('textarea', { class: 'input mono', rows: 2, required: true, spellcheck: 'false', autocomplete: 'off',
    placeholder: 'Paste the 40-character key you received' });
  const err = h('div', { class: 'login-error', role: 'alert' });
  const btn = submitBtn('Continue');
  const form = card(h('p', { class: 'muted', style: { margin: 0 }, text: 'Create your account with the key the admin sent you.' }),
    h('label', { class: 'field' }, 'Invite key', keyInput), err, btn,
    h('button', { class: 'link-btn', type: 'button', onclick: () => loginScreen(), text: 'Back to log in' }));
  onSubmit(form, btn, err, async () => {
    const key = keyInput.value.replace(/\s+/g, '');
    const inv = await api('/invite/check', { method: 'POST', json: { key } });
    chooseAccountScreen(key, inv.name);
  });
  setTimeout(() => keyInput.focus(), 30);
}

function chooseAccountScreen(key, name) {
  const user = h('input', { class: 'input', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true, maxlength: 32 });
  const pass = h('input', { class: 'input', type: 'password', autocomplete: 'new-password', required: true });
  const pass2 = h('input', { class: 'input', type: 'password', autocomplete: 'new-password', required: true });
  const err = h('div', { class: 'login-error', role: 'alert' });
  const btn = submitBtn('Create account');
  const form = card(h('p', { style: { margin: 0, fontSize: '17px' } }, 'Welcome, ', h('b', { text: name }), '!'),
    h('p', { class: 'muted', style: { margin: 0 }, text: 'Choose the username and password you will log in with.' }),
    h('label', { class: 'field' }, 'Username (letters, digits, . _ -)', user),
    h('label', { class: 'field' }, 'Password (at least 8 characters)', pass),
    h('label', { class: 'field' }, 'Repeat password', pass2), err, btn,
    h('button', { class: 'link-btn', type: 'button', onclick: () => loginScreen(), text: 'Cancel' }));
  onSubmit(form, btn, err, async () => {
    if (pass.value !== pass2.value) throw new Error('The passwords do not match.');
    start(await api('/invite/redeem', { method: 'POST', json: { key, username: user.value.trim(), password: pass.value } }));
  });
  setTimeout(() => user.focus(), 30);
}

/** After a temporary password: nothing else works until a new password is set. */
function newPasswordScreen(me) {
  const pass = h('input', { class: 'input', type: 'password', autocomplete: 'new-password', required: true });
  const pass2 = h('input', { class: 'input', type: 'password', autocomplete: 'new-password', required: true });
  const err = h('div', { class: 'login-error', role: 'alert' });
  const btn = submitBtn('Save password');
  const form = card(h('p', { style: { margin: 0, fontSize: '17px' } }, 'Hi ', h('b', { text: me.name }), '!'),
    h('p', { class: 'muted', style: { margin: 0 }, text: 'You logged in with a temporary password. Please choose your own password now.' }),
    h('label', { class: 'field' }, 'New password (at least 8 characters)', pass),
    h('label', { class: 'field' }, 'Repeat new password', pass2), err, btn,
    h('button', {
      class: 'link-btn', type: 'button', text: 'Log out',
      onclick: async () => { try { await api('/logout', { method: 'POST' }); } catch (e) { /* ignore */ } loginScreen(); },
    }));
  onSubmit(form, btn, err, async () => {
    if (pass.value !== pass2.value) throw new Error('The passwords do not match.');
    await api('/me/password', { method: 'POST', json: { new: pass.value } });
    start(await api('/me'));
  });
  setTimeout(() => pass.focus(), 30);
}

// ---------------------------------------------------------------- routes
const ROUTES = [
  ['', V.home, 'home'],
  ['albums', V.albums, 'albums'],
  ['album/:id', V.album, 'albums'],
  ['artists', V.artists, 'artists'],
  ['artist/:id', V.artist, 'artists'],
  ['genres', V.genres, 'genres'],
  ['genre/:name', V.genre, 'genres'],
  ['years', V.years, 'years'],
  ['year/:y', V.year, 'years'],
  ['songs', V.songs, 'songs'],
  ['folders', V.folders, 'folders'],
  ['folders/:id', V.folders, 'folders'],
  ['favorites', V.favorites, 'favorites'],
  ['history', V.history, 'history'],
  ['playlists', V.playlists, 'playlists'],
  ['playlist/:id', V.playlist, 'playlists'],
  ['search', V.search, ''],
  ['upload', A.upload, 'upload', 'upload'],
  ['suggestions', A.suggestions, 'suggestions', 'suggest'],
  ['my-uploads', A.myUploads, 'upload', 'upload'],
  ['admin/review', A.review, 'admin/review', 'admin'],
  ['admin/users', A.users, 'admin/users', 'admin'],
  ['admin/library', A.library, 'admin/library', 'admin'],
  ['settings', A.settings, 'settings'],
];

function match(path) {
  const parts = path.split('/').filter(Boolean);
  for (const [pattern, view, nav, need] of ROUTES) {
    const pp = pattern.split('/').filter(Boolean);
    if (pp.length !== parts.length) continue;
    const params = [];
    let ok = true;
    for (let i = 0; i < pp.length; i++) {
      if (pp[i].startsWith(':')) params.push(decodeURIComponent(parts[i]));
      else if (pp[i] !== parts[i]) { ok = false; break; }
    }
    if (ok) return { view, params, nav, need };
  }
  return null;
}

let renderToken = 0;
async function route() {
  closeMenu();
  const hash = location.hash.replace(/^#\/?/, '');
  const [path, qs] = hash.split('?');
  const q = new URLSearchParams(qs || '');
  const m = match(path);
  const view = document.getElementById('view');
  const token = ++renderToken;
  document.querySelector('.layout')?.classList.remove('nav-open');
  document.querySelectorAll('.nav a').forEach((a) => a.classList.toggle('active', !!m && a.dataset.nav === m.nav && m.nav !== ''));
  if (!m || (m.need === 'admin' && !app.me.isAdmin) || (m.need === 'upload' && !app.me.canUpload)
    || (m.need === 'suggest' && !app.me.canSuggest)) {
    view.replaceChildren(h('div', { class: 'empty' }, icon('warning'), 'Page not found.'));
    return;
  }
  const search = document.getElementById('search-input');
  if (search && path !== 'search' && document.activeElement !== search) search.value = '';
  try {
    const el = await m.view(m.params, q);
    if (token !== renderToken) return;
    view.replaceChildren(el);
    view.scrollTop = 0;
    markPlaying(view);
  } catch (e) {
    if (token !== renderToken) return;
    if (e.status === 401) return;
    view.replaceChildren(h('div', { class: 'empty' }, icon('warning'), e.message || 'Something went wrong.'));
  }
}

// ---------------------------------------------------------------- sidebar
function navLink(href, iconName, label, nav) {
  return h('a', { href, dataset: { nav } }, icon(iconName), h('span', { text: label }));
}

async function refreshPlaylists() {
  const box = document.getElementById('nav-playlists');
  if (!box) return;
  try {
    const pls = list((await sub('getPlaylists')).playlists.playlist).filter((p) => !p.readonly).slice(0, 30);
    box.replaceChildren(...pls.map((p) => h('a', { class: 'pl-link ellipsis', href: `#/playlist/${p.id}`, text: p.name })));
  } catch (e) { /* ignore */ }
}

async function refreshBadges() {
  if (!app.me.isAdmin) return;
  try {
    const lib = await api('/library');
    for (const [id, n] of [['review-badge', lib.pendingUploads], ['suggest-badge', lib.openSuggestions]]) {
      const badge = document.getElementById(id);
      if (badge) { badge.textContent = n; badge.classList.toggle('hidden', !n); }
    }
  } catch (e) { /* ignore */ }
}

function sidebar() {
  const me = app.me;
  return h('aside', { class: 'sidebar' },
    h('div', { class: 'brand' }, h('img', { src: '/static/icon.svg', alt: '' }), 'Zvuk'),
    h('nav', { class: 'nav', 'aria-label': 'Main' },
      navLink('#/', 'home', 'Home', 'home'),
      h('h4', { text: 'Library' }),
      navLink('#/albums', 'album', 'Albums', 'albums'),
      navLink('#/artists', 'artist', 'Artists', 'artists'),
      navLink('#/genres', 'genre', 'Genres', 'genres'),
      navLink('#/years', 'calendar', 'Years', 'years'),
      navLink('#/songs', 'note', 'Songs', 'songs'),
      navLink('#/folders', 'folder', 'Folders', 'folders'),
      h('h4', { text: 'You' }),
      navLink('#/favorites', 'heart', 'Favorites', 'favorites'),
      navLink('#/history', 'history', 'Listening history', 'history'),
      navLink('#/playlists', 'playlist', 'Playlists', 'playlists'),
      h('div', { id: 'nav-playlists' }),
      me.canUpload || me.canSuggest ? h('h4', { text: 'Share' }) : null,
      me.canUpload ? navLink('#/upload', 'upload', 'Upload music', 'upload') : null,
      me.canSuggest ? h('a', { href: '#/suggestions', dataset: { nav: 'suggestions' } }, icon('bulb'), h('span', { text: 'Suggestions' }),
        h('span', { class: 'badge hidden', id: 'suggest-badge' })) : null,
      me.isAdmin ? [h('h4', { text: 'Admin' }),
        h('a', { href: '#/admin/review', dataset: { nav: 'admin/review' } }, icon('inbox'), h('span', { text: 'Review uploads' }),
          h('span', { class: 'badge hidden', id: 'review-badge' })),
        navLink('#/admin/users', 'users', 'Users', 'admin/users'),
        navLink('#/admin/library', 'refresh', 'Library & scan', 'admin/library')] : null,
      h('h4', { text: '' }),
      navLink('#/settings', 'settings', 'Settings & apps', 'settings')));
}

function topbar() {
  const input = h('input', { id: 'search-input', class: 'input', type: 'search', placeholder: 'Search songs, albums, artists', 'aria-label': 'Search' });
  const go = debounce(() => {
    const v = input.value.trim();
    if (v) location.hash = `#/search?q=${encodeURIComponent(v)}`;
  }, 350);
  input.addEventListener('input', go);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
  return h('header', { class: 'topbar' },
    iconBtn('menu', 'Menu', () => document.querySelector('.layout').classList.toggle('nav-open'), 'menu-btn'),
    h('div', { class: 'search' }, icon('search'), input),
    h('div', { class: 'spacer' }),
    h('a', { class: 'user-chip', href: '#/settings', title: 'Settings' }, h('span', { class: 'name', text: app.me.name }),
      h('span', { class: 'avatar', text: app.me.name.slice(0, 1) })));
}

// ---------------------------------------------------------------- player bar
function playerBar(p) {
  const np = h('div', { class: 'np' });
  const playBtn = h('button', { class: 'icon-btn big', type: 'button', 'aria-label': 'Play', onclick: () => p.toggle() }, icon('play'));
  const shuffleBtn = iconBtn('shuffle', 'Shuffle', () => p.toggleShuffle());
  const repeatBtn = iconBtn('repeat', 'Repeat', () => p.cycleRepeat());
  const seek = h('input', { type: 'range', min: 0, max: 1000, value: 0, step: 1, 'aria-label': 'Position' });
  const cur = h('span', { text: '0:00' });
  const total = h('span', { text: '0:00' });
  let dragging = false;
  seek.addEventListener('input', () => { dragging = true; paintRange(seek); cur.textContent = fmtTime((seek.value / 1000) * p.duration); });
  seek.addEventListener('change', () => { dragging = false; p.seek((seek.value / 1000) * p.duration); });
  const vol = h('input', { type: 'range', min: 0, max: 100, value: Math.round(p.audio.volume * 100), 'aria-label': 'Volume' });
  vol.addEventListener('input', () => { p.setVolume(vol.value / 100); paintRange(vol); });
  const muteBtn = iconBtn('volume', 'Mute', () => p.toggleMute(), 'vol');
  const queueBtn = iconBtn('queue', 'Queue', () => toggleDrawer('queue'));
  const lyricsBtn = iconBtn('lyrics', 'Lyrics', () => toggleDrawer('lyrics'));

  const paintTrack = () => {
    const s = p.current;
    if (!s) {
      np.replaceChildren();
      document.title = 'Zvuk';
      return;
    }
    np.replaceChildren(cover(s.coverArt, 120),
      h('div', { class: 'txt' },
        h('div', { class: 't ellipsis' }, s.albumId ? link(albumHref(s.albumId), s.title) : s.title),
        h('div', { class: 'a ellipsis' }, s.artistId ? link(artistHref(s.artistId), s.artist) : s.artist)),
      starButton(s, 'song'),
      iconBtn('more', 'More', (e) => songMenu(e, s), 'sm'));
  };
  const paintState = () => {
    const playing = p.playing;
    playBtn.replaceChildren(icon(playing ? 'pause' : 'play'));
    playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  };
  const paintTime = () => {
    const d = p.duration;
    if (!dragging) {
      seek.value = d ? Math.round((p.time / d) * 1000) : 0;
      cur.textContent = fmtTime(p.time);
      paintRange(seek);
    }
    total.textContent = fmtTime(d);
  };
  const paintModes = () => {
    shuffleBtn.classList.toggle('on', p.shuffle);
    repeatBtn.classList.toggle('on', p.repeat !== 'off');
    repeatBtn.replaceChildren(icon(p.repeat === 'one' ? 'repeatOne' : 'repeat'));
    repeatBtn.title = { off: 'Repeat: off', all: 'Repeat: all', one: 'Repeat: one song' }[p.repeat];
  };
  const paintVolume = () => {
    vol.value = p.audio.muted ? 0 : Math.round(p.audio.volume * 100);
    paintRange(vol);
    muteBtn.replaceChildren(icon(p.audio.muted || p.audio.volume === 0 ? 'mute' : 'volume'));
  };
  p.addEventListener('track', () => { paintTrack(); markPlaying(); renderDrawer(); });
  p.addEventListener('state', paintState);
  p.addEventListener('time', () => { paintTime(); highlightLyrics(); });
  p.addEventListener('modes', paintModes);
  p.addEventListener('volume', paintVolume);
  p.addEventListener('queue', () => { if (drawerMode === 'queue') renderDrawer(); });
  paintTrack(); paintState(); paintTime(); paintModes(); paintVolume();

  return h('footer', { class: 'player' }, np,
    h('div', { class: 'controls' },
      h('div', { class: 'btns' }, shuffleBtn, iconBtn('prev', 'Previous', () => p.prev()), playBtn,
        iconBtn('next', 'Next', () => p.next()), repeatBtn),
      h('div', { class: 'progress' }, cur, seek, total)),
    h('div', { class: 'extras' }, lyricsBtn, queueBtn, muteBtn, vol));
}

// ---------------------------------------------------------------- queue / lyrics drawer
let drawerMode = null;
let lyricLines = [];

function toggleDrawer(mode) {
  drawerMode = drawerMode === mode ? null : mode;
  document.getElementById('drawer').classList.toggle('open', !!drawerMode);
  renderDrawer();
}

function renderDrawer() {
  const d = document.getElementById('drawer');
  if (!d || !drawerMode) return;
  const p = app.player;
  const body = h('div', { class: 'body' });
  const close = iconBtn('close', 'Close', () => toggleDrawer(drawerMode));
  if (drawerMode === 'queue') {
    d.replaceChildren(h('header', {}, h('h3', { text: 'Queue' }), h('span', { class: 'spacer' }),
      p.queue.length > 1 ? h('button', { class: 'btn small', type: 'button', onclick: () => addToPlaylist(p.queue), text: 'Save as playlist' }) : null,
      p.queue.length > 1 ? h('button', { class: 'btn small', type: 'button', onclick: () => p.clearUpcoming(), text: 'Clear' }) : null, close), body);
    if (!p.queue.length) { body.append(h('div', { class: 'empty', text: 'The queue is empty.' })); return; }
    p.queue.forEach((s, i) => {
      if (i === p.index) body.append(h('div', { class: 'q-label', text: 'Now playing' }));
      if (i === p.index + 1) body.append(h('div', { class: 'q-label', text: 'Next up' }));
      const item = h('div', { class: `q-item${i === p.index ? ' current' : ''}`, draggable: 'true', onclick: (e) => { if (!e.target.closest('button')) p.jump(i); } },
        cover(s.coverArt, 80),
        h('div', { class: 'txt' }, h('div', { class: 't ellipsis', text: s.title }), h('div', { class: 'a ellipsis', text: s.artist })),
        h('span', { class: 'faint', text: fmtTime(s.duration) }),
        iconBtn('close', 'Remove', () => p.removeAt(i), 'sm'));
      item.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', String(i)); item.classList.add('dragging'); });
      item.addEventListener('dragend', () => item.classList.remove('dragging'));
      item.addEventListener('dragover', (e) => { e.preventDefault(); item.classList.add('drop-above'); });
      item.addEventListener('dragleave', () => item.classList.remove('drop-above'));
      item.addEventListener('drop', (e) => {
        e.preventDefault();
        item.classList.remove('drop-above');
        const from = Number(e.dataTransfer.getData('text/plain'));
        p.move(from, from < i ? i - 1 : i);
      });
      body.append(item);
    });
    const cur = body.querySelector('.current');
    if (cur) setTimeout(() => cur.scrollIntoView({ block: 'center' }), 0);
  } else {
    d.replaceChildren(h('header', {}, h('h3', { text: 'Lyrics' }), h('span', { class: 'spacer' }), close), body);
    const s = p.current;
    lyricLines = [];
    if (!s) { body.append(h('div', { class: 'empty', text: 'Nothing is playing.' })); return; }
    const box = h('div', { class: 'lyrics', text: 'Loading…' });
    body.append(box);
    const forId = s.id;
    sub('getLyricsBySongId', { id: s.id }).then((r) => {
      if (!p.current || p.current.id !== forId) return;
      const lyr = list(r.lyricsList && r.lyricsList.structuredLyrics)[0];
      if (!lyr) { box.textContent = 'No lyrics in this file.'; return; }
      box.replaceChildren();
      for (const ln of list(lyr.line)) {
        const el = h('div', { class: 'ln', text: ln.value || ' ' });
        if (lyr.synced) lyricLines.push({ start: ln.start / 1000, el });
        box.append(el);
      }
      if (!lyr.synced) box.querySelectorAll('.ln').forEach((x) => x.classList.add('on'));
    }).catch(() => { box.textContent = 'Could not load lyrics.'; });
  }
}

function highlightLyrics() {
  if (drawerMode !== 'lyrics' || !lyricLines.length) return;
  const t = app.player.time;
  let active = -1;
  lyricLines.forEach((l, i) => { if (l.start <= t + 0.2) active = i; });
  lyricLines.forEach((l, i) => {
    const on = i === active;
    if (on && !l.el.classList.contains('on')) l.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    l.el.classList.toggle('on', on);
  });
}

// ---------------------------------------------------------------- start
function start(me) {
  if (me.mustChangePassword) { app.me = null; newPasswordScreen(me); return; }
  app.me = me;
  if (!app.player) {
    app.player = new Player(me);
  } else {
    app.player.me = me;
  }
  app.playlistsChanged = refreshPlaylists;
  app.refreshBadges = refreshBadges;
  root.className = '';
  root.replaceChildren(h('div', { class: 'layout' }, sidebar(),
    h('main', { class: 'main' }, topbar(), h('div', { class: 'view', id: 'view' })),
    playerBar(app.player)),
  h('aside', { class: 'drawer', id: 'drawer', 'aria-label': 'Queue' }));
  refreshPlaylists();
  refreshBadges();
  if (me.isAdmin && !app.badgeTimer) app.badgeTimer = setInterval(refreshBadges, 60000);
  route();
  if (!app.player.queue.length) app.player.restore();
}

window.addEventListener('hashchange', () => { if (app.me) route(); });
window.addEventListener('zvuk:logout', () => {
  if (!app.me) return;
  app.me = null;
  if (app.player) app.player.audio.pause();
  loginScreen('Your session ended. Please log in again.');
});

document.addEventListener('keydown', (e) => {
  if (!app.me || !app.player) return;
  const tag = (e.target.tagName || '').toLowerCase();
  if (['input', 'textarea', 'select'].includes(tag) || e.target.isContentEditable) return;
  if (e.key === ' ' && !e.target.closest('button,a')) { e.preventDefault(); app.player.toggle(); }
  else if (e.key === 'ArrowRight' && e.shiftKey) app.player.next();
  else if (e.key === 'ArrowLeft' && e.shiftKey) app.player.prev();
  else if (e.key === 'ArrowRight' && e.altKey) app.player.seek(app.player.time + 10);
  else if (e.key === 'ArrowLeft' && e.altKey) app.player.seek(app.player.time - 10);
  else if (e.key === '/') { e.preventDefault(); document.getElementById('search-input')?.focus(); }
});

(async () => {
  try {
    const me = await api('/me');
    start(me);
  } catch (e) {
    if (e.status === 401 || e.status === 0 || !e.status) loginScreen(e.status === 401 ? '' : e.message);
    else { loginScreen(); showError(e); }
  }
})();

