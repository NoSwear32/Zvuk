// Uploading, the review queue, users, suggestions, library status and settings.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, reset, fire, tick, until, net, FakeAudio } from './dom.mjs';

const A = await load('admin.js');
const c = await load('components.js');
const { Player } = await load('player.js');

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const text = () => document.body.textContent;
const calls = (path, method) => net.calls.filter((x) => x.path === `/api${path}` && (!method || x.method === method));
const button = (label, root = document.body) => root.querySelectorAll('button').find((b) => b.textContent === label || b.title === label);
const show = (el) => { document.body.append(el); return el; };
const q = (s = '') => new URLSearchParams(s);
const bad = (detail) => ({ httpStatus: 400, body: { detail } });
const submit = () => fire($$('.backdrop form').at(-1), 'submit');

let again;
const real = globalThis.setInterval;
beforeEach(() => {
  reset();
  globalThis.setInterval = (fn, ms) => { const t = real(fn, ms); t.unref(); return t; };
  c.app.player = new Player({ id: 1 });
  c.app.me = { id: 1, isAdmin: true, uploadMaxMb: 1, username: 'me', name: 'Me', version: '1', transcoding: true };
  c.app.refreshBadges = () => {};
  again = 0;
  window.addEventListener('hashchange', () => again++);
});

// ---------------------------------------------------------------- upload
const file = (name, size = 10) => ({ name, size });
const drop = (...files) => fire($('.dropzone'), 'drop', { dataTransfer: { files } });
const messages = () => $$('.up-item .msg').map((m) => m.textContent);

test('dropped files upload one after another with the same batch', async () => {
  net.routes['/api/uploads'] = { uploads: [{}], errors: [] };
  show(await A.upload());
  drop(file('a.mp3'), file('b.mp3'));
  await until(() => messages().every((m) => m === '1 song waiting for review'));
  const [a, b] = calls('/uploads', 'PUT');
  assert.deepEqual([a.query.get('name'), b.query.get('name')], ['a.mp3', 'b.mp3']);
  assert.equal(a.query.get('batch'), b.query.get('batch'));
  assert.equal(a.headers['X-Zvuk-Client'], 'web');
});

test('a file over the limit is refused without sending', async () => {
  show(await A.upload());
  drop(file('big.wav', 2 * 1024 * 1024));
  assert.match(messages()[0], /Too large \(2\.0 MB\)\. The limit is 1 MB/);
  assert.equal(net.calls.length, 0);
});

test('a refused upload says why and the next one still goes', async () => {
  net.routes['/api/uploads'] = (call) => (call.query.get('name') === 'a.mp3' ? bad('Not audio') : { uploads: [], errors: ['x: bad'] });
  show(await A.upload());
  drop(file('a.mp3'), file('b.zip'));
  await until(() => messages().includes('Nothing added · x: bad'));
  assert.ok(messages().includes('Not audio'));
});

test('the drop zone opens the file picker and takes its files', async () => {
  show(await A.upload());
  const input = $('input[type=file]');
  let opened = 0;
  input.addEventListener('click', () => opened++);
  fire($('.dropzone'), 'keydown', { key: 'Enter' });
  input.picked = [file('c.mp3')];
  fire(input, 'change');
  await until(() => calls('/uploads').length === 1);
  assert.equal(opened, 1);
});

const upload = (id, extra = {}) => ({ id, originalName: `${id}.mp3`, userId: 2, user: 'ana', batch: 'b', created: 1, suffix: 'mp3', size: 10,
  duration: 60, bitrate: 128, tags: { title: `T${id}`, artist: 'A', album: 'B' }, target: `A/B/T${id}.mp3`, stage: 'awaiting',
  state: 'awaiting', status: 'pending', guessed: [], duplicates: [], artistMatches: [], ...extra });

test('my uploads can be withdrawn while pending only', async () => {
  net.routes['/api/uploads'] = [upload('1'), upload('2', { status: 'approved', state: 'accepted', finalPath: 'A/B/x.mp3' })];
  show(await A.myUploads());
  assert.equal($$('tbody button').length, 1);
  button('Withdraw').click();
  submit();
  await until(() => $$('tbody tr').length === 1);
  assert.equal(calls('/uploads/1', 'DELETE').length, 1);
});

test('no uploads yet', async () => {
  net.routes['/api/uploads'] = [];
  show(await A.myUploads());
  assert.match(text(), /not uploaded anything/);
});

