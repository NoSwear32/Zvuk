// One sort control for every list page, plus sorting for lists that are already fully loaded.
// The Songs, Albums and Artists sorts are done by the server (webapi.py), with the same keys.
import { h, icon, fmtDate, fmtSize, plural } from './ui.js';

const text = (name) => (x) => x[name] || null;
const num = (name) => (x) => x[name] || null;
const count = (name) => (x) => x[name] || 0;

/** field: [key, label, first direction, value for sorting, text to show under a song when sorted by it] */
export const SONG_FIELDS = [
  ['title', 'Title', 'asc', (s) => s.sortName || s.title],
  ['artist', 'Artist', 'asc', text('artist')],
  ['album', 'Album', 'asc', text('album')],
  ['year', 'Year', 'desc', num('year'), (s) => s.year && String(s.year)],
  ['duration', 'Duration', 'asc', num('duration')],
  ['track', 'Track number', 'asc', num('track'), (s) => s.track && `Track ${s.track}`],
  ['added', 'Date added', 'desc', text('created'), (s) => s.created && `Added ${fmtDate(s.created)}`],
  ['plays', 'Play count', 'desc', count('playCount'), (s) => plural(s.playCount || 0, 'play')],
  ['played', 'Last played', 'desc', text('played'), (s) => (s.played ? `Played ${fmtDate(s.played)}` : 'Never played')],
  ['rating', 'Rating', 'desc', num('userRating'), (s) => (s.userRating ? '★'.repeat(s.userRating) : 'Not rated')],
  ['favorite', 'Favorited', 'desc', text('starred')],
  ['genre', 'Genre', 'asc', text('genre'), (s) => s.genre],
  ['source', 'Source', 'asc', text('zvukAddedBy')],
  ['bitrate', 'Bit rate', 'desc', num('bitRate'), (s) => s.bitRate && `${s.suffix.toUpperCase()} ${s.bitRate} kbps`],
  ['size', 'File size', 'desc', num('size'), (s) => fmtSize(s.size)],
];

export const ALBUM_FIELDS = [
  ['name', 'Name', 'asc', (a) => a.sortName || a.name],
  ['artist', 'Artist', 'asc', text('artist')],
  ['year', 'Year', 'desc', num('year')],
  ['newest', 'Date added', 'desc', text('created')],
  ['recent', 'Recently played', 'desc', text('played')],
  ['frequent', 'Play count', 'desc', count('playCount')],
  ['starred', 'Favorites', 'desc', text('starred')],
  ['highest', 'Rating', 'desc', num('userRating')],
  ['songs', 'Song count', 'desc', count('songCount')],
  ['duration', 'Duration', 'desc', num('duration')],
  ['genre', 'Genre', 'asc', text('genre')],
  ['random', 'Random', 'asc'],
];

export const ARTIST_FIELDS = [
  ['name', 'Name', 'asc', (a) => a.sortName || a.name],
  ['albums', 'Album count', 'desc', count('albumCount')],
  ['songs', 'Song count', 'desc'],
  ['newest', 'Date added', 'desc'],
  ['recent', 'Recently played', 'desc'],
  ['frequent', 'Play count', 'desc'],
  ['starred', 'Favorites', 'desc', text('starred')],
  ['random', 'Random', 'asc'],
];

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** A sorted copy. Ties keep their order; missing values go last in both directions. */
export function sortItems(items, field, dir) {
  const get = field && field[3];
  if (!get) return items.slice();
  const sign = dir === 'desc' ? -1 : 1;
  return items.slice().sort((a, b) => {
    const x = get(a);
    const y = get(b);
    const noX = x === null || x === undefined;
    const noY = y === null || y === undefined;
    if (noX || noY) return noX - noY;
    return sign * (typeof x === 'number' ? x - y : collator.compare(x, y));
  });
}

/** Sort menu and direction button. onChange(key, dir). A key of '' is the list's own order. */
export function sortControl(fields, key, dir, onChange) {
  const select = h('select', { class: 'input sort-select', 'aria-label': 'Sort' },
    fields.map(([v, label]) => h('option', { value: v, text: label, selected: v === key })));
  const button = h('button', { class: 'icon-btn sort-dir', type: 'button' });
  const paint = () => {
    button.replaceChildren(icon(dir === 'desc' ? 'down' : 'up'));
    button.title = dir === 'desc' ? 'Descending (click for ascending)' : 'Ascending (click for descending)';
    button.setAttribute('aria-label', button.title);
    button.disabled = !key || key === 'random';
  };
  select.addEventListener('change', () => {
    key = select.value;
    dir = fields.find((f) => f[0] === key)[2] || 'asc';
    paint();
    onChange(key, dir);
  });
  button.addEventListener('click', () => {
    dir = dir === 'desc' ? 'asc' : 'desc';
    paint();
    onChange(key, dir);
  });
  paint();
  return h('div', { class: 'sort-box' }, select, button);
}

/**
 * Sorting for a list that is already loaded. `own` names the list's own order; draw() runs after a change.
 * With `store` the choice is remembered in this browser.
 */
export function sorter(fields, own, draw, store = '') {
  const all = [['', own, 'asc'], ...fields];
  let [key, dir] = store ? (localStorage.getItem(`zvuk.sort.${store}`) || '').split(':') : [''];
  if (!all.some((f) => f[0] === key)) key = '';
  if (dir !== 'desc') dir = 'asc';
  const control = sortControl(all, key || '', dir, (k, d) => {
    key = k;
    dir = d;
    if (store) localStorage.setItem(`zvuk.sort.${store}`, `${k}:${d}`);
    draw();
  });
  return {
    control,
    get key() { return key; },
    get field() { return fields.find((f) => f[0] === key); },
    apply: (items) => sortItems(items, fields.find((f) => f[0] === key), dir),
  };
}

/** A loaded list with its sort control: { control, box }. render(sortedItems, sorter) fills the box. */
export function sortedList(fields, own, items, render, store = '') {
  const box = h('div');
  const draw = () => box.replaceChildren(render(s.apply(items), s));
  const s = sorter(fields, own, draw, store);
  draw();
  return { control: s.control, box };
}
