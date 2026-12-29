// Formatting, title case, sorting, DOM helpers, dialogs, menus, toasts and the server calls.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, reset, fire, tick, net, ok, Ev } from './dom.mjs';

const ui = await load('ui.js');
const sort = await load('sort.js');
const { titleCase } = await load('titlecase.js');
const api = await load('api.js');
beforeEach(() => reset());
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

test('times', () => {
  for (const [sec, want] of [[0, '0:00'], [9.9, '0:09'], [75, '1:15'], [3600, '1:00:00'], [3725, '1:02:05'], [-4, '0:00'], [NaN, '0:00'], [undefined, '0:00']]) {
    assert.equal(ui.fmtTime(sec), want);
  }
});

test('durations, sizes, plurals and dates', () => {
  assert.equal(ui.fmtDuration(59), '1 min');
  assert.equal(ui.fmtDuration(3660), '1 h 1 min');
  assert.equal(ui.fmtSize(0), '0 B');
  assert.equal(ui.fmtSize(512), '512 B');
  assert.equal(ui.fmtSize(1536), '1.5 KB');
  assert.equal(ui.fmtSize(5 * 1024 ** 2), '5.0 MB');
  assert.equal(ui.plural(1, 'song'), '1 song');
  assert.equal(ui.plural(0, 'song'), '0 songs');
  assert.equal(ui.plural(2, 'person', 'people'), '2 people');
  assert.equal(ui.fmtDate(''), '');
  assert.match(ui.fmtDate(86400 * 365), /1971/);
});

test('text is never turned into HTML', () => {
  const el = ui.h('div', { title: '<b>' }, '<img src=x onerror=alert(1)>', ['a', [1]], null, false);
  assert.equal(el.children.length, 0);
  assert.equal(el.textContent, '<img src=x onerror=alert(1)>a1');
  assert.equal(el.getAttribute('title'), '<b>');
});

test('h() sets classes, data, listeners and skips empty attributes', () => {
  let clicked = 0;
  const el = ui.h('button', { class: 'a b', dataset: { id: '7' }, onclick: () => clicked++, hidden: false, disabled: true, x: null });
  el.disabled = false;
  el.click();
  assert.equal(clicked, 1);
  assert.equal(el.dataset.id, '7');
  assert.equal(el.hasAttribute('hidden') || el.hasAttribute('x'), false);
});

test('an icon is only swapped when it changes', () => {
  const btn = ui.iconBtn('play', 'Play', () => {});
  const first = btn.firstElementChild;
  ui.swapIcon(btn, 'play');
  assert.equal(btn.firstElementChild, first);
  ui.swapIcon(btn, 'pause');
  assert.equal(btn.firstElementChild.dataset.icon, 'pause');
});

test('a toast shows on the page and goes away', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  ui.toast('Saved');
  assert.equal($('body > .toasts').textContent, 'Saved');
  t.mock.timers.tick(2600);
  assert.equal($$('.toast').length, 0);
});

test('an error toast stays longer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  ui.showError(new Error('Nope'));
  t.mock.timers.tick(4000);
  assert.equal($$('.toast.bad').length, 1);
});

test('being logged out shows no error', () => {
  ui.showError({ status: 401, message: 'x' });
  assert.equal($$('.toast').length, 0);
});

test('while a full-screen window is open, toasts go inside it and come back after', () => {
  const screen = ui.h('dialog');
  document.body.append(screen);
  screen.showModal();
  ui.toast('over the player');
  assert.match(screen.textContent, /over the player/);
  screen.close();
  screen.remove();
  ui.toast('back');
  assert.equal($('body > .toasts').contains($$('.toast').at(-1)), true);
});

test('confirm: the confirm button says yes', async () => {
  const answer = ui.confirmDialog('Delete?', 'Sure?', 'Delete', true);
  fire($('form.dialog'), 'submit');
  assert.equal(await answer, true);
  assert.equal($('.backdrop'), null);
});

test('confirm: Cancel, Escape and a click outside say no', async () => {
  for (const dismiss of [() => $$('.actions button')[0].click(), () => fire(document.body, 'keydown', { key: 'Escape' }),
    () => fire($('.backdrop'), 'mousedown')]) {
    const answer = ui.confirmDialog('T', 'x');
    dismiss();
    assert.equal(await answer, false);
    assert.equal($('.backdrop'), null);
  }
});

