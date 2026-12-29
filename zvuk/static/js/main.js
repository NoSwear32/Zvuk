// Entry point: login screen, page layout, router, player bar and the queue/lyrics drawer.
import { api, sub, list } from './api.js';
import { h, icon, iconBtn, modeIcon, swapIcon, cover, fmtTime, showError, debounce, paintRange, closeMenu } from './ui.js';
import { app, link, albumHref, artistHref, starButton, markPlaying, addToPlaylist, songMenu } from './components.js';
import { Player } from './player.js';
import { queueList } from './queue.js';
import { backdrop } from './backdrop.js';
import { offerApp } from './appoffer.js';
import * as V from './views.js';
import * as A from './admin.js';

const root = document.getElementById('app');

// ---------------------------------------------------------------- login
function card(...children) {
  const form = h('form', { class: 'login-card' }, h('h1', {}, h('img', { src: '/static/img/logo.png', alt: 'Zvuk' })), ...children);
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
  ['folders', V.folders, 'folders', 'admin'],
  ['folders/:id', V.folders, 'folders', 'admin'],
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
      if (pp[i].startsWith(':')) {
        try { params.push(decodeURIComponent(parts[i])); } catch (e) { return null; } // a mangled address
      } else if (pp[i] !== parts[i]) { ok = false; break; }
    }
    if (ok) return { view, params, nav, need };
  }
  return null;
}

let renderToken = 0;
let lastPath = null;
const FADE_MS = 150; // keep in step with .view's transition in app.css

