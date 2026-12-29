// The audio engine: queue, shuffle, repeat, seeking, scrobbling, media keys, saving and restoring.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load, reset, tick, net, ok, FakeAudio } from './dom.mjs';

const { Player } = await load('player.js');
const song = (id, extra = {}) => ({ id, title: `T${id}`, artist: 'A', album: 'Al', duration: 200, suffix: 'mp3',
  contentType: 'audio/mpeg', bitRate: 128, ...extra });
const ids = (p) => p.queue.map((s) => s.id);
const sent = (method) => net.calls.filter((c) => c.path === `/rest/${method}`);

let p;
let audio;
const make = (me = { id: 1, transcoding: false }) => { p = new Player(me); audio = p.audio; return p; };
const real = globalThis.setInterval;
beforeEach(() => {
  reset();
  globalThis.setInterval = (fn, ms) => { const t = real(fn, ms); t.unref(); return t; };
  make();
});
const five = () => [1, 2, 3, 4, 5].map((n) => song(String(n)));

test('playList plays from the chosen song', () => {
  p.playList(five(), 2);
  assert.equal(p.current.id, '3');
  assert.equal(audio.src, '/rest/stream?id=3&format=raw');
  assert.equal(p.playing, true);
});

test('playList ignores an empty list', () => {
  p.playList([]);
  assert.equal(p.current, null);
  assert.equal(audio.plays, 0);
});

test('playList takes one song that is not in an array', () => {
  p.playList(song('9'));
  assert.deepEqual(ids(p), ['9']);
});

test('playList keeps its own copy of the array', () => {
  const songs = five();
  p.playList(songs);
  songs.length = 0;
  assert.equal(p.queue.length, 5);
});

test('playList with shuffle keeps every song and starts on one of them', () => {
  p.playList(five(), 0, { shuffle: true });
  assert.equal(p.index, 0);
  assert.deepEqual(ids(p).sort(), ['1', '2', '3', '4', '5']);
  assert.equal(p.shuffle, true);
});

test('playList with shuffle already on starts with the clicked song', () => {
  p.setShuffleFlag(true);
  p.playList(five(), 3);
  assert.equal(p.current.id, '4');
});

test('changing the shuffle setting tells the player bar', () => {
  let painted = null;
  p.addEventListener('modes', () => { painted = p.shuffle; });
  p.playList(five(), 0, { shuffle: true });
  assert.equal(painted, true);
  p.playList(five(), 0, { shuffle: false });
  assert.equal(painted, false);
});

test('turning shuffle off restores the order and keeps the song', () => {
  p.playList(five(), 2);
  p.toggleShuffle();
  assert.equal(p.current.id, '3');
  assert.equal(p.index, 0);
  p.toggleShuffle();
  assert.deepEqual(ids(p), ['1', '2', '3', '4', '5']);
  assert.equal(p.current.id, '3');
});

test('toggleShuffle with nothing queued only flips the setting', () => {
  p.toggleShuffle();
  assert.equal(p.shuffle, true);
  assert.equal(localStorage.getItem('zvuk.shuffle'), '1');
});

test('playNext puts songs right after the current one', () => {
  p.playList(five(), 0);
  p.playNext([song('9'), song('8')]);
  assert.deepEqual(ids(p), ['1', '9', '8', '2', '3', '4', '5']);
});

test('playNext while shuffled is also next after unshuffling', () => {
  p.playList(five(), 2);
  p.toggleShuffle();
  p.playNext(song('9'));
  p.toggleShuffle();
  assert.deepEqual(ids(p), ['1', '2', '3', '9', '4', '5']);
});

test('enqueue adds to the end', () => {
  p.playList(five(), 0);
  p.enqueue([song('9')]);
  assert.equal(ids(p).at(-1), '9');
  assert.equal(p.current.id, '1');
});

test('playNext and enqueue start playing when nothing is queued', () => {
  p.playNext([song('1')]);
  assert.equal(p.current.id, '1');
  make();
  p.enqueue([song('2')]);
  assert.equal(p.current.id, '2');
});

test('the same song queued twice gets its own row', () => {
  const a = song('1');
  p.playList([a], 0);
  p.enqueue(song('2'));
  p.enqueue(a);
  p.jump(2);
  p.move(1, 0);
  assert.equal(p.index, 2, 'still on the second copy');
});

test('one batch holding the same song twice is also two rows', () => {
  const a = song('1');
  p.playList([song('0')]);
  p.enqueue([a, a]);
  assert.notEqual(p.queue[1], p.queue[2]);
});