test('prompt: returns the trimmed text, and stays open when empty', async () => {
  const answer = ui.promptDialog('Rename', 'Name', ' old ');
  const input = $('form input');
  input.value = '   ';
  fire($('form'), 'submit');
  await tick();
  assert.ok($('.backdrop'));
  input.value = ' new ';
  fire($('form'), 'submit');
  assert.equal(await answer, 'new');
});

test('a dialog action runs once even if the form is submitted twice', async () => {
  let runs = 0;
  const done = ui.dialog('T', ui.h('p'), [{ label: 'Go', submit: true, value: 'ok', action: async () => { runs++; await tick(10); } }]);
  fire($('form'), 'submit');
  fire($('form'), 'submit');
  assert.equal(await done, 'ok');
  assert.equal(runs, 1);
});

test('a menu lists its items, runs one and closes', () => {
  let ran = '';
  const anchor = ui.h('button');
  document.body.append(anchor);
  ui.showMenu(anchor, [{ label: 'A', action: () => { ran = 'A'; } }, null, 'sep', { node: ui.h('span', { class: 'extra' }) }]);
  assert.equal($$('.menu button').length, 1);
  assert.ok($('.menu hr') && $('.menu .extra'));
  $('.menu button').click();
  assert.equal(ran, 'A');
  assert.equal($('.menu'), null);
});

test('a menu stays inside the window', () => {
  const anchor = ui.h('button');
  anchor.rect = { right: 5000, bottom: 5000 };
  ui.showMenu(anchor, [{ label: 'A', action() {} }]);
  assert.equal($('.menu').style.left, '1092px');
  assert.ok(parseInt($('.menu').style.top, 10) < 5000);
});

test('Escape, an outside click and a second menu close the first one', () => {
  const anchor = ui.h('button');
  const open = () => ui.showMenu(anchor, [{ label: 'A', action() {} }]);
  open(); open();
  assert.equal($$('.menu').length, 1);
  fire(document.body, 'keydown', { key: 'Escape' });
  assert.equal($('.menu'), null);
  open();
  fire($('.menu button'), 'mousedown');
  assert.ok($('.menu'));
  fire(document.body, 'mousedown');
  assert.equal($('.menu'), null);
});

test('range fill', () => {
  const input = ui.h('input', { type: 'range' });
  Object.assign(input, { min: '0', max: '200', value: '50' });
  ui.paintRange(input);
  assert.equal(input.style['--pct'], '25%');
  input.max = '0';
  ui.paintRange(input);
  assert.equal(input.style['--pct'], '0%');
});

test('copying works without the clipboard API', async () => {
  assert.equal(await ui.copyText('key'), true);
  assert.equal($('textarea'), null);
});

test('discs for albums, pictures for artists and folders', () => {
  assert.ok(ui.cover('al-1').classList.contains('disc'));
  assert.ok(ui.cover(undefined, 80).querySelector('.generic'));
  const artist = ui.cover('ar-1', 300, { round: true, fallback: 'artist' });
  assert.match(artist.querySelector('.ph-img').src, /artist-ph/);
  artist.querySelector('img[loading]').dispatchEvent(new Ev('error'));
  assert.ok(artist.querySelector('.ph-img'));
  assert.equal(artist.querySelectorAll('img').length, 1);
});

for (const [raw, want] of [
  ['the sound of silence', 'The Sound of Silence'], ['  too   many   spaces ', 'Too Many Spaces'], ['ALL CAPS SONG', 'All Caps Song'],
  ['pjesma o ljubavi i sreći', 'Pjesma o Ljubavi i Sreći'], ['you and i', 'You and I'], ['AC/DC live at McCartney', 'AC/DC Live at McCartney'],
  ['intro (the beginning)', 'Intro (The Beginning)'], ['one: the return', 'One: The Return'], ['song - the remix', 'Song - The Remix'],
  ['what are you waiting for', 'What Are You Waiting For'], ['ein lied für dich', 'Ein Lied für Dich'], ['', ''],
]) {
  test(`title case: "${raw}"`, () => assert.equal(titleCase(raw), want));
}