async function route() {
  closeMenu();
  const hash = location.hash.replace(/^#\/?/, '');
  const [path, qs] = hash.split('?');
  const q = new URLSearchParams(qs || '');
  const m = match(path);
  const view = document.getElementById('view');
  const token = ++renderToken;
  // A new page fades the old one out, then fades in. Reloading the same page (after an edit, a search) does not.
  const fade = lastPath !== null && path !== lastPath && view.firstElementChild !== null;
  lastPath = path;
  view.classList.toggle('leaving', fade);
  const faded = fade ? new Promise((r) => setTimeout(r, FADE_MS)) : null;
  const show = async (...nodes) => {
    if (faded) await faded;
    if (token !== renderToken) return;
    view.replaceChildren(...nodes);
    view.scrollTop = 0;
    view.classList.remove('leaving');
    if (fade) {
      view.classList.remove('entering');
      void view.offsetWidth; // restart the animation
      view.classList.add('entering');
    }
  };
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', !!m && a.dataset.nav === m.nav && m.nav !== ''));
  glides.forEach((update) => update());
  if (!m || (m.need === 'admin' && !app.me.isAdmin) || (m.need === 'upload' && !app.me.canUpload)
    || (m.need === 'suggest' && !app.me.canSuggest)) {
    await show(h('div', { class: 'empty' }, icon('warning'), 'Page not found.'));
    return;
  }
  const search = document.getElementById('search-input');
  if (search) {
    search.placeholder = SEARCHABLE.includes(m.nav) ? `Search ${m.nav}` : 'Search';
    const button = search.parentElement.querySelector('.search-btn');
    button.title = search.placeholder;
    button.setAttribute('aria-label', search.placeholder);
    if (document.activeElement !== search) search.value = q.get('q') || '';
  }
  try {
    const el = await m.view(m.params, q);
    if (token !== renderToken) return;
    await show(el);
    markPlaying(view);
  } catch (e) {
    if (token !== renderToken) return;
    if (e.status === 401) { view.classList.remove('leaving'); return; }
    await show(h('div', { class: 'empty' }, icon('warning'), e.message || 'Something went wrong.'));
  }
}

// ---------------------------------------------------------------- top bar and icon rail
let glides = [];

/** One highlight under the active link that glides to the next active one (CSS does the spring). */
function glide(container, cls) {
  const g = h('span', { class: `glide ${cls}` });
  container.prepend(g);
  let shown = false;
  return () => {
    const a = container.querySelector('a.active');
    if (!a) { g.style.opacity = '0'; shown = false; return; }
    g.classList.toggle('admin', a.classList.contains('admin-item'));
    g.classList.toggle('instant', !shown); // coming from nothing: appear in place instead of sliding in
    g.style.width = `${a.offsetWidth}px`;
    g.style.height = `${a.offsetHeight}px`;
    g.style.transform = `translate(${a.offsetLeft}px, ${a.offsetTop}px)`;
    g.style.opacity = '1';
    if (!shown) { g.offsetWidth; g.classList.remove('instant'); } // eslint-disable-line no-unused-expressions
    shown = true;
  };
}
async function refreshBadges() {
  if (!app.me?.isAdmin) return; // the timer also runs on the login screen
  try {
    const lib = await api('/library');
    for (const [id, n] of [['review-badge', lib.pendingUploads], ['suggest-badge', lib.openSuggestions]]) {
      const badge = document.getElementById(id);
      if (badge) { badge.textContent = n; badge.classList.toggle('hidden', !n); }
    }
  } catch (e) { /* ignore */ }
}

const SEARCHABLE = ['songs', 'artists', 'albums', 'years', 'folders']; // tabs the search box filters in place
const TABS = [['songs', 'Songs'], ['artists', 'Artists'], ['albums', 'Albums'], ['years', 'Years'], ['folders', 'Folders', 'admin']];

function railLink(href, iconName, label, nav, { admin = false, badgeId = null } = {}) {
  return h('a', { href, title: label, 'aria-label': label, class: admin ? 'admin-item' : '', dataset: { nav } }, icon(iconName),
    badgeId ? h('span', { class: 'badge hidden', id: badgeId }) : null);
}

function rail() {
  const me = app.me;
  const screen = railLink('#', 'expand', 'Player screen', 'playing');
  screen.addEventListener('click', (e) => { e.preventDefault(); app.openPlayer(); });
  const items = [
    screen,
    railLink('#/favorites', 'heart', 'Favorites', 'favorites'),
    railLink('#/history', 'history', 'Listening history', 'history'),
    railLink('#/playlists', 'playlist', 'Playlists', 'playlists'),
  ];
  if (me.canUpload || me.canSuggest) {
    items.push(h('span', { class: 'sep' }));
    if (me.canUpload) items.push(railLink('#/upload', 'upload', 'Upload music', 'upload'));
    if (me.canSuggest) items.push(railLink('#/suggestions', 'bulb', 'Suggestions', 'suggestions', { badgeId: 'suggest-badge' }));
  }
  if (me.isAdmin) {
    items.push(h('span', { class: 'sep' }),
      railLink('#/admin/review', 'inbox', 'Review uploads', 'admin/review', { admin: true, badgeId: 'review-badge' }),
      railLink('#/admin/users', 'users', 'Users', 'admin/users', { admin: true }),
      railLink('#/admin/library', 'refresh', 'Library & scan', 'admin/library', { admin: true }));
  }
  items.push(h('span', { class: 'sep' }), railLink('#/settings', 'settings', 'Settings & apps', 'settings'));
  return h('nav', { class: 'rail', 'aria-label': 'Your music and tools' }, h('div', { class: 'rail-pill' }, ...items));
}

function topbar() {
  const input = h('input', { id: 'search-input', class: 'input', type: 'search', placeholder: 'Search', 'aria-label': 'Search' });
  const go = debounce(() => {
    const v = input.value.trim();
    const [path, qs] = location.hash.replace(/^#\/?/, '').split('?');
    const nav = match(path)?.nav;
    if (!SEARCHABLE.includes(nav)) { if (v) location.hash = `#/search?q=${encodeURIComponent(v)}`; return; }
    // search where you are; from an album, artist or year page go to that tab's list
    const base = nav === 'folders' ? path : nav;
    if (!v && base !== path) return;
    const params = new URLSearchParams(base === path ? qs : '');
    if (v) params.set('q', v); else params.delete('q');
    location.hash = `#/${base}${params.toString() ? `?${params}` : ''}`;
  }, 350);
  input.addEventListener('input', go);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
  const ctaIcon = (href, name, label) => h('a', { class: 'cta', href, title: label, 'aria-label': label }, icon(name));
  const cta = app.me.canUpload ? ctaIcon('#/upload', 'upload', 'Upload music')
    : app.me.canSuggest ? ctaIcon('#/suggestions', 'bulb', 'Suggest music') : null;
  return h('header', { class: 'topbar' },
    h('a', { class: 'brand', href: '#/', title: 'Zvuk – home', 'aria-label': 'Zvuk, home' }, h('img', { src: '/static/img/logo.png', alt: 'Zvuk' })),
    h('nav', { class: 'navtabs', 'aria-label': 'Library' }, TABS.filter(([, , need]) => need !== 'admin' || app.me.isAdmin).map(([nav, label]) => h('a', { href: `#/${nav}`, dataset: { nav }, text: label }))),
    h('div', { class: 'spacer' }),
    h('div', { class: 'search' }, input, iconBtn('search', 'Search', () => input.focus(), 'search-btn')),
    cta,
    h('a', { class: 'user-chip', href: '#/settings', title: `${app.me.name} – settings`, 'aria-label': `${app.me.name}, settings` },
      h('span', { class: 'avatar', text: app.me.name.slice(0, 1) })));
}

// ---------------------------------------------------------------- player bar
// Small player: a title too long to fit waits 3 s, scrolls until its end shows, holds 2 s, snaps back.
function scrollTitle(t) {
  const text = t.firstElementChild;
  text.getAnimations().forEach((a) => a.cancel());
  t.classList.remove('scrolls');
  const over = text.offsetWidth - t.clientWidth;
  if (over <= 1 || !matchMedia('(max-width: 900px), (orientation: portrait)').matches
    || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  t.classList.add('scrolls');
  const move = (over / 30) * 1000; // 30 px a second
  const duration = 3000 + move + 2000;
  const end = `translateX(${-over}px)`;
  text.animate([{ transform: 'none' }, { transform: 'none', offset: 3000 / duration },
    { transform: end, offset: (3000 + move) / duration }, { transform: end }], { duration, iterations: Infinity });
}
const titleWatch = new ResizeObserver(([e]) => scrollTitle(e.target));
let barListeners; // the player outlives the page, so a new bar takes the old one's listeners off it

function playerBar(p) {
  const np = h('div', { class: 'np' });
  const playBtn = h('button', { class: 'icon-btn big', type: 'button', 'aria-label': 'Play', onclick: () => p.toggle() }, icon('play'));
  const shuffleBtn = iconBtn('shuffle', 'Shuffle', () => p.toggleShuffle(), 'mode-btn');
  const repeatBtn = iconBtn('repeat', 'Repeat', () => p.cycleRepeat(), 'mode-btn');
  shuffleBtn.replaceChildren(modeIcon('shuffle'));
  repeatBtn.replaceChildren(modeIcon('repeat'));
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
    np.replaceChildren(h('div', { class: 'np-tile opens-player', onclick: openScreen }, cover(s.coverArt, 120)), // the glow behind the disc is drawn by .np-tile
      h('div', { class: 'txt' },
        h('div', { class: 't ellipsis' }, h('span', {}, h('a', { href: '#', title: 'Open the player screen', onclick: (e) => { e.preventDefault(); openScreen(); } }, s.title))),
        h('div', { class: 'a ellipsis' }, s.artistId ? link(artistHref(s.artistId), s.artist) : s.artist)),
      starButton(s, 'song'),
      iconBtn('more', 'More', (e) => songMenu(e, s), 'sm'));
    titleWatch.disconnect();
    titleWatch.observe(np.querySelector('.t')); // also fires once it has been laid out
  };
  const paintState = () => {
    const playing = p.playing;
    swapIcon(playBtn, playing ? 'pause' : 'play');
    playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    document.body.classList.toggle('is-playing', playing); // the discs rotate while this is set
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
    repeatBtn.classList.toggle('one', p.repeat === 'one');
    repeatBtn.title = { off: 'Repeat: off', all: 'Repeat: all', one: 'Repeat: one song' }[p.repeat];
  };
  const paintVolume = () => {
    vol.value = p.audio.muted ? 0 : Math.round(p.audio.volume * 100);
    paintRange(vol);
    swapIcon(muteBtn, p.audio.muted || p.audio.volume === 0 ? 'mute' : 'volume');
  };
  barListeners?.abort();
  barListeners = new AbortController();
  const on = (type, fn) => p.addEventListener(type, fn, { signal: barListeners.signal });
  on('track', () => { paintTrack(); markPlaying(); renderDrawer(); });
  on('state', paintState);
  on('time', () => { paintTime(); highlightLyrics(); });
  on('modes', paintModes);
  on('volume', paintVolume);
  on('queue', () => { if (drawerMode === 'queue') renderDrawer(); });
  paintTrack(); paintState(); paintTime(); paintModes(); paintVolume();

  const controls = h('div', { class: 'controls' },
    h('div', { class: 'btns' }, shuffleBtn, iconBtn('prev', 'Previous', () => p.prev()), playBtn,
      iconBtn('next', 'Next', () => p.next()), repeatBtn),
    h('div', { class: 'progress' }, cur, seek, total));

  // The full-screen player borrows the bar's controls while it is open, so they stay wired up.
  function openScreen() {
    if (document.querySelector('.np-screen')) return;
    const art = h('div', { class: 'np-screen-art' });
    const info = h('div', { class: 'np-screen-info' });
    const dlg = h('dialog', { class: 'np-screen', 'aria-label': 'Now playing' });
    let view = null; // what stands where the disc is: null (the disc), 'lyrics' or 'queue'
    let editing = false;
    const bg = backdrop();

    // volume: the slider slides out beside the button; the button mutes
    const level = h('input', { type: 'range', min: 0, max: 100, 'aria-label': 'Volume' });
    const mute = iconBtn('volume', 'Mute', () => {
      // without a mouse the first tap only opens the slider
      if (matchMedia('(hover: none)').matches && !volume.classList.contains('open')) { volume.classList.add('open'); return; }
      p.toggleMute();
    });
    const volume = h('div', { class: 'np-vol' }, level, mute);
    level.addEventListener('input', () => { p.setVolume(level.value / 100); paintRange(level); });
    dlg.addEventListener('pointerdown', (e) => { if (!volume.contains(e.target)) volume.classList.remove('open'); });
    const paintLevel = () => {
      const silent = p.audio.muted || p.audio.volume === 0;
      level.value = silent ? 0 : Math.round(p.audio.volume * 100);
      paintRange(level);
      swapIcon(mute, silent ? 'mute' : 'volume');
      mute.title = silent ? 'Unmute' : 'Mute';
      mute.setAttribute('aria-label', mute.title);
    };

    const show = (next) => {
      view = view === next ? null : next;
      editing = false;
      paintStage();
      art.querySelector('.current')?.scrollIntoView({ block: 'nearest' });
    };
    const lyrics = iconBtn('lyrics', 'Lyrics', () => show('lyrics'));
    const queue = iconBtn('queue', 'Queue', () => show('queue'));
    const paintStage = () => {
      const s = p.current;
      const scroll = art.querySelector('.q-scroll')?.scrollTop || 0;
      lyricLines = [];
      art.classList.toggle('has-panel', !!view);
      lyrics.classList.toggle('on', view === 'lyrics');
      lyrics.setAttribute('aria-pressed', String(view === 'lyrics'));
      queue.classList.toggle('on', view === 'queue');
      queue.setAttribute('aria-pressed', String(view === 'queue'));
      if (!view) art.replaceChildren(cover(s ? s.coverArt : null, 1200));
      else if (view === 'lyrics') art.replaceChildren(h('div', { class: 'np-panel' }, lyricsBox(s)));
      else {
        const edit = iconBtn('edit', editing ? 'Done editing' : 'Edit queue', () => { editing = !editing; paintStage(); }, editing ? 'on' : '');
        const rows = h('div', { class: 'q-scroll' }, p.queue.length ? queueList(p, editing) : h('div', { class: 'empty', text: 'The queue is empty.' }));
        art.replaceChildren(h('div', { class: 'np-panel' }, h('header', {}, h('h3', { text: 'Queue' }), edit), rows));
        rows.scrollTop = scroll;
      }
    };
    const onQueue = () => { if (view === 'queue') paintStage(); };

    dlg.append(bg.el, iconBtn('close', 'Close', () => dlg.close(), 'np-screen-close'), art,
      h('div', { class: 'np-screen-side' }, info, controls, h('div', { class: 'np-tools' }, volume, lyrics, queue)));
    const paint = () => {
      const s = p.current;
      paintStage();
      bg.paint(s);
      info.replaceChildren(...(s ? [h('h2', { text: s.title }),
        h('div', { class: 'muted' }, s.artistId ? link(artistHref(s.artistId), s.artist) : s.artist,
          s.album ? [' · ', s.albumId ? link(albumHref(s.albumId), s.album) : s.album] : null),
        starButton(s, 'song')] : [h('h2', { text: 'Nothing is playing' })]));
    };
    // a link to the page already open changes no address, so close on the click itself
    info.addEventListener('click', (e) => { if (e.target.closest('a')) dlg.close(); });
    dlg.addEventListener('close', () => {
      p.removeEventListener('track', paint);
      p.removeEventListener('queue', onQueue);
      p.removeEventListener('volume', paintLevel);
      np.after(controls);
      dlg.remove();
      paintTrack(); // the heart may have changed
      renderDrawer();
    });
    p.addEventListener('track', paint);
    p.addEventListener('queue', onQueue);
    p.addEventListener('volume', paintLevel);
    paint();
    paintLevel();
    document.body.append(dlg);
    dlg.showModal();
    playBtn.focus(); // so Space plays and pauses
  }
  app.openPlayer = openScreen;

  return h('footer', { class: 'player' },
    h('div', { class: 'bar-art', 'aria-hidden': 'true' }, h('i', { class: 'tl' }), h('i', { class: 'tl b' }), h('i', { class: 'br' }), h('i', { class: 'br b' })),
    np,
    controls,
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
      const item = h('div', { class: `q-item${i === p.index ? ' current' : ''}`, draggable: 'true', dataset: { i: String(i) }, onclick: (e) => { if (!e.target.closest('button')) p.jump(i); } },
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
        const source = body.querySelector('.dragging'); // nothing: a file or some text was dropped here
        if (!source) return;
        const from = Number(source.dataset.i);
        p.move(from, from < i ? i - 1 : i);
      });
      body.append(item);
    });
    const cur = body.querySelector('.current');
    if (cur) setTimeout(() => cur.scrollIntoView({ block: 'center' }), 0);
  } else {
    d.replaceChildren(h('header', {}, h('h3', { text: 'Lyrics' }), h('span', { class: 'spacer' }), close), body);
    body.append(lyricsBox(p.current));
  }
}

