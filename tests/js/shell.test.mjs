// The app shell (main.js): login screens, routes, search box, player bar, drawer and player screen.
// main.js starts itself on import and keeps its state, so these tests run in order on one page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load, fire, tick, until, net, ok } from './dom.mjs';

const real = globalThis.setInterval;
globalThis.setInterval = (fn, ms) => { const t = real(fn, ms); t.unref(); return t; };

const app$ = document.createElement('div');
app$.setAttribute('id', 'app');
document.body.append(app$);

const me = (extra = {}) => ({ id: 1, name: 'Mahir', username: 'mahir', isAdmin: false, canUpload: false, canSuggest: false, canDownload: true, ...extra });
const song = (id) => ({ id, title: `T${id}`, artist: 'A', artistId: 'ar-1', album: 'Al', albumId: 'al-1', duration: 100, suffix: 'mp3' });
net.routes['/api/me'] = { httpStatus: 401, body: { detail: 'no' } };
net.routes['/api/dashboard'] = { name: 'Mahir', requests: [], plays: 0, seconds: 0, favorites: 0 };
net.routes['/rest/getAlbumList2'] = ok({ albumList2: {} });
net.routes['/api/songs'] = [];

await load('main.js');
const { app } = await load('components.js');

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const calls = (path) => net.calls.filter((x) => x.path === path);
const submit = () => fire($('form'), 'submit');
const button = (label) => $$('button').find((b) => b.textContent === label || b.title === label);
const fill = (...values) => $$('.login-card input').forEach((i, n) => { i.value = values[n]; });
const view = () => $('#view').textContent;
async function go(hash, check) {
  location.hash = hash;
  await until(check);
}

test('without a session the login screen shows', async () => {
  await until(() => $('.login-card'));
  assert.ok(button('I have an invite key'));
});

test('a wrong password says so', async () => {
  net.routes['/api/login'] = { httpStatus: 401, body: { detail: 'Wrong username or password' } };
  fill(' mahir ', 'x');
  submit();
  await until(() => $('.login-error').textContent);
  assert.equal($('.login-error').textContent, 'Wrong username or password');
  assert.equal(calls('/api/login')[0].json.username, 'mahir');
});

test('an invite key leads to choosing an account', async () => {
  net.routes['/api/invite/check'] = { name: 'Amra' };
  button('I have an invite key').click();
  $('textarea').value = 'ab cd\n ef';
  submit();
  await until(() => /Welcome, Amra/.test(app$.textContent));
  assert.equal(calls('/api/invite/check')[0].json.key, 'abcdef');
  fill('amra', 'password1', 'password2');
  submit();
  await until(() => $('.login-error').textContent);
  assert.match($('.login-error').textContent, /do not match/);
  assert.equal(calls('/api/invite/redeem').length, 0);
  button('Cancel').click();
  assert.ok(button('I have an invite key'));
});

test('a temporary password must be replaced before anything else', async () => {
  net.routes['/api/login'] = me({ mustChangePassword: true });
  fill('mahir', 'temp');
  submit();
  await until(() => /temporary password/.test(app$.textContent));
  assert.equal(app.me, null);
  assert.equal($('.rail'), null);
  net.routes['/api/me'] = me();
  fill('password9', 'password9');
  submit();
  await until(() => $('.rail'));
  assert.deepEqual(calls('/api/me/password')[0].json, { new: 'password9' });
});

test('a normal user sees no admin or upload entries', () => {
  const links = $$('.rail a').map((a) => a.getAttribute('href'));
  assert.equal(links.some((l) => /admin|upload|suggestions/.test(l)), false);
  assert.deepEqual($$('.navtabs a').map((a) => a.textContent), ['Songs', 'Artists', 'Albums', 'Years']);
});

test('pages a user has no right to are not found', async () => {
  for (const page of ['admin/users', 'folders', 'upload', 'suggestions', 'no-such-page', 'album/%E0%A4%A']) {
    await go('#/songs', () => /Songs/.test(view()));
    await go(`#/${page}`, () => view() === 'Page not found.');
  }
});

test('a page that fails to load says why', async () => {
  net.routes['/api/years'] = { httpStatus: 500, body: { detail: 'Database is busy' } };
  await go('#/years', () => view() === 'Database is busy');
});

test('the tab of the current page is highlighted', async () => {
  await go('#/songs', () => /Songs/.test(view()));
  assert.deepEqual($$('[data-nav]').filter((a) => a.classList.contains('active')).map((a) => a.dataset.nav), ['songs']);
});

