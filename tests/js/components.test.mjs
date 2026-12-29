// Song tables, hearts, stars, menus, cards, "add to playlist" and the queue editor.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, reset, fire, tick, until, net, ok, media, observers } from './dom.mjs';

const c = await load('components.js');
const { queueList } = await load('queue.js');
const { Player } = await load('player.js');
const h = (await load('ui.js')).h;

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const sent = (m) => net.calls.filter((x) => x.path === `/rest/${m}`);
const song = (id, extra = {}) => ({ id, title: `T${id}`, artist: 'A', artistId: 'ar-1', album: 'Al', albumId: 'al-1', duration: 100, suffix: 'mp3', ...extra });
const three = () => [song('1'), song('2'), song('3')];

let player;
const real = globalThis.setInterval;
beforeEach(() => {
  reset();
  globalThis.setInterval = (fn, ms) => { const t = real(fn, ms); t.unref(); return t; };
  player = new Player({ id: 1 });
  c.app.player = player;
  c.app.me = { id: 1 };
  c.app.playlistsChanged = () => {};
});
const show = (el) => { document.body.append(el); return el; };
const rows = () => $$('tr.song');
const failure = { 'subsonic-response': { status: 'failed', error: { code: 0, message: 'No' } } };

test('a table shows one row per song, numbered', () => {
  show(c.songTable(three()));
  assert.equal(rows().length, 3);
  assert.deepEqual(rows().map((r) => r.querySelector('.n').textContent), ['1', '2', '3']);
  assert.equal(rows()[0].querySelector('.c-dur').textContent, '1:40');
});

test('the play button plays the list from that row', () => {
  show(c.songTable(three(), { playlist: true }));
  rows()[1].querySelector('.play-btn-sm').click();
  assert.equal(player.current.id, '2');
  assert.equal(player.queue.length, 3);
  assert.equal(player.fromPlaylist, true);
});

test('double click plays; a single click only on a phone', () => {
  show(c.songTable(three()));
  fire(rows()[2], 'click');
  assert.equal(player.current, null);
  fire(rows()[2], 'dblclick');
  assert.equal(player.current.id, '3');
  media.matches.add('(max-width: 900px)');
  fire(rows()[0], 'click');
  assert.equal(player.current.id, '1');
  fire(rows()[1].querySelector('a'), 'click');
  assert.equal(player.current.id, '1');
});

test('the playing row is marked', () => {
  player.playList(three(), 1);
  show(c.songTable(three()));
  assert.deepEqual(rows().map((r) => r.classList.contains('playing')), [false, true, false]);
});

test('discs get headings only when there is more than one', () => {
  show(c.songTable(three(), { discs: true }));
  assert.equal($$('tr.disc').length, 0);
  reset();
  show(c.songTable([song('1'), song('2', { discNumber: 2 })], { discs: true }));
  assert.equal($$('tr.disc').length, 2);
});

test('track numbers, covers, an extra column and no album column', () => {
  show(c.songTable([song('1', { track: 7 }), song('2')], { number: 'track', cover: true, album: false, extra: (s) => `x${s.id}`, extraLabel: 'X' }));
  assert.equal(rows()[0].querySelector('.n').textContent, '7');
  assert.equal(rows()[1].querySelector('.n').textContent, '');
  assert.ok(rows()[0].querySelector('.c-cover .disc'));
  assert.equal($('.c-album'), null);
  assert.equal(rows()[1].querySelector('.c-extra').textContent, 'x2');
});

test('source says who asked for a song', () => {
  assert.equal(c.sourceTag({}).textContent, 'Zvuk');
  assert.equal(c.sourceTag({ zvukAddedBy: 'Ana' }).textContent, 'Requested by Ana');
});

test('the details line shows what is known, and the value being sorted by', () => {
  show(c.songTable([song('1', { year: 1999, genre: 'Ska', track: 2, playCount: 1, bitRate: 320 })], { details: true }));
  const note = rows()[0].querySelector('.t-note').textContent;
  for (const part of ['1999', 'Ska', 'Track 2', '1 play', 'MP3 320 kbps', 'Al']) assert.ok(note.includes(part), part);
  reset();
  show(c.songTable([song('1', { size: 2048 })], { sorted: ['size'] }));
  assert.equal(rows()[0].querySelector('.t-note').textContent, '2.0 KB');
});

