// The library pages, the tag form and the player screen's background.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, reset, fire, tick, until, net, ok, observers, Ev } from './dom.mjs';

const V = await load('views.js');
const c = await load('components.js');
const { Player } = await load('player.js');
const { tagForm, editSong } = await load('tagform.js');
const { palette, backdrop } = await load('backdrop.js');

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const text = () => document.body.textContent;
const sent = (m) => net.calls.filter((x) => x.path === `/rest/${m}`);
const asked = (p) => net.calls.filter((x) => x.path === `/api${p}`);
const q = (s = '') => new URLSearchParams(s);
const show = (el) => { document.body.append(el); return el; };
const song = (id, extra = {}) => ({ id, title: `T${id}`, artist: 'A', artistId: 'ar-1', album: 'Al', albumId: 'al-1', duration: 100, suffix: 'mp3', ...extra });
const titles = () => $$('tr.song .t-title').map((e) => e.textContent);
const button = (label) => $$('button').find((b) => b.textContent === label || b.title === label);

let player;
const real = globalThis.setInterval;
beforeEach(() => {
  reset();
  globalThis.setInterval = (fn, ms) => { const t = real(fn, ms); t.unref(); return t; };
  player = new Player({ id: 1 });
  c.app.player = player;
  c.app.me = { id: 1, isAdmin: false };
  c.app.playlistsChanged = () => {};
  c.app.openPlayer = () => {};
});

const dashboard = (extra = {}) => { net.routes['/api/dashboard'] = { name: 'Mahir', requests: [], plays: 3, seconds: 7200, favorites: 2, topArtist: null, ...extra }; };
const albumsAnswer = (...album) => { net.routes['/rest/getAlbumList2'] = ok({ albumList2: { album } }); };
const album = { id: 'al-1', name: 'Al', artist: 'A' };

test('home greets by name and shows the listening numbers', async () => {
  dashboard({ topArtist: { id: 'ar-1', name: 'Top' } });
  albumsAnswer(album);
  show(await V.home());
  assert.match($('.dash-hello').textContent, /^Good (morning|afternoon|evening|night), Mahir$/);
  assert.match(text(), /Hours listened2\.0/);
  assert.match(text(), /Top artist this monthTop/);
  assert.match(text(), /New in the library/);
});

test('home with an empty library, told differently to the admin', async () => {
  dashboard({ seconds: 90 });
  albumsAnswer();
  show(await V.home());
  assert.match(text(), /library is empty for now/);
  assert.match(text(), /Minutes listened2/);
  reset();
  c.app.me = { isAdmin: true };
  dashboard({ admin: { pendingUploads: 1, openSuggestions: 2, pendingInvites: 0, tracks: 9, lastError: 'boom' } });
  albumsAnswer();
  show(await V.home());
  assert.match(text(), /1upload to review/);
  assert.match(text(), /2new suggestions/);
  assert.match(text(), /Problemlast scan failed/);
});

test('home lists requests with what can be done about each', async () => {
  const r = (kind, state, extra) => ({ kind, state, title: `${kind}-${state}`, artist: '', created: 1, ...extra });
  dashboard({ requests: [r('upload', 'accepted', { albumId: 'al-9' }), r('upload', 'accepted'), r('suggestion', 'accepted', { artist: 'X', title: 'Y' }), r('upload', 'rejected', { note: 'poor' })] });
  albumsAnswer();
  show(await V.home());
  assert.deepEqual($$('.req a').map((a) => a.getAttribute('href')), ['#/album/al-9', '#/search?q=X%20Y']);
  assert.match(text(), /Being added to the library/);
  assert.match(text(), /Reason: poor/);
});

test('a failing list on home does not break the page', async () => {
  dashboard();
  net.routes['/rest/getAlbumList2'] = new Error('x');
  net.routes['/rest/getPlaylists'] = new Error('x');
  show(await V.home());
  assert.ok($('.dash-hello'));
});

test('the now playing card follows the player until the page is left', async () => {
  dashboard();
  albumsAnswer();
  const el = show(await V.home());
  assert.match(text(), /Nothing is playing/);
  player.playList([song('1')]);
  assert.match($('.now-card').textContent, /T1/);
  el.remove();
  player.jump(0);
  assert.equal(el.isConnected, false);
});