function lyricsBox(s) {
  const lines = []; // only the newest view is highlighted
  lyricLines = lines;
  if (!s) return h('div', { class: 'empty', text: 'Nothing is playing.' });
  const box = h('div', { class: 'lyrics', text: 'Loading…' });
  sub('getLyricsBySongId', { id: s.id }).then((r) => {
    const lyr = list(r.lyricsList && r.lyricsList.structuredLyrics)[0];
    if (!lyr) { box.textContent = 'No lyrics in this file.'; return; }
    box.replaceChildren();
    for (const ln of list(lyr.line)) {
      const el = h('div', { class: 'ln', text: ln.value || ' ' });
      if (lyr.synced) lines.push({ start: ln.start / 1000, el });
      box.append(el);
    }
    if (!lyr.synced) box.querySelectorAll('.ln').forEach((x) => x.classList.add('on'));
  }).catch(() => { box.textContent = 'Could not load lyrics.'; });
  return box;
}

function highlightLyrics() {
  if (!lyricLines.length || (drawerMode !== 'lyrics' && !document.querySelector('.np-screen'))) return;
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
    if (app.player.me.id !== me.id) app.player.forget(); // the last person's queue is not this one's
    app.player.me = me;
  }
  drawerMode = null; // the drawer is new and closed
  app.refreshBadges = refreshBadges;
  root.className = '';
  root.replaceChildren(h('div', { class: 'layout' }, topbar(), rail(),
    h('main', { class: 'main' }, h('div', { class: 'view', id: 'view' })),
    playerBar(app.player)),
  h('aside', { class: 'drawer', id: 'drawer', 'aria-label': 'Queue' }));
  refreshBadges();
  glides = [glide(document.querySelector('.rail-pill'), 'rail-glide'), glide(document.querySelector('.navtabs'), 'tab-glide')];
  if (me.isAdmin && !app.badgeTimer) app.badgeTimer = setInterval(refreshBadges, 60000);
  route();
  if (!app.player.queue.length) app.player.restore();
}

const closeScreen = () => document.querySelector('.np-screen')?.close();
window.addEventListener('hashchange', () => { closeScreen(); if (app.me) route(); });
window.addEventListener('resize', () => glides.forEach((update) => update()));
window.addEventListener('zvuk:logout', () => {
  if (!app.me) return;
  app.me = null;
  closeScreen();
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

offerApp();

(async () => {
  try {
    const me = await api('/me');
    start(me);
  } catch (e) {
    if (e.status === 401 || e.status === 0 || !e.status) loginScreen(e.status === 401 ? '' : e.message);
    else { loginScreen(); showError(e); }
  }
})();