const type = (value) => {
  const input = $('#search-input');
  input.value = value;
  input.focus();
  fire(input, 'input');
};

test('searching filters the tab you are on', async () => {
  assert.equal($('#search-input').placeholder, 'Search songs');
  type('ru ž');
  await until(() => location.hash === '#/songs?q=ru+%C5%BE', 1500);
  type('');
  await until(() => location.hash === '#/songs', 1500);
});

test('searching from a page without its own list goes to the search page', async () => {
  net.routes['/rest/search3'] = ok({ searchResult3: {} });
  await go('#/', () => /Good/.test(view()));
  type('abc');
  await until(() => location.hash === '#/search?q=abc', 1500);
  await until(() => /Results for “abc”/.test(view()));
});

const audio = () => app.player.audio;

test('the player bar follows the player', async () => {
  app.player.playList([song('1'), song('2'), song('3')]);
  assert.equal($('.np .t').textContent, 'T1');
  assert.ok(document.body.classList.contains('is-playing'));
  audio().duration = 100;
  audio().currentTime = 65;
  audio().emit('timeupdate');
  assert.equal($('.progress span').textContent, '1:05');
  button('Shuffle').click();
  assert.ok(button('Shuffle').classList.contains('on'));
  button('Shuffle').click();
  button('Repeat: off').click();
  button('Repeat: all').click();
  assert.ok(button('Repeat: one song').classList.contains('one'));
  button('Repeat: one song').click();
  audio().pause();
  assert.equal(document.body.classList.contains('is-playing'), false);
});

test('keyboard: space, skipping and jumping in time', () => {
  app.player.jump(0);
  const key = (k, extra) => fire(document.body, 'keydown', { key: k, ...extra });
  key(' ');
  assert.equal(app.player.playing, false);
  key('ArrowRight', { shiftKey: true });
  assert.equal(app.player.current.id, '2');
  key('ArrowLeft', { shiftKey: true });
  assert.equal(app.player.current.id, '1');
  key('ArrowRight', { altKey: true });
  assert.equal(audio().currentTime, 10);
  key('ArrowLeft', { altKey: true });
  assert.equal(audio().currentTime, 0);
  key('/');
  assert.equal(document.activeElement, $('#search-input'));
  fire($('#search-input'), 'keydown', { key: 'ArrowRight', shiftKey: true });
  assert.equal(app.player.current.id, '1');
});

const drawer = () => $('#drawer');
const extra = (label) => $('.extras').querySelectorAll('button').find((b) => b.title === label);
const queued = () => drawer().querySelectorAll('.q-item').map((i) => i.querySelector('.t').textContent);

test('the queue drawer: jump, remove, drag, clear', () => {
  extra('Queue').click();
  assert.ok(drawer().classList.contains('open'));
  assert.deepEqual(queued(), ['T1', 'T2', 'T3']);
  const item = (i) => drawer().querySelectorAll('.q-item')[i];
  item(1).click();
  assert.equal(app.player.current.id, '2');
  fire(item(0), 'drop');
  assert.deepEqual(queued(), ['T1', 'T2', 'T3'], 'a dropped file moves nothing');
  fire(item(2), 'dragstart', { dataTransfer: { setData() {} } });
  fire(item(0), 'drop');
  assert.deepEqual(queued(), ['T3', 'T1', 'T2']);
  item(0).querySelector('button').click();
  assert.deepEqual(queued(), ['T1', 'T2']);
  app.player.jump(0);
  drawer().querySelectorAll('button').find((b) => b.textContent === 'Clear').click();
  assert.deepEqual(queued(), ['T1']);
  extra('Queue').click();
  assert.equal(drawer().classList.contains('open'), false);
});

const lyrics = (line, synced = true) => ok({ lyricsList: { structuredLyrics: [{ synced, line }] } });

test('lyrics follow the song', async () => {
  net.routes['/rest/getLyricsBySongId'] = lyrics([{ start: 0, value: 'one' }, { start: 10000, value: 'two' }]);
  audio().currentTime = 0;
  extra('Lyrics').click();
  await until(() => drawer().querySelector('.ln'));
  audio().currentTime = 11;
  audio().emit('timeupdate');
  assert.deepEqual(drawer().querySelectorAll('.ln').map((l) => l.classList.contains('on')), [false, true]);
  net.routes['/rest/getLyricsBySongId'] = ok();
  app.player.playList([song('9')]);
  await until(() => /No lyrics in this file/.test(drawer().textContent));
  extra('Lyrics').click();
});