test('a sortable table has column buttons, More sorts and Random', () => {
  const chosen = [];
  const { SONG_FIELDS } = { SONG_FIELDS: [['title', 'Title'], ['year', 'Year'], ['plays', 'Play count']] };
  const sort = { fields: SONG_FIELDS, key: '', dir: '', set: (...a) => chosen.push(a) };
  show(c.songTable(three(), { sort }));
  $('.sort-row').children[1].click();
  assert.deepEqual(chosen.at(-1), ['random', 'asc']);
  $('.sort-row').children[0].click();
  assert.deepEqual($$('.menu button').map((b) => b.textContent), ['Year', 'Play count']);
  $$('.menu button')[0].click();
  assert.deepEqual(chosen.at(-1), ['year', 'desc']);
  $$('.th-sort')[0].click();
  assert.deepEqual(chosen.at(-1), ['title', 'desc']);
});

test('an active sort without a column is named, and can be undone', () => {
  const chosen = [];
  const sort = { fields: [['year', 'Year']], key: 'year', dir: 'desc', set: (...a) => chosen.push(a) };
  show(c.songTable(three(), { sort }));
  assert.equal($('.sort-row button').textContent, 'Sorted by Year');
  $('.sort-row button').click();
  $$('.menu button')[0].click();
  assert.deepEqual(chosen, [['', '']]);
});

test('dragging a row reorders; a dropped file does nothing', () => {
  const moves = [];
  show(c.songTable(three(), { reorder: (...a) => moves.push(a) }));
  fire(rows()[2], 'drop');
  assert.deepEqual(moves, []);
  const dataTransfer = { setData() {} };
  const drag = (from, to) => {
    fire(rows()[from], 'dragstart', { dataTransfer });
    fire(rows()[to], 'dragover');
    fire(rows()[to], 'drop');
    fire(rows()[from], 'dragend');
  };
  drag(0, 2);
  drag(2, 0);
  drag(1, 2);
  assert.deepEqual(moves, [[0, 1], [2, 0]]);
  assert.equal($$('.dragging').length + $$('.drop-above').length, 0);
});

const menuLabels = () => $$('.menu button[role="menuitem"]').map((b) => b.textContent);
const pick = (label) => $$('.menu button[role="menuitem"]').find((b) => b.textContent === label).click();

test('the song menu fits the user\'s rights', () => {
  c.songMenu(show(h('button')), song('1'));
  assert.deepEqual(menuLabels(), ['Play next', 'Add to queue', 'Add to playlist…', 'Go to album', 'Go to artist']);
  c.app.me = { isAdmin: true, canDownload: true };
  c.songMenu($('button'), song('1'), [{ label: 'Extra', action() {} }]);
  for (const l of ['Edit…', 'Download', 'Extra']) assert.ok(menuLabels().includes(l), l);
});

test('the song menu acts on that song', () => {
  player.playList(three());
  c.songMenu(show(h('button')), song('9'));
  pick('Play next');
  c.songMenu($('button'), song('8'));
  pick('Add to queue');
  assert.deepEqual(player.queue.map((s) => s.id), ['1', '9', '2', '3', '8']);
  c.songMenu($('button'), song('8'));
  pick('Go to album');
  assert.equal(location.hash, '#/album/al-1');
});

test('right click opens the menu, with a playlist\'s own entries', () => {
  show(c.songTable(three(), { menuExtra: (s, i) => [{ label: `Remove ${i}`, action() {} }] }));
  const e = fire(rows()[1], 'contextmenu', { clientX: 20, clientY: 30 });
  assert.equal(e.defaultPrevented, true);
  assert.ok(menuLabels().includes('Remove 1'));
});

