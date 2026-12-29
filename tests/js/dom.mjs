// A small stand-in for the browser, so the web player's scripts run under `node --test`.
// It holds only what those scripts use. load('player.js') imports a script from a copy of static/js.
import { pathToFileURL } from 'node:url';
import path from 'node:path';

// Listeners a script adds while being imported belong to the page itself, so reset() keeps them.
let loading = false;
export async function load(name) {
  loading = true;
  try {
    return await import(pathToFileURL(path.join(process.env.ZVUK_JS, name)).href);
  } finally {
    loading = false;
  }
}
export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
export async function until(check, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${check}`);
    await tick(5);
  }
}

// ---------------------------------------------------------------- events
class Target {
  #listeners = new Map();
  addEventListener(type, fn, opts) {
    const list = this.#listeners.get(type) || [];
    if (!list.some((l) => l.fn === fn)) list.push({ fn, once: !!opts?.once, kept: loading });
    this.#listeners.set(type, list);
  }
  removeEventListener(type, fn) {
    this.#listeners.set(type, (this.#listeners.get(type) || []).filter((l) => l.fn !== fn));
  }
  keepFrom(old) {
    for (const [type, list] of old ? old.#listeners : []) this.#listeners.set(type, list.filter((l) => l.kept));
  }
  listenerCount(type) { return (this.#listeners.get(type) || []).length; }
  dispatchEvent(e) {
    // defineProperty, so Node's own events (CustomEvent) can be dispatched here too
    if (!e.target) Object.defineProperty(e, 'target', { value: this, configurable: true, writable: true });
    for (const l of [...(this.#listeners.get(e.type) || [])]) {
      if (l.once) this.removeEventListener(e.type, l.fn);
      Object.defineProperty(e, 'currentTarget', { value: this, configurable: true, writable: true });
      l.fn.call(this, e);
    }
    if (e.bubbles && !e.stopped) (this.parentNode || (this === document.documentElement ? document : null))?.dispatchEvent(e);
    return !e.defaultPrevented;
  }
}

export class Ev {
  constructor(type, init = {}) {
    Object.assign(this, { bubbles: false, detail: null, button: 0, pointerType: 'mouse', clientX: 0, clientY: 0 }, init);
    this.type = type;
    this.target = null;
    this.defaultPrevented = false;
    this.stopped = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
}
class MouseEv extends Ev {}

/** Fire a DOM event that bubbles, as a real click or key press would. */
export function fire(el, type, init = {}) {
  const Kind = /click|mouse|contextmenu/.test(type) ? MouseEv : Ev;
  const e = new Kind(type, { bubbles: true, ...init });
  el.dispatchEvent(e);
  return e;
}

// ---------------------------------------------------------------- nodes
class Node extends Target {
  static DOCUMENT_POSITION_FOLLOWING = 4;
  static DOCUMENT_POSITION_PRECEDING = 2;
  parentNode = null;
  childNodes = [];
  get parentElement() { return this.parentNode instanceof Element ? this.parentNode : null; }
  get children() { return this.childNodes.filter((n) => n instanceof Element); }
  get firstChild() { return this.childNodes[0] || null; }
  get firstElementChild() { return this.children[0] || null; }
  get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] || null; }
  get isConnected() { return this === document.documentElement || !!this.parentNode?.isConnected; }
  contains(n) { for (; n; n = n.parentNode) if (n === this) return true; return false; }
  #adopt(n) {
    if (!(n instanceof Node)) n = new Text(n);
    n.remove();
    n.parentNode = this;
    return n;
  }
  append(...nodes) { for (const n of nodes) { const a = this.#adopt(n); this.childNodes.push(a); } }
  prepend(...nodes) { this.childNodes.unshift(...nodes.map((n) => this.#adopt(n))); }
  insertBefore(n, ref) {
    const a = this.#adopt(n);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, a);
    return a;
  }
  after(...nodes) { const next = this.nextSibling; for (const n of nodes) this.parentNode.insertBefore(n, next); }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1);
    this.parentNode = null;
  }
  replaceChildren(...nodes) { for (const n of [...this.childNodes]) n.remove(); this.append(...nodes); }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(v) { this.replaceChildren(); if (v !== '' && v !== null && v !== undefined) this.append(new Text(v)); }
  compareDocumentPosition(other) {
    const all = document.documentElement.querySelectorAll('*');
    return all.indexOf(other) > all.indexOf(this) ? 4 : 2;
  }
}

class Text extends Node {
  constructor(v) { super(); this.data = String(v); }
  get textContent() { return this.data; }
  set textContent(v) { this.data = String(v); }
}

// ---------------------------------------------------------------- selectors: tag .class #id [attr] :checked, ' ' and '>'
function matchSimple(el, sel) {
  const parts = sel.match(/^[\w-]+|\*|\.[\w-]+|#[\w-]+|\[[^\]]+\]|:[\w-]+/g) || [];
  if (parts.join('') !== sel) throw new Error(`selector not supported: ${sel}`);
  return parts.every((p) => {
    if (p === '*') return true;
    if (p[0] === '.') return el.classList.contains(p.slice(1));
    if (p[0] === '#') return el.getAttribute('id') === p.slice(1);
    if (p === ':checked') return !!el.checked;
    if (p[0] === '[') {
      const [, name, , value] = p.match(/^\[([\w-]+)(="?(.*?)"?)?\]$/);
      return value === undefined ? el.hasAttribute(name) : el.getAttribute(name) === value;
    }
    return el.tagName.toLowerCase() === p.toLowerCase();
  });
}

function matchChain(el, chain) {
  let i = chain.length - 1;
  if (!matchSimple(el, chain[i])) return false;
  let node = el;
  for (i -= 1; i >= 0; i -= 1) {
    if (chain[i] === '>') {
      node = node.parentElement;
      i -= 1;
      if (!node || !matchSimple(node, chain[i])) return false;
    } else {
      do { node = node.parentElement; } while (node && !matchSimple(node, chain[i]));
      if (!node) return false;
    }
  }
  return true;
}

const chains = (sel) => sel.split(',').map((s) => s.trim().replace(/\s*>\s*/g, ' > ').split(/\s+(?![^[]*\])/));

// ---------------------------------------------------------------- elements
const dataName = (k) => `data-${String(k).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

class Element extends Node {
  #attrs = new Map();
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase();
    this.scrollTop = 0;
    this.checked = false;
    this.rect = { x: 0, y: 0, width: 0, height: 0, top: 0, bottom: 0, left: 0, right: 0 };
    this.offsetWidth = 100;
    this.offsetHeight = 20;
    this.offsetLeft = 0;
    this.offsetTop = 0;
    this.clientWidth = 100;
    const style = { setProperty: (k, v) => { style[k] = v; }, removeProperty: (k) => { delete style[k]; } };
    this.style = style;
    this.dataset = new Proxy({}, {
      get: (_, k) => this.#attrs.get(dataName(k)),
      set: (_, k, v) => { this.#attrs.set(dataName(k), String(v)); return true; },
    });
    this.classList = {
      list: () => this.className.split(/\s+/).filter(Boolean),
      contains: (c) => this.classList.list().includes(c),
      add: (...cs) => { this.className = [...new Set([...this.classList.list(), ...cs])].join(' '); },
      remove: (...cs) => { this.className = this.classList.list().filter((c) => !cs.includes(c)).join(' '); },
      toggle: (c, on = !this.classList.contains(c)) => { this.classList[on ? 'add' : 'remove'](c); return on; },
    };
    if (tag === 'canvas') this.getContext = () => ({ drawImage() {}, getImageData: () => ({ data: globalThis.pixels || [] }) });
  }
  setAttribute(k, v) { this.#attrs.set(k, String(v)); }
  getAttribute(k) { return this.#attrs.has(k) ? this.#attrs.get(k) : null; }
  hasAttribute(k) { return this.#attrs.has(k); }
  removeAttribute(k) { this.#attrs.delete(k); }
  get className() { return this.getAttribute('class') || ''; }
  set className(v) { this.setAttribute('class', v); }
  matches(sel) { return chains(sel).some((c) => matchChain(this, c)); }
  closest(sel) { for (let n = this; n instanceof Element; n = n.parentNode) if (n.matches(sel)) return n; return null; }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => { for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  get options() { return this.querySelectorAll('option'); }
  get value() {
    if (this.tagName === 'SELECT') {
      const all = this.options;
      const chosen = all.find((o) => o.picked) || all.find((o) => o.hasAttribute('selected')) || all[0];
      return chosen ? chosen.value : '';
    }
    if (this.typed !== undefined) return this.typed;
    if (this.tagName === 'OPTION') return this.getAttribute('value') ?? this.textContent;
    return this.getAttribute('value') ?? '';
  }
  set value(v) {
    if (this.tagName === 'SELECT') { for (const o of this.options) o.picked = o.value === String(v); return; }
    if (this.tagName === 'OPTION') { this.setAttribute('value', v); return; }
    this.typed = String(v);
  }
  get files() { return this.picked || []; }
  click() { if (!this.disabled) fire(this, 'click'); }
  focus() { document.activeElement = this; }
  blur() { document.activeElement = document.body; }
  select() {}
  reset() { for (const i of this.querySelectorAll('input')) i.value = ''; }
  scrollIntoView() { this.scrolled = (this.scrolled || 0) + 1; }
  getBoundingClientRect() { return this.rect; }
  getAnimations() { return this.animations || []; }
  animate(frames, opts) { (this.animations ||= []).push({ frames, opts, cancel: () => { this.animations = []; } }); }
  showModal() { this.setAttribute('open', ''); }
  close() { if (this.hasAttribute('open')) { this.removeAttribute('open'); this.dispatchEvent(new Ev('close')); } }
}
for (const name of ['title', 'href', 'src', 'type', 'name', 'alt', 'placeholder']) {
  Object.defineProperty(Element.prototype, name, {
    get() { return this.getAttribute(name) ?? ''; },
    set(v) { this.setAttribute(name, v); },
    configurable: true,
  });
}
for (const name of ['disabled', 'draggable']) {
  Object.defineProperty(Element.prototype, name, {
    get() { const v = this.getAttribute(name); return v !== null && v !== 'false'; },
    set(v) { if (v) this.setAttribute(name, ''); else this.removeAttribute(name); },
    configurable: true,
  });
}

// ---------------------------------------------------------------- page, storage, network
class Storage {
  map = new Map();
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
  removeItem(k) { this.map.delete(k); }
  clear() { this.map.clear(); }
}

export const media = { matches: new Set() }; // queries that currently match, e.g. '(max-width: 900px)'
export const observers = { intersection: [], resize: [] };

export class FakeAudio extends Target {
  static all = [];
  constructor() {
    super();
    Object.assign(this, { paused: true, ended: false, currentTime: 0, duration: NaN, preload: '', plays: 0 });
    this.attrs = new Map();
    this.vol = 1;
    this.mute = false;
    FakeAudio.all.push(this);
  }
  emit(type) { this.dispatchEvent(new Ev(type)); }
  get src() { return this.attrs.get('src') || ''; }
  set src(v) { this.attrs.set('src', v); this.currentTime = 0; this.paused = true; this.ended = false; }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  removeAttribute(k) { this.attrs.delete(k); }
  load() { this.currentTime = 0; }
  play() { this.plays += 1; if (this.paused) { this.paused = false; this.emit('play'); } return Promise.resolve(); }
  pause() { if (!this.paused) { this.paused = true; this.emit('pause'); } }
  canPlayType(t) { return t && !t.includes('unplayable') ? 'maybe' : ''; }
  get volume() { return this.vol; }
  set volume(v) { this.vol = v; this.emit('volumechange'); }
  get muted() { return this.mute; }
  set muted(v) { this.mute = v; this.emit('volumechange'); }
}

/** Every request the page makes. routes: {'/api/me': body | (request) => body | {status, body}} */
export const net = { calls: [], routes: {} };
export const ok = (extra = {}) => ({ 'subsonic-response': { status: 'ok', ...extra } });

async function fakeFetch(url, opts = {}) {
  const u = new URL(url, 'http://zvuk.test');
  const form = opts.body instanceof URLSearchParams ? opts.body : null;
  const call = { url: u.pathname + u.search, path: u.pathname, query: u.searchParams, method: opts.method || 'GET',
    form, json: typeof opts.body === 'string' ? JSON.parse(opts.body) : undefined, headers: opts.headers || {}, body: opts.body };
  net.calls.push(call);
  let reply = net.routes[u.pathname] ?? (u.pathname.startsWith('/rest/') ? ok() : {});
  if (typeof reply === 'function') reply = await reply(call);
  if (reply instanceof Error) throw reply;
  const status = reply?.httpStatus || 200;
  return { ok: status < 400, status, json: async () => (reply?.notJson ? JSON.parse('<') : reply?.body ?? reply) };
}

/** Uploads go through XMLHttpRequest, for its progress events. Same routes as fetch. */
class FakeXHR {
  upload = {};
  headers = {};
  open(method, url) { this.method = method; this.url = url; }
  setRequestHeader(k, v) { this.headers[k] = v; }
  async send(body) {
    this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 });
    const res = await fakeFetch(this.url, { method: this.method, body, headers: this.headers });
    if (res.status === 0) return this.onerror();
    this.status = res.status;
    this.responseText = JSON.stringify(await res.json());
    this.onload();
  }
}

export let document;

export function reset() {
  const before = { document, window: globalThis.window };
  document = new Target();
  document.keepFrom(before.document);
  const root = new Element('html');
  const body = new Element('body');
  document.documentElement = root;
  root.append(body);
  document.body = body;
  document.activeElement = body;
  document.title = '';
  document.createElement = (tag) => new Element(tag);
  document.createElementNS = (_, tag) => new Element(tag);
  document.createTextNode = (v) => new Text(v);
  document.getElementById = (id) => root.querySelector(`#${id}`);
  document.querySelector = (s) => root.querySelector(s);
  document.querySelectorAll = (s) => root.querySelectorAll(s);
  document.execCommand = () => true;

  const window = new Target();
  window.keepFrom(before.window);
  window.matchMedia = (q) => ({ matches: media.matches.has(q) });
  window.innerWidth = 1200;
  window.innerHeight = 800;
  window.isSecureContext = true;

  const location = {
    hash: '', search: '', origin: 'http://zvuk.test', href: 'http://zvuk.test/', reloads: 0,
    reload() { this.reloads += 1; },
  };
  let hash = '';
  Object.defineProperty(location, 'hash', {
    get: () => hash,
    set: (v) => {
      const next = v && !v.startsWith('#') ? `#${v}` : v;
      if (next === hash) return;
      hash = next;
      setTimeout(() => window.dispatchEvent(new Ev('hashchange')), 0);
    },
  });

  const mediaSession = { handlers: {}, metadata: null, setActionHandler(a, f) { this.handlers[a] = f; }, setPositionState(s) { this.position = s; } };
  const globals = {
    document, window, location, Node, Element, MouseEvent: MouseEv, Event: Ev, Audio: FakeAudio,
    localStorage: new Storage(), fetch: fakeFetch, XMLHttpRequest: FakeXHR, matchMedia: window.matchMedia,
    MediaMetadata: class { constructor(m) { Object.assign(this, m); } },
    CSS: { escape: (s) => s },
    Image: class { set src(v) { this.url = v; setTimeout(() => (v.includes('broken') ? this.onerror?.() : this.onload?.()), 0); } },
    ResizeObserver: class { constructor(cb) { this.cb = cb; observers.resize.push(this); } observe(el) { this.el = el; } disconnect() { this.el = null; } },
    IntersectionObserver: class {
      constructor(cb) { this.cb = cb; this.els = []; observers.intersection.push(this); }
      observe(el) { this.els.push(el); }
      unobserve(el) { this.els = this.els.filter((x) => x !== el); }
      disconnect() { this.els = []; }
      reach() { if (this.els.length) this.cb([{ isIntersecting: true }]); }
    },
  };
  for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: { mediaSession, clipboard: null }, configurable: true });
  net.calls = [];
  net.routes = {};
  media.matches = new Set();
  observers.intersection = [];
  observers.resize = [];
  FakeAudio.all = [];
}

reset();