// ---------------------------------------------------------------- review
const reviewPage = async (...uploads) => {
  net.routes['/api/uploads'] = uploads;
  net.routes['/api/users'] = { users: [{ id: 2, name: 'Ana', username: 'ana' }] };
  return show(await A.review([], q()));
};
const card = (i = 0) => $$('.review-item')[i];
const titleInput = (i = 0) => card(i).querySelector('input[aria-label="Title"]');

test('accepting sends the edited tags and who asked for the song', async () => {
  net.routes['/api/uploads/1/approve'] = { finalPath: 'A/B/New.mp3' };
  await reviewPage(upload('1'));
  titleInput().value = 'New';
  button('Accept', card()).click();
  await until(() => !card());
  const sentBody = calls('/uploads/1/approve')[0].json;
  assert.deepEqual([sentBody.tags.title, sentBody.requester], ['New', 2]);
  assert.match(text(), /Nothing left to review/);
  assert.match($('.page-head .sub').textContent, /0 files waiting/);
});

test('an uploader who was deleted stays unchosen', async () => {
  net.routes['/api/uploads/1/approve'] = { finalPath: 'x' };
  await reviewPage(upload('1', { userId: 99, user: 'gone' }));
  assert.match(card().textContent, /gone \(account deleted\)/);
  button('Accept', card()).click();
  await until(() => !card());
  assert.equal(calls('/uploads/1/approve')[0].json.requester, null);
});

test('typing is saved by itself, once', async () => {
  net.routes['/api/uploads/1'] = upload('1', { target: 'A/B/Z.mp3' });
  await reviewPage(upload('1'));
  for (const v of ['Z', 'Zz']) { titleInput().value = v; fire(titleInput(), 'input'); }
  await until(() => /Saved/.test(card().textContent), 3000);
  assert.equal(calls('/uploads/1', 'PATCH').length, 1);
  assert.equal(card().querySelector('.review-target').textContent, '→ A/B/Z.mp3');
});

test('accepting right after typing does not save over an accepted file', async () => {
  net.routes['/api/uploads/1/approve'] = async () => { await tick(900); return { finalPath: 'x' }; };
  await reviewPage(upload('1'));
  fire(titleInput(), 'input');
  button('Accept', card()).click();
  await until(() => !card(), 3000);
  assert.equal(calls('/uploads/1', 'PATCH').length, 0);
  assert.equal($$('.toast.bad').length, 0);
});

test('a refused accept keeps the card and saves what was typed', async () => {
  net.routes['/api/uploads/1/approve'] = bad('Please fill in: album');
  net.routes['/api/uploads/1'] = upload('1');
  await reviewPage(upload('1'));
  button('Accept', card()).click();
  await until(() => calls('/uploads/1', 'PATCH').length);
  assert.ok(card());
  assert.equal($('.toast.bad').textContent, 'Please fill in: album');
  assert.equal(card().classList.contains('busy'), false);
});

test('rejecting asks for a reason', async () => {
  await reviewPage(upload('1'));
  button('Reject', card()).click();
  await until(() => $('.backdrop'));
  $('.backdrop input').value = ' too quiet ';
  submit();
  await until(() => !card());
  assert.equal(calls('/uploads/1/reject')[0].json.note, 'too quiet');
});

test('selected files are accepted together', async () => {
  net.routes['/api/uploads/1/approve'] = { finalPath: 'x' };
  net.routes['/api/uploads/2/approve'] = { finalPath: 'y' };
  await reviewPage(upload('1'), upload('2'), upload('3', { batch: 'c' }));
  assert.equal($$('.review-batch').length, 2);
  assert.equal(button('Accept selected').disabled, true);
  button('Select these').click();
  assert.match(text(), /2 selected/);
  button('Accept selected').click();
  submit();
  await until(() => $$('.review-item').length === 1);
  assert.equal($$('.review-batch').length, 1);
});

test('one field can be set for all selected', async () => {
  net.routes['/api/uploads/1'] = upload('1');
  net.routes['/api/uploads/2'] = upload('2');
  await reviewPage(upload('1'), upload('2'));
  const all = $('input[aria-label="Select all"]');
  all.checked = true;
  fire(all, 'change');
  button('Set field…').click();
  await until(() => $('.backdrop'));
  $('.backdrop input').value = 'Together';
  submit();
  await until(() => calls('/uploads/1', 'PATCH').length && calls('/uploads/2', 'PATCH').length, 3000);
  assert.equal(calls('/uploads/2', 'PATCH')[0].json.tags.album, 'Together');
});