const songs = [
  { title: 'b', year: 2000, duration: 10, playCount: 1 }, { title: 'A', duration: 30 },
  { title: 'c10', year: 1990, duration: 20, playCount: 5 }, { title: 'c2', year: 2000, duration: 5 },
];
const field = (k) => sort.SONG_FIELDS.find((f) => f[0] === k);
const titles = (list) => list.map((s) => s.title);

test('sorting text ignores case and reads numbers as numbers', () => {
  assert.deepEqual(titles(sort.sortItems(songs, field('title'), 'asc')), ['A', 'b', 'c2', 'c10']);
  assert.deepEqual(titles(sort.sortItems(songs, field('title'), 'desc')), ['c10', 'c2', 'b', 'A']);
});

test('missing values go last both ways and ties keep their order', () => {
  assert.deepEqual(titles(sort.sortItems(songs, field('year'), 'desc')), ['b', 'c2', 'c10', 'A']);
  assert.deepEqual(titles(sort.sortItems(songs, field('year'), 'asc')), ['c10', 'b', 'c2', 'A']);
});

test('sorting never changes the list it was given', () => {
  const before = titles(songs);
  const out = sort.sortItems(songs, undefined, 'asc');
  assert.notEqual(out, songs);
  sort.sortItems(songs, field('duration'), 'desc');
  assert.deepEqual(titles(songs), before);
});

test('every field can sort every way, with and without data', () => {
  for (const fields of [sort.SONG_FIELDS, sort.ALBUM_FIELDS, sort.ARTIST_FIELDS]) {
    for (const f of fields) {
      for (const dir of ['asc', 'desc']) assert.equal(sort.sortItems([{}, { name: 'x', title: 'y' }], f, dir).length, 2);
      if (f[4]) for (const s of [{}, { suffix: 'mp3', bitRate: 1, size: 1, year: 1, track: 1, userRating: 2, created: 1, played: 1, genre: 'g' }]) f[4](s);
    }
  }
});

test('a column name cycles: descending, ascending, off', () => {
  assert.deepEqual(sort.nextSort('', '', 'title'), ['title', 'desc']);
  assert.deepEqual(sort.nextSort('title', 'desc', 'title'), ['title', 'asc']);
  assert.deepEqual(sort.nextSort('title', 'asc', 'title'), ['', '']);
  assert.deepEqual(sort.nextSort('title', 'asc', 'album'), ['album', 'desc']);
});

test('search ignores case, accents and word order', () => {
  assert.equal(sort.matches('colic dorde', 'Đorđe Čolić'), true);
  assert.equal(sort.matches('strasse', 'Straße'), true);
  assert.equal(sort.matches('', 'x'), true);
  assert.equal(sort.matches('two words', 'two', 'words'), true);
  assert.equal(sort.matches('zz', 'x', undefined, null), false);
});

test('the sort menu starts each field its natural way and locks the arrow when unsorted', () => {
  let got;
  const box = sort.sortControl([['', 'Own', 'asc'], ...sort.SONG_FIELDS], '', 'asc', (k, d) => { got = [k, d]; });
  const select = box.querySelector('select');
  const arrow = box.querySelector('button');
  assert.equal(arrow.disabled, true);
  select.value = 'year';
  fire(select, 'change');
  assert.deepEqual(got, ['year', 'desc']);
  arrow.click();
  assert.deepEqual(got, ['year', 'asc']);
});

test('a loaded list remembers its sort; Random draws new numbers on every click only', (t) => {
  let shown;
  const make = () => sort.sortedList(sort.SONG_FIELDS, 'Own', songs, (list, s) => { shown = { list, s }; return ui.h('div'); }, 'x');
  make();
  assert.deepEqual(titles(shown.list), titles(songs));
  shown.s.table.set('title', 'asc');
  make();
  assert.deepEqual(titles(shown.list), ['A', 'b', 'c2', 'c10']);
  const random = t.mock.method(Math, 'random');
  shown.s.table.set('random', 'asc');
  assert.equal(random.mock.callCount(), 4);
  assert.deepEqual(titles(shown.list).sort(), titles(songs).sort());
  assert.deepEqual(titles(shown.s.apply(songs)), titles(shown.list), 'same order until clicked again');
  shown.s.table.set('random', 'asc');
  assert.equal(random.mock.callCount(), 8);
  assert.equal(localStorage.getItem('zvuk.sort.x'), '');
});