test('duplicates survive shuffle on and off', () => {
  const a = song('1');
  p.playList([a, song('2')], 0);
  p.playNext(a);
  p.jump(1);
  p.toggleShuffle();
  assert.equal(p.index, 0);
  p.toggleShuffle();
  assert.equal(p.index, 1);
});

test('removing an earlier song keeps the current one', () => {
  p.playList(five(), 3);
  p.removeAt(0);
  assert.equal(p.current.id, '4');
  assert.equal(p.index, 2);
});

test('removing a later song changes nothing else', () => {
  p.playList(five(), 1);
  p.removeAt(4);
  assert.equal(p.current.id, '2');
  assert.equal(audio.plays, 1);
});

test('removing the current song plays the one that took its place', () => {
  p.playList(five(), 1);
  p.removeAt(1);
  assert.equal(p.current.id, '3');
  assert.equal(p.playing, true);
});

test('removing the current song while paused stays paused', () => {
  p.playList(five(), 1);
  audio.pause();
  p.removeAt(1);
  assert.equal(p.playing, false);
});

test('removing the only song stops the player', () => {
  p.playList([song('1')]);
  p.removeAt(0);
  assert.equal(p.current, null);
  assert.equal(audio.src, '');
});

test('removeAt outside the queue does nothing', () => {
  p.playList(five());
  p.removeAt(-1);
  p.removeAt(5);
  assert.equal(p.queue.length, 5);
});

test('a removed song does not come back when shuffle is turned off', () => {
  p.playList(five(), 0);
  p.toggleShuffle();
  const gone = p.queue[1].id;
  p.removeAt(1);
  p.toggleShuffle();
  assert.equal(ids(p).includes(gone), false);
});

test('move reorders and keeps the current song current', () => {
  p.playList(five(), 2);
  p.move(0, 4);
  assert.deepEqual(ids(p), ['2', '3', '4', '5', '1']);
  assert.equal(p.current.id, '3');
});

test('move clamps the target and ignores a bad source', () => {
  p.playList(five(), 0);
  p.move(0, 99);
  assert.equal(ids(p).at(-1), '1');
  p.move(9, 0);
  assert.equal(p.queue.length, 5);
});

test('toEnd sends a later song to the last place', () => {
  p.playList(five(), 0);
  p.toEnd(1);
  assert.deepEqual(ids(p), ['1', '3', '4', '5', '2']);
});

test('toEnd on the current song starts the next one', () => {
  p.playList(five(), 1);
  p.toEnd(1);
  assert.equal(p.current.id, '3');
  assert.equal(ids(p).at(-1), '2');
  assert.equal(p.playing, true);
});

test('clearUpcoming keeps what was played and the current song', () => {
  p.playList(five(), 2);
  p.clearUpcoming();
  assert.deepEqual(ids(p), ['1', '2', '3']);
});

test('next and prev walk the queue', () => {
  p.playList(five(), 1);
  p.next();
  assert.equal(p.current.id, '3');
  p.prev();
  assert.equal(p.current.id, '2');
});

test('prev restarts a song that is more than three seconds in', () => {
  p.playList(five(), 1);
  audio.currentTime = 10;
  p.prev();
  assert.equal(p.current.id, '2');
  assert.equal(audio.currentTime, 0);
});

test('at the last song Next does nothing unless repeating', () => {
  p.playList(five(), 4);
  p.next();
  assert.equal(p.current.id, '5');
  p.repeat = 'all';
  p.next();
  assert.equal(p.current.id, '1');
});

test('prev from the first song wraps only with repeat all', () => {
  p.playList(five(), 0);
  p.prev();
  assert.equal(p.current.id, '1');
  p.repeat = 'all';
  p.prev();
  assert.equal(p.current.id, '5');
});

test('the end of the queue stops and rewinds', () => {
  p.playList(five(), 4);
  audio.ended = true;
  audio.emit('ended');
  assert.equal(p.current.id, '5');
  assert.equal(audio.currentTime, 0);
});

test('a finished song moves on, or repeats itself', () => {
  p.playList(five(), 0);
  audio.emit('ended');
  assert.equal(p.current.id, '2');
  p.repeat = 'one';
  audio.emit('ended');
  assert.equal(p.current.id, '2');
});

test('repeat cycles off, all, one and is remembered', () => {
  const seen = [1, 2, 3].map(() => { p.cycleRepeat(); return localStorage.getItem('zvuk.repeat'); });
  assert.deepEqual(seen, ['all', 'one', 'off']);
});

test('toggle pauses and resumes', () => {
  p.playList(five());
  p.toggle();
  assert.equal(p.playing, false);
  p.toggle();
  assert.equal(p.playing, true);
});

test('toggle with a queue but no current song starts the first', () => {
  p.queue = five();
  p.toggle();
  assert.equal(p.current.id, '1');
});