test('guessed fields are marked, and "Fill from file name" leaves real tags alone', async () => {
  net.routes['/api/uploads/1'] = upload('1');
  await reviewPage(upload('1', { tags: { title: 'Real', artist: '', album: '' }, guessed: ['album'], nameGuess: { title: 'Guess', artist: 'G' } }));
  assert.ok(card().querySelector('.guessed'));
  button('Fill from file name', card()).click();
  await until(() => calls('/uploads/1', 'PATCH').length);
  assert.equal(titleInput().value, 'Real');
  assert.equal(card().querySelector('input[aria-label="Artist"]').value, 'G');
});

test('a likely duplicate is warned about', async () => {
  await reviewPage(upload('1', { duplicates: [{ path: 'A/x.mp3', suffix: 'mp3', bitrate: 320 }] }));
  assert.match(card().querySelector('.warnbox').textContent, /A\/x\.mp3 \(mp3, 320 kbps\)/);
});

test('Check says whether Zvuk already has the song', async () => {
  await reviewPage(upload('1'));
  for (const [answer, message] of [[{ full: true, artists: [] }, /already in the Zvuk/], [{ artists: ['B'] }, /this title: B/], [{ artists: [] }, /No song with this title/]]) {
    net.routes['/api/uploads/check'] = answer;
    button('Check', card()).click();
    await until(() => message.test(card().textContent));
  }
});

test('an online match fills the form and clears a stale album artist and track', async () => {
  net.routes['/api/uploads/1/lookup'] = { matches: [{ artist: 'R', title: 'S', album: 'New', albumartist: 'R', year: 2000 }] };
  net.routes['/api/uploads/1'] = upload('1');
  await reviewPage(upload('1', { tags: { title: 't', artist: 'a', album: 'Old', track: 9, albumartist: 'Junk' } }));
  button('Search online', card()).click();
  await until(() => card().querySelector('.review-online button'));
  card().querySelector('.review-online button').click();
  await until(() => calls('/uploads/1', 'PATCH').length);
  const t = calls('/uploads/1', 'PATCH')[0].json.tags;
  assert.deepEqual([t.album, t.albumartist, t.track, t.year], ['New', 'R', '', '2000']);
});

test('no online match, and a failing lookup', async () => {
  net.routes['/api/uploads/1/lookup'] = { matches: [] };
  await reviewPage(upload('1'));
  button('Search online', card()).click();
  await until(() => /No match found/.test(card().textContent));
  net.routes['/api/uploads/1/lookup'] = bad('offline');
  button('Search online', card()).click();
  await until(() => $('.toast'));
  assert.equal(button('Search online', card()).disabled, false);
});

test('Listen plays one file at a time and pauses the music', async () => {
  await reviewPage(upload('1'), upload('2'));
  c.app.player.playList([{ id: 's', title: 's' }]);
  const preview = FakeAudio.all.at(-1);
  button('Listen', card(0)).click();
  assert.equal(c.app.player.playing, false);
  assert.equal(preview.src, '/api/uploads/1/audio');
  button('Listen', card(1)).click();
  assert.equal(preview.src, '/api/uploads/2/audio');
  assert.equal(button('Stop', card(0)), undefined);
  button('Stop', card(1)).click();
  assert.equal(preview.paused, true);
});

test('the status can be changed, and goes back if refused', async () => {
  await reviewPage(upload('1'));
  const sel = card().querySelector('.st-select');
  sel.value = 'working';
  fire(sel, 'change');
  await until(() => $('.toast'));
  assert.equal(calls('/uploads/1/stage')[0].json.stage, 'working');
  net.routes['/api/uploads/1/stage'] = bad('no');
  sel.value = 'checking';
  fire(sel, 'change');
  await until(() => sel.value === 'working');
});

test('cover: replace and remove', async () => {
  net.routes['/api/uploads/1'] = upload('1');
  await reviewPage(upload('1', { hasCover: true }));
  const input = card().querySelector('input[type=file]');
  input.picked = [{ type: 'image/png' }];
  fire(input, 'change');
  await until(() => calls('/uploads/1/cover', 'PUT').length);
  button('Remove art', card()).click();
  await until(() => calls('/uploads/1/cover', 'DELETE').length);
  await tick();
  assert.ok(button('Remove art', card()).classList.contains('hidden'));
});