test('the heart turns a favorite on and off everywhere', async () => {
  const item = song('1');
  player.playList([song('1'), song('2')]);
  const a = show(c.starButton(item, 'song'));
  const b = show(c.starButton(item, 'song'));
  a.click();
  await until(() => a.classList.contains('starred'));
  assert.equal(sent('star')[0].form.get('id'), '1');
  assert.equal(b.classList.contains('starred'), true);
  assert.ok(player.queue[0].starred, 'the queued copy knows');
  b.click();
  await until(() => !b.classList.contains('starred'));
  assert.equal(sent('unstar').length, 1);
  assert.equal(a.firstElementChild.dataset.icon, 'heartOutline');
  assert.equal(player.queue[0].starred, undefined);
});

test('albums and artists are favorited by their own parameter', async () => {
  show(c.starButton({ id: 'al-1' }, 'album')).click();
  show(c.starButton({ id: 'ar-1' }, 'artist')).click();
  await until(() => sent('star').length === 2);
  assert.equal(sent('star')[0].form.get('albumId'), 'al-1');
  assert.equal(sent('star')[1].form.get('artistId'), 'ar-1');
});

test('a failed favorite changes nothing and says so', async () => {
  net.routes['/rest/star'] = failure;
  const b = show(c.starButton(song('1'), 'song'));
  b.click();
  await until(() => $('.toast'));
  assert.equal(b.classList.contains('starred'), false);
});

test('rating stars set and clear', async () => {
  const item = song('1');
  const box = show(c.ratingStars(item));
  const on = () => box.children.filter((b) => b.classList.contains('on')).length;
  box.children[3].click();
  await until(() => on() === 4);
  assert.equal(sent('setRating')[0].form.get('rating'), '4');
  box.children[3].click();
  await until(() => on() === 0);
  assert.equal(item.userRating, undefined);
});

const lists = (...playlist) => { net.routes['/rest/getPlaylists'] = ok({ playlists: { playlist } }); };

test('add to playlist offers only your own lists', async () => {
  lists({ id: '1', name: 'Mine', songCount: 2 }, { id: '2', name: 'Theirs', readonly: true });
  let changed = 0;
  c.app.playlistsChanged = () => changed++;
  c.addToPlaylist(three());
  await until(() => $('.pick-list'));
  assert.equal($$('.pick-list button').length, 1);
  $('.pick-list button').click();
  await until(() => !$('.backdrop'));
  assert.deepEqual(sent('updatePlaylist')[0].form.getAll('songIdToAdd'), ['1', '2', '3']);
  assert.equal(changed, 1);
});

test('add to a new playlist needs a name', async () => {
  lists();
  c.addToPlaylist(song('1'));
  await until(() => $('.backdrop'));
  fire($('form'), 'submit');
  await tick();
  assert.equal($('input').classList.contains('bad'), true);
  $('input').value = ' Trip ';
  fire($('form'), 'submit');
  await until(() => !$('.backdrop'));
  assert.equal(sent('createPlaylist')[0].form.get('name'), 'Trip');
});

test('adding nothing opens nothing', async () => {
  await c.addToPlaylist([]);
  assert.equal(net.calls.length, 0);
});

test('album and artist cards link and play', async () => {
  net.routes['/rest/getAlbum'] = ok({ album: { song: three() } });
  show(c.albumCard({ id: 'al-1', name: 'Al', artist: 'A', artistId: 'ar-1', year: 2000 }));
  assert.equal($('.title a').getAttribute('href'), '#/album/al-1');
  $('.play-fab').click();
  await until(() => player.current);
  assert.equal(player.queue.length, 3);
  show(c.artistCard({ id: 'ar/1', name: 'B', albumCount: 1 }));
  assert.equal($$('.title a')[1].getAttribute('href'), '#/artist/ar%2F1');
  assert.ok($$('.meta').at(-1).textContent === '1 album');
});

test('playlist cards say whose they are', () => {
  const meta = (p) => c.playlistCard({ id: 1, name: 'x', songCount: 2, ...p }).querySelector('.meta').textContent;
  assert.equal(meta({}), '2 songs');
  assert.equal(meta({ public: true }), '2 songs · shared');
  assert.equal(meta({ readonly: true, owner: 'ana' }), '2 songs · by ana');
});