test('a damaged remembered sort is ignored', () => {
  localStorage.setItem('zvuk.sort.y', 'nonsense:sideways');
  const s = sort.sorter(sort.SONG_FIELDS, 'Own', () => {}, 'y');
  assert.equal(s.key, '');
  assert.deepEqual(titles(s.apply(songs)), titles(songs));
});

test('a column header shows the arrow and reports the next step', () => {
  let got;
  const th = sort.sortTh({ key: 'title', dir: 'desc', set: (...a) => { got = a; } }, {}, ['title', 'Title'], ['artist', 'Artist']);
  assert.equal(th.getAttribute('aria-sort'), 'descending');
  assert.equal(th.querySelector('.on svg').dataset.icon, 'down');
  th.querySelector('.on').click();
  assert.deepEqual(got, ['title', 'asc']);
  assert.equal(sort.sortTh(null, {}, ['title', 'Title']).textContent, 'Title');
});

test('Subsonic calls send the web header, repeat list values and skip empty ones', async () => {
  await api.sub('x', { id: [1, 2], name: undefined, b: null, q: 0 });
  const call = net.calls[0];
  assert.deepEqual([call.method, call.path], ['POST', '/rest/x']);
  assert.deepEqual(call.form.getAll('id'), ['1', '2']);
  assert.equal(call.form.has('name') || call.form.has('b'), false);
  assert.equal(call.form.get('q'), '0');
  assert.equal(call.headers['X-Zvuk-Client'], 'web');
});

test('Subsonic errors become ApiError; only a lost login logs out', async () => {
  let out = 0;
  window.addEventListener('zvuk:logout', () => out++);
  const failed = (code, message) => ({ 'subsonic-response': { status: 'failed', error: { code, message } } });
  net.routes['/rest/x'] = failed(70, 'Song not found');
  await assert.rejects(api.sub('x'), { message: 'Song not found', code: 70 });
  net.routes['/rest/x'] = failed(10, "Required parameter is missing: id");
  await assert.rejects(api.sub('x'), { code: 10 });
  assert.equal(out, 0);
  net.routes['/rest/x'] = failed(10, 'Required parameter is missing: u');
  await assert.rejects(api.sub('x'), { status: 401 });
  assert.equal(out, 1);
  net.routes['/rest/x'] = { notJson: true, httpStatus: 502 };
  await assert.rejects(api.sub('x'), { message: 'Server error (502)' });
  net.routes['/rest/x'] = new Error('offline');
  await assert.rejects(api.sub('x'), { message: 'Cannot reach the server' });
});

test('web API calls report the server\'s words and log out on 401', async () => {
  let out = 0;
  window.addEventListener('zvuk:logout', () => out++);
  await api.api('/x', { method: 'POST', json: { a: 1 } });
  assert.deepEqual(net.calls[0].json, { a: 1 });
  net.routes['/api/x'] = { httpStatus: 400, body: { detail: 'Too short' } };
  await assert.rejects(api.api('/x'), { message: 'Too short', status: 400 });
  net.routes['/api/x'] = { httpStatus: 422, body: { detail: [{}] } };
  await assert.rejects(api.api('/x'), { message: 'Invalid request' });
  net.routes['/api/x'] = { httpStatus: 500, body: {} };
  await assert.rejects(api.api('/x'), { message: 'Error 500' });
  net.routes['/api/x'] = { httpStatus: 401, body: {} };
  await assert.rejects(api.api('/x'));
  net.routes['/api/login'] = { httpStatus: 401, body: { detail: 'Wrong password' } };
  await assert.rejects(api.api('/login'), { message: 'Wrong password' });
  assert.equal(out, 1);
});

test('addresses encode ids; single values become lists', () => {
  assert.equal(api.coverUrl('a b&c', 40), '/rest/getCoverArt?id=a%20b%26c&size=40');
  assert.equal(api.coverUrl(''), '');
  assert.equal(api.downloadUrl('a/b'), '/rest/download?id=a%2Fb');
  assert.deepEqual([api.list(), api.list(1), api.list([2])], [[], [1], [2]]);
});