const items = (n) => ({ items: Array.from({ length: n }, (_, i) => ({ id: `al-${i}`, name: `Album ${i}`, artist: 'Čola' })) });

test('albums are asked for sorted, and old links still work', async () => {
  net.routes['/api/browse/albums'] = items(1);
  for (const [query, sort, dir] of [['', 'name', 'asc'], ['type=newest', 'newest', 'desc'], ['type=alphabeticalByArtist', 'artist', 'asc'],
    ['sort=year_asc', 'year', 'asc'], ['sort=name_desc', 'name', 'desc'], ['sort=nonsense&dir=up', 'name', 'asc']]) {
    await V.albums([], q(query));
    const call = net.calls.at(-1);
    assert.deepEqual([call.query.get('sort'), call.query.get('dir')], [sort, dir], query);
  }
});

test('changing the sort writes it into the address', async () => {
  net.routes['/api/browse/albums'] = items(1);
  show(await V.albums([], q('q=al')));
  const select = $('select');
  select.value = 'year';
  fire(select, 'change');
  assert.equal(location.hash, '#/albums?q=al&sort=year&dir=desc');
});

test('the grid fills in batches and the size button cycles', async () => {
  net.routes['/api/browse/albums'] = items(130);
  show(await V.albums([], q()));
  assert.equal($$('.card').length, 60);
  observers.intersection[0].reach();
  observers.intersection[0].reach();
  assert.equal($$('.card').length, 130);
  assert.equal($('.load-more'), null);
  for (const size of ['big', 'small', 'normal']) {
    $('.size-btn').click();
    assert.ok($('.grid').classList.contains(`size-${size}`), size);
  }
  assert.equal(localStorage.getItem('zvuk.gridSize'), 'normal');
});

test('the search box filters albums and artists, ignoring accents', async () => {
  net.routes['/api/browse/albums'] = items(3);
  show(await V.albums([], q('q=cola+2')));
  assert.equal($$('.card').length, 1);
  reset();
  net.routes['/api/browse/artists'] = { items: [] };
  show(await V.artists([], q('q=zz')));
  assert.match(text(), /Nothing found/);
});

const albumPage = (songs) => { net.routes['/rest/getAlbum'] = ok({ album: { id: 'al-1', name: 'Al', artist: 'A', year: 2000, genre: 'Rock/Pop', songCount: songs.length, duration: 200, song: songs } }); };

test('an album page plays, shuffles and queues its songs', async () => {
  albumPage([song('1', { track: 1 }), song('2', { track: 2, title: 'A second' })]);
  show(await V.album(['al-1']));
  assert.equal($('.hero h1').textContent, 'Al');
  assert.ok($$('a').some((a) => a.getAttribute('href') === '#/genre/Rock%2FPop'));
  button('Play').click();
  await until(() => player.current);
  assert.equal(player.current.id, '1');
  button('More').click();
  $$('.menu button').find((b) => b.textContent === 'Add to queue').click();
  assert.equal(player.queue.length, 4);
});

test('an empty list cannot be played', async () => {
  albumPage([]);
  show(await V.album(['al-1']));
  button('Play').click();
  await until(() => $('.toast'));
  assert.equal($$('.toast').at(-1).textContent, 'Nothing to play');
});

test('an artist page lists every song in album order and plays what is shown', async () => {
  net.routes['/rest/getArtist'] = ok({ artist: { id: 'ar-1', name: 'B', albumCount: 2, album: [{ id: 'al-1', name: 'One' }, { id: 'al-2', name: 'Two' }] } });
  net.routes['/api/songs'] = [song('3', { albumId: 'other' }), song('2', { albumId: 'al-2', title: 'Alpha' }), song('1', { title: 'Zeta' })];
  show(await V.artist(['ar-1']));
  assert.deepEqual(titles(), ['Zeta', 'Alpha', 'T3']);
  assert.match(text(), /2 albums · 3 songs/);
  $$('.th-sort').find((b) => b.textContent === 'Title').click();
  $$('.th-sort').find((b) => b.textContent === 'Title').click();
  assert.deepEqual(titles(), ['Alpha', 'T3', 'Zeta']);
  button('Play').click();
  await until(() => player.current);
  assert.equal(player.current.title, 'Alpha');
  assert.equal(asked('/songs')[0].query.get('artist'), 'ar-1');
});