test('review history, sortable by its columns', async () => {
  net.routes['/api/uploads'] = [upload('1', { state: 'rejected', note: 'dup', reviewedAt: 2 }), upload('2', { state: 'accepted', reviewedAt: 3 })];
  show(await A.review([], q('tab=history')));
  assert.equal($$('tbody tr').length, 2);
  $$('.th-sort').find((b) => b.textContent === 'File').click();
  assert.match($$('tbody tr')[0].textContent, /2\.mp3/);
  reset();
  net.routes['/api/uploads'] = [];
  show(await A.review([], q('tab=history')));
  assert.match(text(), /No reviewed uploads/);
});

// ---------------------------------------------------------------- users
const user = (id, extra = {}) => ({ id, username: `u${id}`, name: `N${id}`, created: id, canDownload: true, ...extra });
const usersPage = async (rows = [user(1, { isAdmin: true }), user(2)], invites = []) => {
  net.routes['/api/users'] = { users: rows, invites };
  return show(await A.users());
};
const row = (i) => $$('tbody tr')[i];

test('your own account cannot be locked, keyed or deleted', async () => {
  await usersPage();
  assert.deepEqual(row(0).querySelectorAll('button').map((b) => b.title), ['Log out everywhere', 'Edit name and rights']);
  assert.equal(row(1).querySelectorAll('button').length, 5);
  button('Edit name and rights', row(0)).click();
  assert.equal($$('.backdrop input[type=checkbox]')[3].disabled, true);
});

test('locking asks first; unlocking does not', async () => {
  await usersPage([user(1), user(2), user(3, { locked: true })]);
  button('Lock', row(1)).click();
  submit();
  await until(() => again);
  assert.deepEqual(calls('/users/2', 'PATCH')[0].json, { locked: true });
  button('Unlock', row(2)).click();
  await until(() => calls('/users/3', 'PATCH').length);
  assert.equal($('.backdrop'), null);
});

test('deleting and logging out ask first', async () => {
  await usersPage();
  for (const [label, path, method] of [['Delete', '/users/2', 'DELETE'], ['Log out everywhere', '/users/2/logout', 'POST']]) {
    button(label, row(1)).click();
    $$('.backdrop .actions button')[0].click();
    await tick();
    assert.equal(calls(path, method).length, 0, label);
    button(label, row(1)).click();
    submit();
    await until(() => calls(path, method).length);
  }
});

test('a temporary password is shown once', async () => {
  net.routes['/api/users/2/temp-password'] = { password: 'abcd-efgh-jkmn' };
  await usersPage();
  button('Create temporary password', row(1)).click();
  submit();
  await until(() => $('.secret-box'));
  assert.equal($('.secret-box input').value, 'abcd-efgh-jkmn');
});

test('a new account sends rights and expiry, then shows the key', async () => {
  net.routes['/api/invites'] = { name: 'Amra', key: 'K'.repeat(40) };
  await usersPage();
  button('New account').click();
  $('.backdrop input').value = ' Amra ';
  $$('.backdrop input[type=checkbox]')[0].checked = true;
  submit();
  await until(() => $('.secret-box'));
  assert.deepEqual(calls('/invites')[0].json, { name: 'Amra', expiresDays: 7, canUpload: true, canSuggest: false, canDownload: true, isAdmin: false });
  assert.equal($('.secret-box input').value, 'K'.repeat(40));
});

test('invites can be renewed or cancelled', async () => {
  net.routes['/api/invites/5/key'] = { name: 'Inv', key: 'k', expires: 1 };
  await usersPage(undefined, [{ id: 5, name: 'Inv', expiresDays: 0, created: 1 }]);
  button('Make a new key', row(2)).click();
  assert.equal($('.backdrop select').value, '0');
  submit();
  await until(() => $('.secret-box'));
  assert.equal(calls('/invites/5/key')[0].json.expiresDays, 0);
  button('Done').click();
  button('Cancel invite', row(2)).click();
  submit();
  await until(() => calls('/invites/5', 'DELETE').length);
});

