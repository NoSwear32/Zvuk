// The tag fields shared by upload review and "Edit song": Adjust for the title, suggestions for the album.
import { api, sub, list } from './api.js';
import { h, icon, iconBtn, showMenu, dialog, toast, showError } from './ui.js';
import { titleCase } from './titlecase.js';
import { app } from './components.js';

export const FIELDS = [
  ['title', 'Title', 'w2'], ['artist', 'Artist', ''], ['albumartist', 'Album artist', ''],
  ['album', 'Album', 'w2'], ['track', 'Track #', ''], ['disc', 'Disc #', ''], ['year', 'Year', ''], ['genre', 'Genre', ''],
];
const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** matches(): [{name, albums: [{name, albumArtist, year}]}] for the artist; changed(): a button altered a field. */
export function tagForm(values, { matches = () => [], changed = () => {} } = {}) {
  const inputs = {};
  const set = (key, value) => {
    inputs[key].value = value;
    changed();
  };
  const pickAlbum = (name, m, a) => {
    // an old track number belongs to the old album, and would end up in the file name
    if (!same(inputs.album.value, name)) inputs.track.value = '';
    if (m) {
      inputs.artist.value = m.name; // the library's spelling, so the folder and artist do not split
      inputs.albumartist.value = a ? a.albumArtist : m.name;
      if (a && a.year && !inputs.year.value) inputs.year.value = a.year;
    }
    set('album', name);
    if (!name) inputs.album.focus();
  };
  const albumMenu = (e) => showMenu(e, [
    ...['No Album', 'Single'].map((name) => ({ label: name, action: () => pickAlbum(name) })),
    ...matches().flatMap((m) => [
      'sep',
      ...m.albums.filter((a) => !['No Album', 'Single'].includes(a.name))
        .map((a) => ({ label: a.year ? `${a.name} (${a.year})` : a.name, icon: 'album', action: () => pickAlbum(a.name, m, a) })),
      { label: `New album by ${m.name}…`, icon: 'add', action: () => pickAlbum('', m) },
    ]),
  ]);

  const nodes = FIELDS.map(([key, label, cls]) => {
    const required = ['title', 'artist', 'album'].includes(key);
    const caption = label + (required ? ' *' : '');
    const input = h('input', { class: 'input', value: values[key] ?? '', maxlength: 300, 'aria-label': label,
      inputmode: ['track', 'disc', 'year'].includes(key) ? 'numeric' : null });
    inputs[key] = input;
    let button = null;
    if (key === 'title') {
      button = h('button', {
        class: 'btn small', type: 'button', title: 'Capitalize the words of the title',
        onclick: () => set('title', titleCase(input.value)),
      }, 'Adjust');
    } else if (key === 'album') button = iconBtn('down', 'Album suggestions', albumMenu);
    // not a <label> when there is a button: clicking the caption would press it
    return button
      ? h('div', { class: `field ${cls}` }, h('span', { text: caption }), h('div', { class: 'with-btn' }, input, button))
      : h('label', { class: `field ${cls}` }, h('span', { text: caption }), input);
  });
  const read = () => Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value.trim()]));
  return { inputs, nodes, read };
}

/** Admin: change how a library song is listed. The file itself is not touched. */
export async function editSong(song) {
  let found = [];
  try {
    const artist = (await sub('getArtist', { id: song.artistId })).artist;
    found = [{ name: artist.name, albums: list(artist.album).map((a) => ({ name: a.name, albumArtist: a.artist, year: a.year })) }];
  } catch (e) { /* no suggestions, editing still works */ }
  const form = tagForm({
    title: song.title, artist: song.artist, albumartist: song.displayAlbumArtist, album: song.album,
    track: song.track, disc: song.discNumber, year: song.year, genre: list(song.genres).map((g) => g.name).join('; '),
  }, { matches: () => found });
  const updated = await dialog('Edit song', h('div', {},
    h('div', { class: 'review-fields' }, form.nodes),
    h('p', { class: 'muted', text: 'Saved in Zvuk only: the file on the server keeps its name and tags.' })), [
    { label: 'Cancel', value: null },
    {
      label: 'Save', primary: true, submit: true, action: async () => {
        try { return await api(`/tracks/${song.id}`, { method: 'PATCH', json: { tags: form.read() } }); } catch (e) { showError(e); return false; }
      },
    },
  ], { wide: true });
  if (!updated) return;
  const player = app.player;
  for (const s of [song, ...player.queue]) if (s.id === updated.id) Object.assign(s, updated);
  if (player.current && player.current.id === updated.id) player.emit('track', player.current);
  toast('Song updated');
  window.dispatchEvent(new Event('hashchange'));
}