test('volume is clamped, remembered and unmutes', () => {
  audio.muted = true;
  p.setVolume(1.7);
  assert.equal(audio.volume, 1);
  assert.equal(audio.muted, false);
  p.setVolume(-1);
  assert.equal(audio.volume, 0);
  assert.equal(localStorage.getItem('zvuk.volume'), '0');
});

test('mute after sliding to zero brings the sound back', () => {
  p.setVolume(0);
  p.toggleMute();
  assert.equal(audio.volume, 0.5);
  p.toggleMute();
  assert.equal(audio.muted, true);
});

test('a new player starts at the remembered volume, or 0.8', () => {
  localStorage.removeItem('zvuk.volume');
  assert.equal(make().audio.volume, 0.8);
  localStorage.setItem('zvuk.volume', '0.3');
  assert.equal(make().audio.volume, 0.3);
});

test('without conversion on the server files are sent as they are', () => {
  p.quality = 'mp3-128';
  assert.equal(p.source(song('1')).converting, false);
});

test('a chosen quality converts, unless the file is already as small', () => {
  make({ id: 1, transcoding: true });
  p.quality = 'mp3-128';
  assert.equal(p.source(song('1', { suffix: 'flac', bitRate: 900 })).url, '/rest/stream?id=1&format=mp3&maxBitRate=128');
  assert.equal(p.source(song('1', { bitRate: 128 })).converting, false);
  assert.equal(p.source(song('1', { bitRate: 320 })).converting, true);
});

test('a format the browser cannot play is converted even at original quality', () => {
  make({ id: 1, transcoding: true });
  assert.match(p.source(song('1', { suffix: 'flac', contentType: 'audio/unplayable' })).url, /format=mp3&maxBitRate=320/);
});

test('seeking sets the position, inside the song', () => {
  p.playList(five());
  p.seek(50);
  assert.equal(audio.currentTime, 50);
  p.seek(9999);
  assert.equal(audio.currentTime, 200);
  p.seek(-5);
  assert.equal(audio.currentTime, 0);
});

test('seeking a converted song asks the server to start there and keeps the listening count', () => {
  make({ id: 1, transcoding: true });
  p.quality = 'mp3-128';
  p.playList([song('1', { suffix: 'flac' })]);
  const { track } = p;
  p.seek(90.7);
  assert.match(audio.src, /timeOffset=90/);
  assert.equal(p.time, 90);
  assert.equal(p.track, track);
});

test('a saved position is applied once the file is known', () => {
  p.queue = five();
  p.load(0, false, 40);
  audio.emit('loadedmetadata');
  assert.equal(audio.currentTime, 40);
});

test('a saved position never carries over to another song', () => {
  p.queue = five();
  p.load(0, false, 40);
  p.load(1, false);
  audio.emit('loadedmetadata');
  assert.equal(audio.currentTime, 0);
});

test('changing quality keeps the place in the song', () => {
  p.playList(five());
  audio.currentTime = 33;
  p.setQuality('mp3-192');
  audio.emit('loadedmetadata');
  assert.equal(audio.currentTime, 33);
  assert.equal(localStorage.getItem('zvuk.quality'), 'mp3-192');
});

test('a play is counted once, after half the song was really heard', () => {
  p.playList([song('1', { duration: 30 })]);
  for (let t = 1; t <= 14; t++) { audio.currentTime = t; audio.emit('timeupdate'); }
  assert.equal(sent('scrobble').length, 0);
  for (let t = 15; t <= 20; t++) { audio.currentTime = t; audio.emit('timeupdate'); }
  assert.equal(sent('scrobble').length, 1);
  assert.equal(sent('scrobble')[0].form.get('submission'), 'true');
});

test('jumping ahead does not count as listening', () => {
  p.playList([song('1', { duration: 30 })]);
  for (const t of [1, 29, 1, 29]) { audio.currentTime = t; audio.emit('timeupdate'); }
  assert.equal(sent('scrobble').length, 0);
});

test('now playing is announced once per load', () => {
  p.playList(five());
  audio.emit('playing');
  audio.emit('playing');
  assert.equal(sent('scrobble').length, 1);
  assert.equal(sent('scrobble')[0].form.get('submission'), 'false');
});

const later = async (fn) => {
  const realTimeout = globalThis.setTimeout;
  const waiting = [];
  globalThis.setTimeout = (cb) => { waiting.push(cb); return 0; };
  try { fn(); } finally { globalThis.setTimeout = realTimeout; }
  return () => waiting.forEach((cb) => cb());
};

test('a song that fails to play is skipped', async () => {
  p.playList(five(), 0);
  const run = await later(() => audio.emit('error'));
  run();
  assert.equal(p.current.id, '2');
});