test('sorting users keeps invites at the bottom', async () => {
  await usersPage([user(1, { username: 'b' }), user(2, { username: 'a' })], [{ id: 9, name: 'Z', created: 1 }]);
  $$('.th-sort').find((b) => b.textContent === 'Username').click();
  $$('.th-sort').find((b) => b.textContent === 'Username').click();
  assert.deepEqual($$('tbody tr').map((r) => r.children[1].textContent), ['N2', 'N1', 'Z']);
});

// ---------------------------------------------------------------- suggestions
const sugg = (id, extra = {}) => ({ id, user: 'ana', title: `S${id}`, artist: '', status: 'awaiting', created: id, ...extra });

test('the admin can set the status; others only see it', async () => {
  net.routes['/api/suggestions'] = (call) => (call.method === 'GET' ? [sugg(1, { url: 'https://x.y' })] : {});
  show(await A.suggestions());
  assert.match(text(), /from ana/);
  assert.equal($('a.url').getAttribute('rel'), 'noopener noreferrer nofollow');
  const sel = $('.st-select');
  sel.value = 'accepted';
  fire(sel, 'change');
  await until(() => again);
  assert.deepEqual(calls('/suggestions/1', 'PATCH')[0].json, { status: 'accepted' });
  reset();
  c.app.me = { isAdmin: false };
  net.routes['/api/suggestions'] = [sugg(1)];
  show(await A.suggestions());
  assert.equal($('.st-select'), null);
  assert.equal($('.st').textContent, 'Awaiting Review');
});

test('a suggestion is sent from the + button', async () => {
  net.routes['/api/suggestions'] = [];
  show(await A.suggestions());
  assert.match(text(), /No suggestions yet/);
  button('Suggest music').click();
  $('.backdrop input').value = 'Wish';
  submit();
  await until(() => calls('/suggestions', 'POST').length);
  assert.equal(calls('/suggestions', 'POST')[0].json.title, 'Wish');
});

test('deleting a suggestion asks first', async () => {
  net.routes['/api/suggestions'] = [sugg(3)];
  show(await A.suggestions());
  button('Delete').click();
  submit();
  await until(() => calls('/suggestions/3', 'DELETE').length);
});

// ---------------------------------------------------------------- library and settings
const status = (extra) => ({ scanning: false, tracks: 6, albums: 4, artists: 3, genres: 4, duration: 7200, size: 1024, pendingUploads: 1, ...extra });

test('the library page shows totals and starts a scan', async () => {
  net.routes['/api/library'] = status({ lastScan: 1, lastSummary: { files: 6, added: 1, unreadable: 2 }, scanIntervalMin: 30 });
  show(await A.library());
  assert.match(text(), /every 30 minutes/);
  assert.match(text(), /6 files, 1 new, 0 changed, 0 removed, 2 with unreadable tags/);
  button('Full rescan').click();
  await until(() => calls('/library/scan').length);
  assert.equal(calls('/library/scan')[0].json.full, true);
});

test('while scanning the buttons are off, and errors show', async () => {
  net.routes['/api/library'] = status({ scanning: true, count: 3, lastError: 'Disk gone' });
  show(await A.library());
  assert.equal(button('Scanning…').disabled, true);
  assert.match(text(), /3 files checked so far/);
  assert.match(text(), /Disk gone/);
});

const passwords = (...values) => {
  $$('input[type=password]').forEach((input, i) => { input.value = values[i]; });
  fire($('form'), 'submit');
};

test('changing the password checks the repeat first', async () => {
  show(await A.settings());
  passwords('old', 'newpassword', 'different');
  assert.equal($$('.toast.bad').at(-1).textContent, 'The new passwords do not match');
  assert.equal(net.calls.length, 0);
  passwords('old', 'newpassword', 'newpassword');
  await until(() => calls('/me/password').length);
  assert.deepEqual(calls('/me/password')[0].json, { current: 'old', new: 'newpassword' });
  await until(() => $$('input[type=password]')[0].value === '');
});

test('streaming quality is saved; it is off without ffmpeg', async () => {
  show(await A.settings());
  const sel = $('select');
  sel.value = 'mp3-128';
  fire(sel, 'change');
  assert.equal(c.app.player.quality, 'mp3-128');
  reset();
  c.app.me = { name: 'x', username: 'x', transcoding: false };
  show(await A.settings());
  assert.equal($('select').disabled, true);
});

test('log out reloads the page even if the server is gone', async () => {
  net.routes['/api/logout'] = new Error('gone');
  show(await A.settings());
  button('Log out').click();
  await until(() => location.reloads === 1);
});