const screen = () => $('.np-screen');
const controlsHome = () => $('.controls').parentNode.tagName;

test('the player screen borrows the controls and gives them back', () => {
  app.player.playList([song('1'), song('2')]);
  app.openPlayer();
  assert.ok(screen().hasAttribute('open'));
  assert.equal(controlsHome(), 'DIV');
  assert.equal(screen().querySelector('h2').textContent, 'T1');
  app.openPlayer();
  assert.equal($$('.np-screen').length, 1);
  screen().querySelector('.np-screen-close').click();
  assert.equal(screen(), null);
  assert.equal(controlsHome(), 'FOOTER');
});

test('player screen: queue, editing, lyrics, mute', async () => {
  app.openPlayer();
  const tool = (label) => screen().querySelectorAll('button').find((b) => b.title === label);
  tool('Queue').click();
  assert.equal(screen().querySelectorAll('.q-item').length, 2);
  tool('Edit queue').click();
  screen().querySelectorAll('.q-item')[1].querySelector('.icon-btn').click();
  assert.equal(screen().querySelectorAll('.q-item').length, 1);
  assert.ok(tool('Done editing'), 'still editing after the redraw');
  net.routes['/rest/getLyricsBySongId'] = lyrics([{ value: 'plain' }], false);
  tool('Lyrics').click();
  await until(() => screen().querySelector('.ln.on'));
  tool('Lyrics').click();
  assert.ok(screen().querySelector('.np-screen-art .disc'));
  tool('Mute').click();
  assert.ok(tool('Unmute'));
  tool('Unmute').click();
});

test('a message shows above the player screen', async () => {
  const { toast } = await load('ui.js');
  toast('seen');
  assert.ok(screen().contains($('.toast')));
});

test('changing page closes the player screen', async () => {
  await go('#/settings', () => !screen() && /Settings/.test(view()));
});

test('losing the session shows the login screen and pauses', () => {
  window.dispatchEvent(new Event('zvuk:logout'));
  assert.equal(app.me, null);
  assert.equal(app.player.playing, false);
  assert.match(app$.textContent, /session ended/);
  fire(document.body, 'keydown', { key: ' ' });
  assert.equal(app.player.playing, false);
});

async function logIn(who) {
  net.routes['/api/login'] = who;
  fill('x', 'password1');
  submit();
  await until(() => $('.rail'));
}

test('the badge timer is harmless on the login screen', async () => {
  const before = calls('/api/library').length;
  await app.refreshBadges();
  assert.equal(calls('/api/library').length, before);
});

test('logging in again keeps your queue, and reacts to the player only once', async () => {
  await logIn(me());
  assert.equal(app.player.current.id, '1');
  extra('Lyrics').click();
  await tick();
  const before = calls('/rest/getLyricsBySongId').length;
  app.player.jump(0);
  assert.equal(calls('/rest/getLyricsBySongId').length - before, 1);
});

test('a drawer left open is closed and opens with one press after logging in again', async () => {
  extra('Queue').click(); // the lyrics drawer was open: switch it to the queue
  assert.ok(drawer().classList.contains('open'));
  window.dispatchEvent(new Event('zvuk:logout'));
  await logIn(me());
  extra('Queue').click();
  assert.ok(drawer().classList.contains('open'));
  extra('Queue').click();
});

test('someone else logging in starts with an empty player', async () => {
  window.dispatchEvent(new Event('zvuk:logout'));
  await logIn(me({ id: 2, name: 'Other' }));
  assert.equal(app.player.current, null);
  assert.equal(app.player.queue.length, 0);
});

test('the admin sees everything and the waiting counts', async () => {
  net.routes['/api/library'] = { pendingUploads: 3, openSuggestions: 0 };
  net.routes['/api/users'] = { users: [], invites: [] };
  window.dispatchEvent(new Event('zvuk:logout'));
  await logIn(me({ id: 1, isAdmin: true, canUpload: true, canSuggest: true }));
  await until(() => $('#review-badge').textContent === '3');
  assert.equal($('#review-badge').classList.contains('hidden'), false);
  assert.ok($('#suggest-badge').classList.contains('hidden'));
  assert.deepEqual($$('.navtabs a').map((a) => a.textContent).at(-1), 'Folders');
  await go('#/admin/users', () => /Users/.test(view()));
});