test('the skip after an error leaves a newly picked song alone', async () => {
  p.playList(five(), 0);
  const run = await later(() => audio.emit('error'));
  p.jump(3);
  run();
  assert.equal(p.current.id, '4');
});

test('a paused saved song that cannot load does not start the music', async () => {
  p.queue = five();
  p.load(0, false);
  const run = await later(() => audio.emit('error'));
  run();
  assert.equal(p.current.id, '1');
  assert.equal(p.playing, false);
});

test('three failures in a row stop the skipping', async () => {
  p.playList(five(), 0);
  for (let i = 0; i < 3; i++) (await later(() => audio.emit('error')))();
  assert.equal(p.current.id, '3');
});

test('media keys: pause never starts the music, play never stops it', () => {
  p.playList(five());
  const { handlers } = navigator.mediaSession;
  handlers.pause();
  handlers.pause();
  assert.equal(p.playing, false);
  handlers.play();
  handlers.play();
  assert.equal(p.playing, true);
});

test('media keys skip and seek', () => {
  p.playList(five(), 1);
  const { handlers } = navigator.mediaSession;
  handlers.nexttrack();
  assert.equal(p.current.id, '3');
  handlers.previoustrack();
  assert.equal(p.current.id, '2');
  handlers.seekforward({});
  assert.equal(audio.currentTime, 10);
  handlers.seekbackward({ seekOffset: 4 });
  assert.equal(audio.currentTime, 6);
  handlers.seekto({ seekTime: 100 });
  assert.equal(audio.currentTime, 100);
});

test('the lock screen and tab title show the song', () => {
  p.playList([song('1', { coverArt: 'al-1' })]);
  assert.equal(navigator.mediaSession.metadata.title, 'T1');
  assert.match(navigator.mediaSession.metadata.artwork[0].src, /getCoverArt\?id=al-1&size=512/);
  assert.equal(document.title, 'T1 · A – Zvuk');
});

test('saving sends the queue, the current song and the position', () => {
  p.playList(five(), 2);
  audio.currentTime = 12.5;
  p.saveQueue();
  const call = sent('savePlayQueue').at(-1);
  assert.deepEqual(call.form.getAll('id'), ['1', '2', '3', '4', '5']);
  assert.equal(call.form.get('current'), '3');
  assert.equal(call.form.get('position'), '12500');
});

test('an emptied queue is saved once', () => {
  p.playList(five());
  p.stop();
  p.saveQueue();
  p.saveQueue();
  assert.equal(sent('savePlayQueue').filter((c) => !c.form.has('id')).length, 1);
});

test('forget empties the player without touching the saved queue', () => {
  p.playList(five(), 2, { playlist: true });
  net.calls = [];
  p.forget();
  p.saveQueue();
  assert.equal(p.current, null);
  assert.equal(p.queue.length, 0);
  assert.equal(p.fromPlaylist, false);
  assert.equal(audio.src, '');
  assert.equal(sent('savePlayQueue').length, 0);
});

const saved = (current, position = 0) => ok({ playQueue: { entry: five(), current, position } });

test('restore brings back the queue, song and position, paused', async () => {
  net.routes['/rest/getPlayQueue'] = saved('3', 45000);
  await p.restore();
  audio.emit('loadedmetadata');
  assert.equal(p.current.id, '3');
  assert.equal(audio.currentTime, 45);
  assert.equal(p.playing, false);
});

test('restore starts at the top when the saved song is gone', async () => {
  net.routes['/rest/getPlayQueue'] = saved('missing');
  await p.restore();
  assert.equal(p.index, 0);
});

test('restore leaves a song picked while it was loading', async () => {
  net.routes['/rest/getPlayQueue'] = async () => { await tick(20); return saved('3'); };
  const waiting = p.restore();
  p.playList([song('9')]);
  await waiting;
  assert.deepEqual(ids(p), ['9']);
  assert.equal(p.playing, true);
});

test('restore is dropped if someone else logged in meanwhile', async () => {
  net.routes['/rest/getPlayQueue'] = async () => { await tick(20); return saved('3'); };
  const waiting = p.restore();
  p.me = { id: 2, transcoding: false };
  await waiting;
  assert.equal(p.current, null);
});

test('restore survives an empty answer and a failing server', async () => {
  await p.restore();
  net.routes['/rest/getPlayQueue'] = new Error('down');
  await p.restore();
  assert.equal(p.current, null);
});

test('a queue from a playlist is remembered as one', () => {
  p.playList(five(), 0, { playlist: true });
  assert.equal(make().fromPlaylist, true);
  p.playList(five());
  assert.equal(make().fromPlaylist, false);
});