test('the songs page sends search and sort to the server', async () => {
  net.routes['/api/songs'] = [song('1')];
  show(await V.songs([], q('q=ru&sort=year&dir=desc')));
  const p = asked('/songs')[0].query;
  assert.deepEqual([p.get('q'), p.get('sort'), p.get('dir'), p.get('limit'), p.get('offset')], ['ru', 'year', 'desc', '100', '0']);
  assert.match(text(), /Matching “ru”/);
});

test('Random on the songs page carries a new seed in the address', async () => {
  net.routes['/api/songs'] = [song('1')];
  show(await V.songs([], q('sort=random&seed=5')));
  assert.equal(asked('/songs')[0].query.get('seed'), '5');
  button('Random').click();
  assert.match(location.hash, /^#\/songs\?sort=random&seed=\d+$/);
  assert.notEqual(location.hash, '#/songs?sort=random&seed=5');
});

test('column names on the songs page go descending, ascending, off', async () => {
  net.routes['/api/songs'] = [song('1')];
  for (const [from, to] of [['', '#/songs?sort=title&dir=desc'], ['sort=title&dir=desc', '#/songs?sort=title&dir=asc'], ['sort=title&dir=asc', '#/songs?']]) {
    document.body.replaceChildren();
    show(await V.songs([], q(from)));
    $$('.th-sort')[0].click();
    assert.equal(location.hash, to);
  }
});

test('an unknown sort in the address is ignored', async () => {
  net.routes['/api/songs'] = [];
  show(await V.songs([], q('sort=drop+table')));
  assert.equal(asked('/songs')[0].query.get('sort'), null);
  assert.match(text(), /No songs found/);
});

test('a long song list loads page by page', async () => {
  net.routes['/api/songs'] = (call) => Array.from({ length: call.query.get('offset') === '0' ? 100 : 3 }, (_, i) => song(`${call.query.get('offset')}-${i}`));
  show(await V.songs([], q()));
  assert.equal($$('tr.song').length, 100);
  observers.intersection[0].reach();
  await until(() => $$('tr.song').length === 103);
  assert.equal(asked('/songs')[1].query.get('offset'), '100');
});

test('genres: list, albums tab, songs tab and shuffle', async () => {
  net.routes['/rest/getGenres'] = ok({ genres: { genre: [{ value: 'Ska', songCount: 1, albumCount: 1 }, { value: 'R&B', songCount: 5, albumCount: 2 }] } });
  show(await V.genres());
  assert.deepEqual($$('.chip').map((e) => e.getAttribute('href')), ['#/genre/R%26B', '#/genre/Ska']);
  reset();
  net.routes['/rest/getGenres'] = ok({ genres: {} });
  show(await V.genres());
  assert.match(text(), /No genres found/);
  reset();
  net.routes['/api/browse/albums'] = items(2);
  net.routes['/rest/getRandomSongs'] = ok({ randomSongs: { song: [song('1')] } });
  show(await V.genre(['R&B'], q()));
  assert.equal(asked('/browse/albums')[0].query.get('genre'), 'R&B');
  button('Shuffle genre').click();
  await until(() => player.current);
  assert.equal(sent('getRandomSongs')[0].form.get('genre'), 'R&B');
  net.routes['/api/songs'] = [song('2')];
  show(await V.genre(['R&B'], q('tab=songs')));
  assert.equal(asked('/songs')[0].query.get('genre'), 'R&B');
});

test('years are grouped by decade, or flat when sorted by album count', async () => {
  net.routes['/api/years'] = [{ year: 2001, albums: 1 }, { year: 1999, albums: 4 }, { year: 1991, albums: 2 }];
  show(await V.years([], q()));
  assert.deepEqual($$('h2').map((e) => e.textContent), ['2000s', '1990s']);
  const select = $('select');
  select.value = 'albums';
  fire(select, 'change');
  assert.equal($$('h2').length, 0);
  assert.deepEqual($$('.chip').map((e) => e.getAttribute('href')), ['#/year/1999', '#/year/1991', '#/year/2001']);
  reset();
  net.routes['/api/years'] = [{ year: 1999, albums: 1 }];
  show(await V.years([], q('q=2000')));
  assert.match(text(), /Nothing found/);
});

test('a year page links to its neighbours', async () => {
  net.routes['/api/browse/albums'] = { items: [] };
  show(await V.year(['1999'], q()));
  assert.deepEqual($$('a.btn').map((a) => a.getAttribute('href')), ['#/year/1998', '#/year/2000']);
  assert.match(text(), /No albums from this year/);
});

test('folders: the top, inside one, and searching', async () => {
  net.routes['/rest/getIndexes'] = ok({ indexes: { index: [{ artist: [{ id: 'dir-1', name: 'Mix' }] }], child: [song('1')] } });
  show(await V.folders([], q()));
  assert.equal($('.card a').getAttribute('href'), '#/folders/dir-1');
  assert.deepEqual(titles(), ['T1']);
  reset();
  net.routes['/rest/getMusicDirectory'] = ok({ directory: { name: 'Mix', child: [{ id: 'dir-2', title: 'Sub', isDir: true }, song('2')] } });
  show(await V.folders(['dir-1'], q('q=sub')));
  assert.equal($('h1').textContent, 'Mix');
  assert.equal($('.card a').textContent, 'Sub');
  assert.equal($$('tr.song').length, 0);
  assert.equal($$('a').find((a) => a.textContent === 'Up').getAttribute('href'), '#/folders');
});

const starred = (st) => { net.routes['/rest/getStarred2'] = ok({ starred2: st }); };

test('favorites: counts per tab and a message for each empty one', async () => {
  starred({ song: [song('1'), song('2')], album: [album] });
  show(await V.favorites([], q()));
  assert.deepEqual($$('.tab').map((t) => t.textContent), ['Songs (2)', 'Albums (1)', 'Artists (0)']);
  for (const [tab, message] of [['songs', 'song'], ['albums', 'album'], ['artists', 'artist']]) {
    reset();
    starred({});
    show(await V.favorites([], q(`tab=${tab}`)));
    assert.match(text(), new RegExp(`heart on an? ${message}`));
  }
});

test('history shows the totals and when each play happened', async () => {
  net.routes['/api/stats'] = { plays: 2, seconds: 200, distinctSongs: 1, since: '2026-01-01T00:00:00Z', topArtists: [], topAlbums: [], topSongs: [song('1', { playCount: 2 })] };
  net.routes['/api/history'] = [{ playedAt: '2026-02-01T10:00:00Z', song: song('1') }, { playedAt: '2026-01-01T10:00:00Z', song: song('1') }];
  show(await V.history());
  assert.equal($$('tr.song').length, 3);
  assert.equal(new Set($$('tr.song .c-extra').map((e) => e.textContent)).size, 3);
  reset();
  net.routes['/api/stats'] = { plays: 0, seconds: 0, distinctSongs: 0 };
  net.routes['/api/history'] = [];
  show(await V.history());
  assert.match(text(), /Play some music/);
});

test('playlists: yours and shared ones apart; a new one opens', async () => {
  net.routes['/rest/getPlaylists'] = ok({ playlists: { playlist: [{ id: '1', name: 'Mine', songCount: 0 }, { id: '2', name: 'Shared', songCount: 1, readonly: true, owner: 'x' }] } });
  net.routes['/rest/createPlaylist'] = ok({ playlist: { id: '7' } });
  show(await V.playlists());
  assert.deepEqual($$('h2').map((e) => e.textContent), ['Your playlists', 'Shared with everyone']);
  button('New playlist').click();
  $('.dialog input').value = 'Trip';
  fire($('.dialog'), 'submit');
  await until(() => location.hash === '#/playlist/7');
});

const playlistPage = async (extra = {}) => {
  net.routes['/rest/getPlaylist'] = ok({ playlist: { id: '1', name: 'P', owner: 'me', entry: [song('1', { title: 'C' }), song('2', { title: 'A' }), song('3', { title: 'B' })], ...extra } });
  return show(await V.playlist(['1']));
};
const removeRow = (i) => {
  fire($$('tr.song')[i], 'contextmenu');
  $$('.menu button').find((b) => b.textContent === 'Remove from playlist').click();
};

test('removing from a sorted playlist removes that song, by its real place', async () => {
  await playlistPage();
  $$('.th-sort').find((b) => b.textContent === 'Title').click(); // descending: C B A
  removeRow(1);
  await until(() => titles().length === 2);
  assert.equal(sent('updatePlaylist')[0].form.get('songIndexToRemove'), '2');
  assert.deepEqual(titles(), ['C', 'A']);
});

test('dragging saves the new order; not while sorted', async () => {
  await playlistPage();
  const rows = () => $$('tr.song');
  fire(rows()[2], 'dragstart', { dataTransfer: { setData() {} } });
  fire(rows()[0], 'drop');
  await until(() => sent('createPlaylist').length);
  assert.deepEqual(sent('createPlaylist')[0].form.getAll('songId'), ['3', '1', '2']);
  await until(() => titles()[0] === 'B');
  $$('.th-sort').find((b) => b.textContent === 'Title').click();
  assert.equal(rows()[0].draggable, false);
});

test('a playlist that fails to save keeps the old order', async () => {
  await playlistPage();
  net.routes['/rest/createPlaylist'] = new Error('x');
  fire($$('tr.song')[2], 'dragstart', { dataTransfer: { setData() {} } });
  fire($$('tr.song')[0], 'drop');
  await until(() => $('.toast'));
  assert.deepEqual(titles(), ['C', 'A', 'B']);
});

test('someone else\'s shared playlist cannot be edited', async () => {
  await playlistPage({ readonly: true, public: true });
  assert.equal(button('Edit'), undefined);
  assert.equal(button('Delete'), undefined);
  fire($$('tr.song')[0], 'contextmenu');
  assert.equal($$('.menu button').some((b) => b.textContent === 'Remove from playlist'), false);
});

test('a playlist is deleted only after confirming', async () => {
  await playlistPage();
  button('Delete').click();
  $$('.backdrop .actions button')[0].click();
  await tick();
  assert.equal(sent('deletePlaylist').length, 0);
  button('Delete').click();
  fire($('.backdrop form'), 'submit');
  await until(() => location.hash === '#/playlists');
  assert.equal(sent('deletePlaylist')[0].form.get('id'), '1');
});

test('editing a playlist saves name, description and sharing', async () => {
  await playlistPage({ comment: 'old' });
  let again = 0;
  window.addEventListener('hashchange', () => again++);
  button('Edit').click();
  const [name, comment] = [$('.dialog input'), $('.dialog textarea')];
  assert.equal(comment.value, 'old');
  name.value = '  ';
  fire($('.dialog'), 'submit');
  await tick();
  assert.ok(name.classList.contains('bad'));
  name.value = 'New';
  comment.value = 'c';
  fire($('.dialog'), 'submit');
  await until(() => again);
  const f = sent('updatePlaylist')[0].form;
  assert.deepEqual([f.get('name'), f.get('comment'), f.get('public')], ['New', 'c', 'false']);
});

test('search shows songs, albums and artists, or says it found nothing', async () => {
  show(await V.search([], q()));
  assert.match(text(), /Type in the search box/);
  net.routes['/rest/search3'] = ok({ searchResult3: {} });
  document.body.replaceChildren();
  show(await V.search([], q('q=zz')));
  assert.match(text(), /Nothing found/);
  net.routes['/rest/search3'] = ok({ searchResult3: { song: [song('1')], album: [album], artist: [{ id: 'ar-1', name: 'A' }] } });
  document.body.replaceChildren();
  show(await V.search([], q('q=a')));
  assert.deepEqual($$('h2').map((e) => e.textContent), ['Songs', 'Albums', 'Artists']);
});

// ---------------------------------------------------------------- tag form
const tags = { title: 'the song', artist: 'x', albumartist: '', album: 'Old', track: 3, year: '', genre: '' };
const form = (opts) => {
  const f = tagForm(tags, opts);
  show(c.app.player && (() => { const d = document.createElement('div'); d.append(...f.nodes); return d; })());
  return f;
};
const menu = (label) => $$('.menu button').find((b) => b.textContent === label);

test('the tag form reads trimmed values', () => {
  const f = form();
  f.inputs.title.value = '  T  ';
  assert.equal(f.read().title, 'T');
  assert.equal(f.read().track, '3');
});

test('Adjust capitalizes the title', () => {
  let changed = 0;
  const f = form({ changed: () => changed++ });
  button('Capitalize the words of the title').click();
  assert.equal(f.inputs.title.value, 'The Song');
  assert.equal(changed, 1);
});

test('picking an album takes the library\'s spelling and drops the old track number', () => {
  const f = form({ matches: () => [{ name: 'X', albums: [{ name: 'Real', albumArtist: 'Various', year: 1990 }, { name: 'Single' }] }] });
  button('Album suggestions').click();
  assert.equal($$('.menu button').length, 4);
  menu('Real (1990)').click();
  assert.deepEqual([f.inputs.album.value, f.inputs.artist.value, f.inputs.albumartist.value, f.inputs.year.value, f.inputs.track.value],
    ['Real', 'X', 'Various', '1990', '']);
});

test('No Album and "new album" choices', () => {
  const f = form({ matches: () => [{ name: 'X', albums: [] }] });
  button('Album suggestions').click();
  menu('No Album').click();
  assert.equal(f.inputs.album.value, 'No Album');
  button('Album suggestions').click();
  menu('New album by X…').click();
  assert.deepEqual([f.inputs.album.value, f.inputs.artist.value], ['', 'X']);
  assert.equal(document.activeElement, f.inputs.album);
});

test('editing a library song updates the queued copy too', async () => {
  const s = song('1', { genres: [{ name: 'Ska' }] });
  player.playList([s, song('2')]);
  let repainted = 0;
  player.addEventListener('track', () => repainted++);
  net.routes['/api/tracks/1'] = (call) => ({ id: '1', title: call.json.tags.title });
  editSong(s);
  await until(() => $('.dialog'));
  $('.dialog input').value = 'Renamed';
  fire($('.dialog'), 'submit');
  await until(() => !$('.backdrop'));
  await tick();
  assert.equal(player.queue[0].title, 'Renamed');
  assert.equal(repainted, 1);
  assert.equal(asked('/tracks/1')[0].json.tags.genre, 'Ska');
});

test('a refused edit keeps the window open', async () => {
  net.routes['/api/tracks/1'] = { httpStatus: 400, body: { detail: 'Please fill in: album' } };
  editSong(song('1'));
  await until(() => $('.dialog'));
  fire($('.dialog'), 'submit');
  await until(() => $('.toast'));
  assert.ok($('.backdrop'));
});

// ---------------------------------------------------------------- background colours
const px = (...colours) => colours.flatMap(([r, g, b, a = 255]) => [r, g, b, a]);

test('the palette takes up to three clearly different colours, strongest first', () => {
  const red = [200, 20, 20]; const blue = [20, 20, 200]; const green = [20, 200, 20]; const yellow = [220, 220, 20];
  const got = palette(px(red, red, red, blue, blue, green, green, yellow));
  assert.equal(got.length, 3);
  assert.equal(got[0], 'rgb(200, 20, 20)');
});

test('black, transparent and near-identical pixels add nothing', () => {
  assert.deepEqual(palette(px([0, 0, 0], [40, 10, 10], [200, 20, 20, 0])), []);
  assert.deepEqual(palette([]), []);
  assert.equal(palette(px([200, 20, 20], [185, 40, 40])).length, 1);
});

test('the background takes the art\'s colours and drops them without art', async () => {
  globalThis.pixels = px([200, 20, 20]);
  const bg = backdrop();
  bg.paint({ coverArt: 'al-1' });
  await tick(5);
  assert.equal(bg.el.style['--c1'], 'rgb(200, 20, 20)');
  assert.equal(bg.el.style['--c3'], 'rgb(200, 20, 20)');
  bg.paint({});
  assert.equal(bg.el.style['--c1'], undefined);
});

test('art that fails or arrives late changes nothing', async () => {
  globalThis.pixels = px([200, 20, 20]);
  const bg = backdrop();
  bg.paint({ coverArt: 'al-1' });
  bg.paint(null);
  await tick(5);
  assert.equal(bg.el.style['--c1'], undefined);
  bg.paint({ coverArt: 'broken' });
  await tick(5);
  assert.equal(bg.el.style['--c1'], undefined);
});
