// The audio engine: play queue, shuffle/repeat, conversion quality, scrobbling and queue sync.
import { sub, list, coverUrl } from './api.js';
import { toast, debounce } from './ui.js';

const SAME_FORMAT = { mp3: ['mp3'], opus: ['opus'] };

function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export class Player extends EventTarget {
  constructor(me) {
    super();
    this.me = me;
    this.audio = new Audio();
    this.audio.preload = 'metadata';
    this.queue = [];
    this.index = -1;
    this.original = null; // queue order before shuffle
    this.fromPlaylist = localStorage.getItem('zvuk.fromPlaylist') === '1'; // changes what queue editing does
    this.shuffle = localStorage.getItem('zvuk.shuffle') === '1';
    this.repeat = localStorage.getItem('zvuk.repeat') || 'off';
    this.quality = localStorage.getItem('zvuk.quality') || 'raw';
    this.offset = 0;
    this.transcoding = false;
    this.errors = 0;
    this.loads = 0; // counts load() calls, so late events can tell they are old
    this.autoplay = false;
    this.seekOnce = null; // waiting to jump to a saved position
    this.track = { listened: 0, last: 0, scrobbled: false, announced: false, startedAt: 0 };
    const vol = Number(localStorage.getItem('zvuk.volume'));
    this.audio.volume = Number.isFinite(vol) && localStorage.getItem('zvuk.volume') !== null ? vol : 0.8;
    this.audio.muted = localStorage.getItem('zvuk.muted') === '1';
    this.saveSoon = debounce(() => this.saveQueue(), 2500);

    const a = this.audio;
    a.addEventListener('timeupdate', () => this.onTime());
    a.addEventListener('play', () => this.emit('state'));
    a.addEventListener('pause', () => { this.emit('state'); this.saveQueue(); });
    a.addEventListener('playing', () => this.onPlaying());
    a.addEventListener('ended', () => this.onEnded());
    a.addEventListener('error', () => this.onError());
    a.addEventListener('durationchange', () => this.emit('time'));
    a.addEventListener('volumechange', () => {
      localStorage.setItem('zvuk.volume', String(a.volume));
      localStorage.setItem('zvuk.muted', a.muted ? '1' : '0');
      this.emit('volume');
    });
    setInterval(() => { if (this.playing) this.saveQueue(); }, 15000);
    this.setupMediaSession();
  }

  emit(name, detail) { this.dispatchEvent(new CustomEvent(name, { detail })); }

  get current() { return this.queue[this.index] || null; }
  get playing() { return !this.audio.paused && !this.audio.ended; }
  get time() { return this.offset + (this.audio.currentTime || 0); }
  get duration() {
    const s = this.current;
    if (!s) return 0;
    const d = this.audio.duration;
    if (!this.transcoding && Number.isFinite(d) && d > 0) return d;
    return s.duration || 0;
  }

  canPlay(song) {
    if (song.suffix === 'opus' && !this.audio.canPlayType('audio/ogg; codecs=opus')) return false;
    return this.audio.canPlayType(song.contentType || '') !== '';
  }

  source(song, startAt = 0) {
    const params = new URLSearchParams({ id: song.id });
    let fmt = 'raw';
    let kbps = 0;
    if (this.me.transcoding) {
      if (this.quality === 'raw') {
        if (!this.canPlay(song)) { fmt = 'mp3'; kbps = 320; }
      } else {
        const [f, b] = this.quality.split('-');
        fmt = f; kbps = Number(b) || 0;
      }
    }
    const converting = fmt !== 'raw'
      && !((SAME_FORMAT[fmt] || []).includes(song.suffix) && song.bitRate && song.bitRate <= kbps);
    params.set('format', converting ? fmt : 'raw');
    if (converting) {
      params.set('maxBitRate', String(kbps));
      if (startAt > 0) params.set('timeOffset', String(Math.floor(startAt)));
    }
    return { url: `/rest/stream?${params}`, converting };
  }

  load(index, autoplay = true, startAt = 0) {
    if (index < 0 || index >= this.queue.length) return;
    this.index = index;
    this.loads++;
    this.autoplay = autoplay;
    this.dropPendingSeek();
    const song = this.current;
    const { url, converting } = this.source(song, startAt);
    this.transcoding = converting;
    this.offset = converting ? Math.floor(startAt) : 0;
    this.audio.src = url;
    if (!converting && startAt > 0) {
      this.seekOnce = () => { this.audio.currentTime = startAt; };
      this.audio.addEventListener('loadedmetadata', this.seekOnce, { once: true });
    }
    this.track = { listened: 0, last: 0, scrobbled: false, announced: false, startedAt: Date.now() };
    if (autoplay) {
      this.audio.preload = 'auto';
      this.audio.play().catch((e) => {
        if (e.name !== 'AbortError') this.emit('state');
      });
    }
    this.emit('track', song);
    this.emit('time');
    this.updateMediaSession();
    this.saveSoon();
  }

  dropPendingSeek() {
    if (this.seekOnce) this.audio.removeEventListener('loadedmetadata', this.seekOnce);
    this.seekOnce = null;
  }

  // ---------------------------------------------------------------- queue operations
  playList(songs, start = 0, { shuffle = null, playlist = false } = {}) {
    songs = list(songs).slice();
    if (!songs.length) return;
    this.fromPlaylist = playlist;
    localStorage.setItem('zvuk.fromPlaylist', playlist ? '1' : '0');
    if (shuffle !== null) this.setShuffleFlag(shuffle);
    if (this.shuffle) {
      const first = shuffle === true ? songs[Math.floor(Math.random() * songs.length)] : songs[start];
      this.original = songs.slice();
      const rest = songs.slice();
      rest.splice(rest.indexOf(first), 1);
      this.queue = [first, ...shuffled(rest)];
      start = 0;
    } else {
      this.original = null;
      this.queue = songs;
    }
    this.load(start);
    this.emit('queue');
  }

  playNext(songs) {
    songs = list(songs);
    if (!songs.length) return;
    if (!this.current) { this.playList(songs); return; }
    songs = this.ownCopies(songs);
    this.queue.splice(this.index + 1, 0, ...songs);
    if (this.original) {
      const pos = this.original.indexOf(this.current);
      this.original.splice(pos + 1, 0, ...songs);
    }
    this.emit('queue');
    this.saveSoon();
    toast(songs.length === 1 ? 'Playing next' : `${songs.length} songs play next`);
  }

  enqueue(songs) {
    songs = list(songs);
    if (!songs.length) return;
    if (!this.current) { this.playList(songs); return; }
    songs = this.ownCopies(songs);
    this.queue.push(...songs);
    if (this.original) this.original.push(...songs);
    this.emit('queue');
    this.saveSoon();
    toast(songs.length === 1 ? 'Added to queue' : `${songs.length} songs added to queue`);
  }

  /** Each queue row is its own object, so a song queued twice is still found by its row. */
  ownCopies(songs) {
    const taken = new Set(this.queue);
    return songs.map((s) => {
      const own = taken.has(s) ? { ...s } : s;
      taken.add(own);
      return own;
    });
  }

  jump(i) { this.load(i); }

  removeAt(i) {
    if (i < 0 || i >= this.queue.length) return;
    const [removed] = this.queue.splice(i, 1);
    if (this.original) {
      const pos = this.original.indexOf(removed);
      if (pos >= 0) this.original.splice(pos, 1);
    }
    if (i < this.index) this.index--;
    else if (i === this.index) {
      if (!this.queue.length) { this.stop(); return; }
      const wasPlaying = this.playing;
      this.load(Math.min(i, this.queue.length - 1), wasPlaying);
    }
    this.emit('queue');
    this.saveSoon();
  }

  move(from, to) {
    if (from === to || from < 0 || from >= this.queue.length) return;
    const cur = this.current;
    const [item] = this.queue.splice(from, 1);
    this.queue.splice(Math.max(0, Math.min(to, this.queue.length)), 0, item);
    this.index = this.queue.indexOf(cur);
    this.emit('queue');
    this.saveSoon();
  }

  /** Queue editing for playlists: out of the way, to the last place. */
  toEnd(i) {
    if (i !== this.index) { this.move(i, this.queue.length - 1); return; }
    const wasPlaying = this.playing;
    this.queue.push(...this.queue.splice(i, 1));
    this.load(i, wasPlaying); // the next song slid into this place
    this.emit('queue');
    this.saveSoon();
  }

  clearUpcoming() {
    if (!this.current) return;
    this.queue = this.queue.slice(0, this.index + 1);
    this.original = null;
    this.emit('queue');
    this.saveSoon();
  }

  /** Empty the player without touching the saved queue: someone else is now logged in. */
  forget() {
    this.savedEmpty = true;
    this.loads++;
    this.dropPendingSeek();
    this.queue = []; // first, so nothing that reacts to the pause can save the old queue
    this.index = -1;
    this.original = null;
    this.fromPlaylist = false;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
  }

  stop() {
    this.dropPendingSeek();
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    this.queue = [];
    this.index = -1;
    this.original = null;
    this.emit('track', null);
    this.emit('queue');
    this.emit('state');
    this.saveQueue();
  }

  // ---------------------------------------------------------------- transport
  toggle() {
    if (!this.current) {
      if (this.queue.length) this.load(0);
      return;
    }
    if (this.audio.paused) {
      if (!this.audio.src) this.load(this.index);
      else this.audio.play().catch(() => {});
    } else this.audio.pause();
  }

  next(manual = true) {
    if (!this.queue.length) return;
    let i = this.index + 1;
    if (i >= this.queue.length) {
      if (this.repeat === 'all') i = 0;
      else {
        if (manual) return;
        this.audio.pause();
        this.seek(0);
        return;
      }
    }
    this.load(i);
  }

  prev() {
    if (!this.current) return;
    if (this.time > 3) { this.seek(0); return; }
    let i = this.index - 1;
    if (i < 0) i = this.repeat === 'all' ? this.queue.length - 1 : 0;
    this.load(i);
  }

  seek(t) {
    if (!this.current) return;
    t = Math.max(0, Math.min(t, this.duration || t));
    if (this.transcoding) {
      const wasPlaying = this.playing;
      const keep = this.track;
      this.load(this.index, wasPlaying, t);
      this.track = keep;
      this.track.last = 0;
    } else {
      this.audio.currentTime = t;
    }
    this.emit('time');
  }

  setShuffleFlag(on) {
    this.shuffle = on;
    localStorage.setItem('zvuk.shuffle', on ? '1' : '0');
    this.emit('modes');
  }

  toggleShuffle() {
    const on = !this.shuffle;
    this.setShuffleFlag(on);
    const cur = this.current;
    if (cur) {
      if (on) {
        this.original = this.queue.slice();
        const rest = this.queue.filter((_, i) => i !== this.index);
        this.queue = [cur, ...shuffled(rest)];
        this.index = 0;
      } else if (this.original) {
        this.queue = this.original;
        this.original = null;
        this.index = Math.max(0, this.queue.indexOf(cur));
      }
      this.emit('queue');
      this.saveSoon();
    }
  }

  cycleRepeat() {
    this.repeat = { off: 'all', all: 'one', one: 'off' }[this.repeat] || 'off';
    localStorage.setItem('zvuk.repeat', this.repeat);
    this.emit('modes');
  }

  setVolume(v) {
    this.audio.volume = Math.max(0, Math.min(1, v));
    if (this.audio.volume > 0) this.audio.muted = false;
  }

  toggleMute() {
    if (!this.audio.muted && this.audio.volume === 0) { this.audio.volume = 0.5; return; } // slid to zero: bring it back
    this.audio.muted = !this.audio.muted;
  }

  setQuality(q) {
    this.quality = q;
    localStorage.setItem('zvuk.quality', q);
    if (this.current) {
      const keep = this.track;
      this.load(this.index, this.playing, this.time);
      this.track = keep;
    }
  }

  // ---------------------------------------------------------------- audio events
  onTime() {
    const t = this.audio.currentTime;
    const delta = t - this.track.last;
    if (delta > 0 && delta < 3) this.track.listened += delta;
    this.track.last = t;
    const s = this.current;
    if (s && !this.track.scrobbled) {
      const need = Math.min(240, Math.max(10, (s.duration || 60) / 2));
      if (this.track.listened >= need) {
        this.track.scrobbled = true;
        sub('scrobble', { id: s.id, submission: 'true', time: this.track.startedAt })
          .then(() => this.emit('scrobbled', s)).catch(() => {});
      }
    }
    this.emit('time');
    if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && this.duration) {
      try {
        navigator.mediaSession.setPositionState({ duration: this.duration, position: Math.min(this.time, this.duration), playbackRate: 1 });
      } catch (e) { /* ignore */ }
    }
  }

  onPlaying() {
    this.errors = 0;
    const s = this.current;
    if (s && !this.track.announced) {
      this.track.announced = true;
      sub('scrobble', { id: s.id, submission: 'false' }).catch(() => {});
    }
    this.emit('state');
  }

  onEnded() {
    if (this.repeat === 'one') {
      this.load(this.index);
      return;
    }
    this.next(false);
  }

  onError() {
    if (!this.current || !this.audio.getAttribute('src')) return;
    this.errors++;
    toast(`Cannot play “${this.current.title}”`, true);
    const failed = this.loads;
    // skip ahead only if it was meant to play, and only if nothing else was picked meanwhile
    if (this.autoplay && this.errors < 3 && this.index < this.queue.length - 1) {
      setTimeout(() => { if (this.loads === failed) this.next(false); }, 800);
    } else this.emit('state');
  }

  // ---------------------------------------------------------------- media keys / lock screen
  setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const set = (action, fn) => { try { ms.setActionHandler(action, fn); } catch (e) { /* unsupported */ } };
    set('play', () => { if (this.audio.paused) this.toggle(); });
    set('pause', () => this.audio.pause()); // headphones coming out must never start the music
    set('previoustrack', () => this.prev());
    set('nexttrack', () => this.next());
    set('seekto', (d) => this.seek(d.seekTime));
    set('seekbackward', (d) => this.seek(this.time - (d.seekOffset || 10)));
    set('seekforward', (d) => this.seek(this.time + (d.seekOffset || 10)));
  }

  updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const s = this.current;
    if (!s) { navigator.mediaSession.metadata = null; return; }
    const art = s.coverArt ? new URL(coverUrl(s.coverArt, 512), location.href).href : null;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: s.title, artist: s.artist || '', album: s.album || '',
      artwork: art ? [{ src: art, sizes: '512x512', type: 'image/jpeg' }] : [],
    });
    document.title = `${s.title} · ${s.artist || ''} – Zvuk`;
  }

  // ---------------------------------------------------------------- remember the queue on the server
  saveQueue() {
    if (!this.queue.length) {
      if (this.savedEmpty) return;
      this.savedEmpty = true;
      sub('savePlayQueue', {}).catch(() => {});
      return;
    }
    this.savedEmpty = false;
    const ids = this.queue.slice(0, 5000).map((s) => s.id);
    sub('savePlayQueue', { id: ids, current: this.current ? this.current.id : undefined,
      position: Math.floor(this.time * 1000) }).catch(() => {});
  }

  async restore() {
    const { me } = this;
    try {
      const pq = (await sub('getPlayQueue')).playQueue || {};
      if (this.queue.length || this.me !== me) return; // something was picked, or someone else logged in
      const entries = list(pq.entry);
      if (!entries.length) return;
      this.queue = entries;
      let i = entries.findIndex((s) => s.id === pq.current);
      if (i < 0) i = 0;
      this.load(i, false, (pq.position || 0) / 1000);
      this.emit('queue');
    } catch (e) { /* first visit or server without a saved queue */ }
  }
}