test('grids, shelves, sections and empty notes', () => {
  const card = (x) => h('div', { text: x });
  assert.equal(c.grid(['a', 'b'], card).children.length, 2);
  assert.equal(c.shelf(undefined, card).children.length, 0);
  assert.equal(c.empty('None').textContent, 'None');
  assert.ok(c.section('T', h('div'), '#/x').querySelector('a'));
});

test('pages load until a short one, then the button goes', async () => {
  const box = show(h('div'));
  const all = [1, 2, 3, 4, 5];
  const got = [];
  await c.pager(box, async (o) => all.slice(o, o + 2), (items) => got.push(...items), 2);
  const [io] = observers.intersection;
  io.reach();
  await tick();
  box.querySelector('button').click();
  await until(() => got.length === 5);
  assert.deepEqual(got, all);
  assert.equal(box.querySelector('button'), null);
  assert.equal(io.els.length, 0);
});

test('a failed page can be tried again', async () => {
  const box = show(h('div'));
  let fail = true;
  const got = [];
  await c.pager(box, async () => { if (fail) throw new Error('down'); return [1]; }, (i) => got.push(...i), 2);
  fail = false;
  box.querySelector('button').click();
  await until(() => got.length === 1);
});

// ---------------------------------------------------------------- the queue on the player screen
const queued = (editing, opts) => {
  player.playList(three(), 1, opts);
  return show(queueList(player, editing));
};
const items = () => $$('.q-item');

test('the queue marks the current song and jumps on click or Enter', () => {
  queued(false);
  assert.deepEqual(items().map((r) => r.classList.contains('current')), [false, true, false]);
  items()[2].click();
  assert.equal(player.current.id, '3');
  fire(items()[0], 'keydown', { key: 'Enter' });
  assert.equal(player.current.id, '1');
});

test('editing: remove buttons, or move-to-end for a playlist', () => {
  queued(true);
  items()[2].querySelector('.icon-btn').click();
  assert.deepEqual(player.queue.map((s) => s.id), ['1', '2']);
  reset();
  player = new Player({ id: 1 });
  queued(true, { playlist: true });
  assert.equal(items()[2].querySelector('.icon-btn').disabled, true);
  items()[0].querySelector('.icon-btn').click();
  assert.deepEqual(player.queue.map((s) => s.id), ['2', '3', '1']);
});

test('the arrow keys move a song, within the queue', () => {
  queued(true);
  const grip = (i) => items()[i].querySelector('.grip');
  fire(grip(0), 'keydown', { key: 'ArrowUp' });
  fire(grip(0), 'keydown', { key: 'x' });
  assert.deepEqual(player.queue.map((s) => s.id), ['1', '2', '3']);
  fire(grip(0), 'keydown', { key: 'ArrowDown' });
  assert.deepEqual(player.queue.map((s) => s.id), ['2', '1', '3']);
});

function dragRow(from, y, init = {}) {
  const box = queued(true);
  show(h('div', {}, box)).rect = { top: -1000, bottom: 1000 };
  items().forEach((r, i) => { r.rect = { top: i * 50, bottom: i * 50 + 49 }; });
  fire(init.on ? items()[from].querySelector(init.on) : items()[from], 'pointerdown', init);
  fire(window, 'pointermove', { clientY: y });
  fire(window, 'pointerup');
  return player.queue.map((s) => s.id);
}

test('dragging a row with the mouse moves it down or up', () => {
  assert.deepEqual(dragRow(0, 120), ['2', '3', '1']);
  reset();
  player = new Player({ id: 1 });
  assert.deepEqual(dragRow(2, 10), ['3', '1', '2']);
});

test('a finger drags only by the grip; the other buttons never drag', () => {
  assert.deepEqual(dragRow(0, 120, { pointerType: 'touch' }), ['1', '2', '3']);
  reset();
  player = new Player({ id: 1 });
  assert.deepEqual(dragRow(0, 120, { pointerType: 'touch', on: '.grip' }), ['2', '3', '1']);
  reset();
  player = new Player({ id: 1 });
  assert.deepEqual(dragRow(0, 120, { button: 2 }), ['1', '2', '3']);
});
