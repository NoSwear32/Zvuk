// Uploading, the admin review queue, user management, library status and personal settings.
import { api, uploadFile, list } from './api.js';
import {
  h, icon, iconBtn, cover, fmtTime, fmtSize, fmtDate, plural, toast, showError, confirmDialog, dialog, debounce,
  secretBox, statusBadge, STATUS,
} from './ui.js';
import { app, empty } from './components.js';
import { sortedList, sortTh } from './sort.js';
import { FIELDS, tagForm } from './tagform.js';

const AUDIO_ACCEPT = '.mp3,.flac,.m4a,.ogg,.oga,.opus,.wav,.zip';
function randomId() {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function head(title, subtitle = '', ...extra) {
  return h('div', { class: 'page-head' }, h('div', {}, h('h1', { text: title }), subtitle ? h('div', { class: 'sub', text: subtitle }) : null),
    h('div', { class: 'spacer' }), ...extra);
}

// ---------------------------------------------------------------- upload
export async function upload() {
  const el = h('div', {}, head('Upload music', `Files are checked by an admin before they appear in the library. Max ${app.me.uploadMaxMb} MB per file.`,
    h('a', { class: 'btn', href: '#/my-uploads' }, 'My uploads')));
  const input = h('input', { type: 'file', multiple: true, accept: AUDIO_ACCEPT, class: 'hidden' });
  const zone = h('div', { class: 'dropzone', tabindex: 0, role: 'button' }, icon('upload'),
    h('div', { style: { fontSize: '16px', fontWeight: '600' }, text: 'Drop songs here or click to choose' }),
    h('div', { class: 'faint', text: 'MP3, FLAC, M4A, OGG, Opus, WAV, or a ZIP with an album' }));
  const listEl = h('div', { class: 'up-list' });
  let queue = Promise.resolve();
  const batch = randomId();

  const add = (files) => {
    for (const file of files) {
      const bar = h('i');
      const msg = h('div', { class: 'msg', text: `${fmtSize(file.size)} · waiting…` });
      const item = h('div', { class: 'up-item' }, h('div', { class: 'ellipsis', text: file.name }), h('span', { class: 'faint' }),
        h('div', { class: 'bar' }, bar), msg);
      listEl.prepend(item);
      if (file.size > app.me.uploadMaxMb * 1024 * 1024) {
        item.classList.add('failed');
        bar.style.width = '100%';
        msg.textContent = `Too large (${fmtSize(file.size)}). The limit is ${app.me.uploadMaxMb} MB.`;
        continue;
      }
      queue = queue.then(async () => {
        msg.textContent = 'Uploading…';
        try {
          const res = await uploadFile(file, batch, (p) => { bar.style.width = `${Math.round(p * 100)}%`; });
          bar.style.width = '100%';
          item.classList.add('done');
          const n = list(res.uploads).length;
          const errs = list(res.errors);
          msg.textContent = `${n ? `${plural(n, 'song')} waiting for review` : 'Nothing added'}${errs.length ? ` · ${errs.join('; ')}` : ''}`;
          if (app.refreshBadges) app.refreshBadges();
        } catch (e) {
          item.classList.add('failed');
          bar.style.width = '100%';
          msg.textContent = e.message;
        }
      });
    }
  };
  input.addEventListener('change', () => { add([...input.files]); input.value = ''; });
  zone.addEventListener('click', () => input.click());
  zone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); add([...e.dataTransfer.files]); });
  el.append(zone, input, listEl);
  return el;
}

export async function myUploads() {
  const items = await api('/uploads?scope=mine');
  const el = h('div', {}, head('My uploads', plural(items.length, 'file'), h('a', { class: 'btn primary', href: '#/upload' }, icon('upload'), 'Upload')));
  if (!items.length) { el.append(empty('You have not uploaded anything yet.', 'upload')); return el; }
  const tbody = h('tbody');
  for (const u of items) {
    const row = h('tr', {},
      h('td', {}, h('div', { class: 'ellipsis', text: u.tags.title || u.originalName }),
        h('div', { class: 'faint ellipsis', text: [u.tags.artist, u.tags.album].filter(Boolean).join(' · ') || u.originalName })),
      h('td', {}, statusBadge(u.state), u.note ? h('div', { class: 'faint', text: `“${u.note}”` }) : null,
        u.finalPath ? h('div', { class: 'faint ellipsis', text: u.finalPath }) : null),
      h('td', { class: 'faint nowrap', text: fmtDate(u.created) }),
      h('td', { style: { textAlign: 'right' } }, u.status === 'pending' ? iconBtn('trash', 'Withdraw', async () => {
        if (!await confirmDialog('Withdraw upload', `Remove “${u.originalName}” from the review queue?`, 'Withdraw', true)) return;
        try { await api(`/uploads/${u.id}`, { method: 'DELETE' }); row.remove(); } catch (e) { showError(e); }
      }) : null));
    tbody.append(row);
  }
  el.append(h('table', { class: 'table' },
    h('thead', {}, h('tr', {}, h('th', { text: 'Song' }), h('th', { text: 'Status' }), h('th', { text: 'Uploaded' }), h('th'))), tbody));
  return el;
}

// ---------------------------------------------------------------- review (admin)
export async function review(_p, q) {
  if (q.get('tab') === 'history') return reviewHistory();
  const [items, people] = await Promise.all([api('/uploads?scope=pending'), api('/users')]);
  const el = h('div', {}, head('Review uploads', plural(items.length, 'file') + ' waiting',
    h('a', { class: 'btn', href: '#/admin/review?tab=history' }, icon('history'), 'History')));
  if (!items.length) { el.append(empty('Nothing to review. 🎉', 'inbox')); return el; }

  const preview = new Audio();
  let previewBtn = null;
  const stopPreview = () => {
    preview.pause();
    if (previewBtn) previewBtn.replaceChildren(icon('play'), 'Listen');
    previewBtn = null;
  };
  preview.addEventListener('ended', stopPreview);
  window.addEventListener('hashchange', stopPreview, { once: true });

  const cards = [];
  const selectedCards = () => cards.filter((c) => c.check.checked && document.body.contains(c.node));
  const refreshBar = () => {
    const n = selectedCards().length;
    countLabel.textContent = n ? `${n} selected` : '';
    [setBtn, approveBtn, rejectBtn].forEach((b) => { b.disabled = !n; });
  };

  function makeCard(u) {
    const fields = h('div', { class: 'review-fields' });
    const saveState = h('span', { class: 'faint' });
    const target = h('div', { class: 'review-target' });
    const dupBox = h('div');
    const matchBox = h('div', { class: 'review-match' });
    const guessed = new Set(u.guessed || []);
    const requester = h('select', { class: 'input' },
      people.users.map((p) => h('option', { value: p.id, text: `${p.name} (${p.username})` })),
      h('option', { value: 0, text: 'Nobody (shows as Zvuk)' }));
    const known = people.users.some((p) => p.id === u.userId);
    if (!known) requester.prepend(h('option', { value: '', text: `${u.user} (account deleted)` }));
    requester.value = known ? u.userId : '';
    const check = h('input', { type: 'checkbox', 'aria-label': 'Select', onchange: refreshBar });
    let found = u.artistMatches || [];
    const form = tagForm(u.tags, { matches: () => found, changed: () => save() });
    const { inputs } = form;
    fields.append(...form.nodes);
    for (const key of guessed) markGuessed(inputs[key].closest('.field'));
    fields.append(h('label', { class: 'field w2' }, 'Requested by', requester));
    function markGuessed(field) {
      if (field.classList.contains('guessed')) return;
      field.classList.add('guessed');
      field.title = 'Guessed from the file name – please check';
      field.firstElementChild.textContent += ' (guessed)';
    }
    const values = form.read;
    let checked = '';
    const checkBox = h('div', { role: 'status' });
    const show = (data) => {
      if (`${data.tags.title}\n${data.tags.artist}` !== checked) checkBox.replaceChildren();
      found = data.artistMatches || [];
      matchBox.replaceChildren(...found.map((m) => h('div', { class: 'faint', text: `Already in Zvuk: ${m.name} – their albums are in the Album suggestions.` })));
      target.textContent = `→ ${data.target}`;
      dupBox.replaceChildren(...(data.duplicates && data.duplicates.length ? [h('div', { class: 'warnbox' }, icon('warning'),
        `Possibly already in the library: ${data.duplicates.map((d) => `${d.path} (${d.suffix}${d.bitrate ? `, ${d.bitrate} kbps` : ''})`).join(' · ')}`)] : []));
    };
    show(u);
    const save = async () => {
      if (node.classList.contains('busy')) return; // being accepted or rejected
      saveState.textContent = 'Saving…';
      try {
        const data = await api(`/uploads/${u.id}`, { method: 'PATCH', json: { tags: values() } });
        show(data);
        saveState.textContent = 'Saved';
      } catch (e) { saveState.textContent = ''; if (!node.classList.contains('busy')) showError(e); }
    };
    const autosave = debounce(save, 700);
    Object.values(inputs).forEach((i) => i.addEventListener('input', () => { saveState.textContent = 'Editing…'; autosave(); }));

    const coverBox = h('div', { title: 'Click to change the cover' });
    const removeArt = h('button', { class: 'btn small', type: 'button' }, 'Remove art');
    const paintCover = (bust) => {
      coverBox.replaceChildren(cover(null, 200, { square: true, src: u.hasCover ? `/api/uploads/${u.id}/cover?size=200&t=${bust}` : '' }));
      coverBox.firstChild.append(h('div', { class: 'edit', text: 'Change' }));
      removeArt.classList.toggle('hidden', !u.hasCover);
    };
    paintCover(0);
    removeArt.addEventListener('click', async () => {
      try {
        await api(`/uploads/${u.id}/cover`, { method: 'DELETE' });
        u.hasCover = false;
        paintCover(0);
        toast('Album art removed');
      } catch (e) { showError(e); }
    });
    const coverInput = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', class: 'hidden' });
    coverBox.addEventListener('click', () => coverInput.click());
    coverInput.addEventListener('change', async () => {
      const f = coverInput.files[0];
      coverInput.value = '';
      if (!f) return;
      try {
        await api(`/uploads/${u.id}`, { method: 'PATCH', json: { tags: values() } });
        await api(`/uploads/${u.id}/cover`, { method: 'PUT', body: f, headers: { 'Content-Type': 'application/octet-stream' } });
        u.hasCover = true;
        paintCover(Date.now());
        toast('Cover replaced');
      } catch (e) { showError(e); }
    });

    // the button fills empty and previously guessed fields only, never real tags
    const guessBtn = ['title', 'artist', 'album'].some((k) => !u.tags[k]) || guessed.size || u.staleTitle
      ? h('button', {
        class: 'btn small', type: 'button',
        onclick: () => {
          let n = 0;
          for (const [k, v] of Object.entries(u.nameGuess || {})) {
            if (inputs[k].value && !guessed.has(k) && !(k === 'title' && u.staleTitle)) continue;
            if (inputs[k].value === String(v)) continue;
            inputs[k].value = v;
            guessed.add(k);
            markGuessed(inputs[k].closest('.field'));
            n += 1;
          }
          if (n) save(); else toast('The file name has nothing more to fill in');
        },
      }, icon('edit'), 'Fill from file name') : null;

    const onlineBox = h('div', { class: 'review-online' });
    const onlineBtn = h('button', { class: 'btn small', type: 'button', title: 'Sends the artist and title to musicbrainz.org' },
      icon('search'), 'Search online');
    const applyMatch = (m) => {
      // an old track number belongs to the old album, and would end up in the file name
      if (m.album && m.album.toLowerCase() !== inputs.album.value.trim().toLowerCase()) inputs.track.value = '';
      for (const k of ['title', 'artist', 'album', 'year', 'track']) if (m[k]) inputs[k].value = m[k];
      inputs.albumartist.value = m.albumartist; // a leftover album artist would file the song in the wrong folder
      onlineBox.replaceChildren();
      save();
    };
    onlineBtn.addEventListener('click', async () => {
      onlineBtn.disabled = true;
      onlineBox.replaceChildren(h('div', { class: 'faint', text: 'Searching MusicBrainz…' }));
      try {
        const { matches } = await api(`/uploads/${u.id}/lookup`, { method: 'POST', json: { artist: inputs.artist.value, title: inputs.title.value } });
        onlineBox.replaceChildren(...(matches.length ? matches.map((m) => h('button', { class: 'btn small', type: 'button', onclick: () => applyMatch(m) },
          [`${m.artist} – ${m.title}`, m.album, m.year && `first released ${m.year}`, m.duration && fmtTime(m.duration), m.note && m.note.slice(0, 60)].filter(Boolean).join(' · ')))
          : [h('div', { class: 'faint', text: 'No match found. Check the spelling of the title and artist.' })]));
      } catch (e) { onlineBox.replaceChildren(); showError(e); }
      onlineBtn.disabled = false;
    });

    const checkBtn = h('button', {
      class: 'btn small', type: 'button',
      onclick: async () => {
        try {
          const { title, artist } = values();
          const res = await api('/uploads/check', { method: 'POST', json: { title, artist } });
          checked = `${title}\n${artist}`;
          const text = res.full ? 'This song is already in the Zvuk'
            : res.artists.length ? `There is a song with this title: ${res.artists.join(', ')}` : 'No song with this title in Zvuk';
          checkBox.replaceChildren(res.full || res.artists.length ? h('div', { class: 'warnbox' }, icon('warning'), text) : h('div', { class: 'faint', text }));
        } catch (e) { showError(e); }
      },
    }, icon('check'), 'Check');
    const listenBtn = h('button', { class: 'btn small', type: 'button' }, icon('play'), 'Listen');
    listenBtn.addEventListener('click', () => {
      if (previewBtn === listenBtn) { stopPreview(); return; }
      stopPreview();
      if (app.player.playing) app.player.toggle();
      preview.src = `/api/uploads/${u.id}/audio`;
      preview.play().catch((e) => showError(e));
      previewBtn = listenBtn;
      listenBtn.replaceChildren(icon('pause'), 'Stop');
    });

    const node = h('div', { class: 'review-item' });
    const card = { u, node, check, values, approve: null, reject: null, setField: (k, v) => { inputs[k].value = v; autosave(); } };
    card.approve = async () => {
      node.classList.add('busy');
      try {
        if (previewBtn === listenBtn) stopPreview();
        const res = await api(`/uploads/${u.id}/approve`, { method: 'POST', json: { tags: values(), requester: requester.value === '' ? null : Number(requester.value) } });
        node.remove();
        toast(`Added: ${res.finalPath}`);
        return true;
      } catch (e) { node.classList.remove('busy'); showError(e); save(); return false; } finally { refreshBar(); afterChange(); }
    };
    card.reject = async (note) => {
      node.classList.add('busy');
      try {
        if (previewBtn === listenBtn) stopPreview();
        await api(`/uploads/${u.id}/reject`, { method: 'POST', json: { note } });
        node.remove();
        return true;
      } catch (e) { node.classList.remove('busy'); showError(e); save(); return false; } finally { refreshBar(); afterChange(); }
    };
    node.append(check, h('div', {}, coverBox, coverInput, removeArt),
      h('div', { class: 'review-body' },
        h('div', { class: 'review-meta' }, h('b', { text: u.originalName }),
          h('span', { text: `by ${u.user}` }), h('span', { text: fmtDate(u.created) }),
          h('span', { text: `${u.suffix.toUpperCase()} · ${fmtTime(u.duration)} · ${u.bitrate ? `${u.bitrate} kbps · ` : ''}${fmtSize(u.size)}` })),
        fields, matchBox, onlineBox, h('div', { style: { marginTop: '8px' } }, target), dupBox, checkBox,
        h('div', { class: 'review-actions' }, listenBtn, guessBtn, onlineBtn, checkBtn, stageSelect(u),
          h('button', { class: 'btn small primary', type: 'button', onclick: () => card.approve() }, icon('check'), 'Accept'),
          h('button', {
            class: 'btn small danger', type: 'button',
            onclick: async () => {
              const note = await rejectDialog(1);
              if (note !== null) card.reject(note);
            },
          }, icon('close'), 'Reject'),
          saveState)));
    cards.push(card);
    return node;
  }

  const countLabel = h('span', { class: 'muted' });
  const selectAll = h('input', {
    type: 'checkbox', 'aria-label': 'Select all',
    onchange: () => { cards.forEach((c) => { c.check.checked = selectAll.checked; }); refreshBar(); },
  });
  const setBtn = h('button', {
    class: 'btn small', type: 'button', disabled: true,
    onclick: async () => {
      const field = h('select', { class: 'input' }, FIELDS.map(([k, label]) => h('option', { value: k, text: label })));
      field.value = 'album';
      const value = h('input', { class: 'input', maxlength: 300 });
      const res = await dialog('Set a field for all selected', h('div', { class: 'form-grid' },
        h('label', { class: 'field' }, 'Field', field), h('label', { class: 'field' }, 'Value', value)), [
        { label: 'Cancel', value: null },
        { label: 'Apply', primary: true, submit: true, action: () => ({ k: field.value, v: value.value.trim() }) },
      ]);
      if (res) selectedCards().forEach((c) => c.setField(res.k, res.v));
    },
  }, icon('edit'), 'Set field…');
  const approveBtn = h('button', {
    class: 'btn small primary', type: 'button', disabled: true,
    onclick: async () => {
      const sel = selectedCards();
      if (!await confirmDialog('Approve', `Add ${plural(sel.length, 'file')} to the library?`, 'Approve')) return;
      for (const c of sel) await c.approve();
    },
  }, icon('check'), 'Accept selected');
  const rejectBtn = h('button', {
    class: 'btn small danger', type: 'button', disabled: true,
    onclick: async () => {
      const sel = selectedCards();
      const note = await rejectDialog(sel.length);
      if (note === null) return;
      for (const c of sel) await c.reject(note);
    },
  }, icon('close'), 'Reject selected');
  el.append(h('div', { class: 'sticky-bar' }, h('label', { class: 'check' }, selectAll, 'All'), setBtn, approveBtn, rejectBtn, countLabel));

  const batches = new Map();
  for (const u of items) {
    const key = `${u.user}|${u.batch}`;
    if (!batches.has(key)) batches.set(key, []);
    batches.get(key).push(u);
  }
  for (const group of batches.values()) {
    const groupCards = [];
    const box = h('div', { class: 'review-batch' });
    const header = h('header', {}, h('h3', { style: { margin: 0 }, text: `${group[0].user} · ${plural(group.length, 'file')}` }),
      h('span', { class: 'faint', text: fmtDate(group[0].created) }),
      h('button', {
        class: 'btn small', type: 'button',
        onclick: () => { groupCards.forEach((c) => { c.check.checked = true; }); refreshBar(); },
      }, 'Select these'));
    box.append(header);
    for (const u of group) {
      box.append(makeCard(u));
      groupCards.push(cards[cards.length - 1]);
    }
    el.append(box);
  }
  function afterChange() {
    el.querySelectorAll('.review-batch').forEach((b) => { if (!b.querySelector('.review-item')) b.remove(); });
    const left = el.querySelectorAll('.review-item').length;
    const subEl = el.querySelector('.page-head .sub');
    if (subEl) subEl.textContent = `${plural(left, 'file')} waiting`;
    if (!el.querySelector('.review-item')) el.append(empty('Nothing left to review. 🎉', 'inbox'));
    app.refreshBadges();
  }
  return el;
}

/** Admin only: where the upload is in the process (shown to the uploader on their dashboard). */
function stageSelect(u) {
  const sel = h('select', { class: `input st-select`, 'aria-label': 'Status' },
    ['awaiting', 'checking', 'working'].map((v) => h('option', { value: v, text: STATUS[v], selected: v === u.stage })));
  sel.addEventListener('change', async () => {
    try { await api(`/uploads/${u.id}/stage`, { method: 'POST', json: { stage: sel.value } }); u.stage = sel.value; toast(`Status: ${STATUS[sel.value]}`); } catch (e) { sel.value = u.stage; showError(e); }
  });
  return sel;
}

async function rejectDialog(n) {
  const note = h('input', { class: 'input', maxlength: 500, placeholder: 'e.g. bad quality, already in the library' });
  return dialog(`Reject ${plural(n, 'file')}`, h('div', { class: 'form-grid' },
    h('p', { class: 'muted', style: { margin: 0 }, text: 'The uploaded file is deleted. The uploader sees the reason you give.' }),
    h('label', { class: 'field' }, 'Reason (optional)', note)), [
    { label: 'Cancel', value: null },
    { label: 'Reject', danger: true, submit: true, action: () => note.value.trim() },
  ]);
}

async function reviewHistory() {
  const items = await api('/uploads?scope=done');
  const el = h('div', {}, head('Review history', 'The last 500 reviewed uploads', h('a', { class: 'btn', href: '#/admin/review' }, 'Back to review')));
  if (!items.length) { el.append(empty('No reviewed uploads yet.', 'history')); return el; }
  const all = sortedList([
    ['reviewed', 'Date reviewed', 'desc', (u) => u.reviewedAt],
    ['file', 'File', 'asc', (u) => u.finalPath || u.originalName],
    ['user', 'Uploader', 'asc', (u) => u.user],
    ['result', 'Result', 'asc', (u) => u.state],
  ], 'Default order', items, (shown, by) => h('table', { class: 'table' },
    h('thead', {}, h('tr', {}, [['file', 'File'], ['user', 'Uploader'], ['result', 'Result'], ['reviewed', 'Reviewed']]
      .map((c) => sortTh(by.table, {}, c)))),
    h('tbody', {}, shown.map((u) => h('tr', {},
      h('td', {}, h('div', { class: 'ellipsis', text: u.finalPath || u.originalName }), h('div', { class: 'faint ellipsis', text: u.originalName })),
      h('td', { text: u.user }),
      h('td', {}, statusBadge(u.state), u.note ? h('div', { class: 'faint', text: u.note }) : null),
      h('td', { class: 'faint', text: `${fmtDate(u.reviewedAt)} · ${u.reviewedBy || ''}` }))))), 'review-history');
  el.append(all.box);
  return el;
}

// ---------------------------------------------------------------- users (admin)
const EXPIRY = [['1', '1 day'], ['7', '7 days'], ['30', '30 days'], ['0', 'Never']];

function rightsBadges(u) {
  return h('div', { class: 'row', style: { flexWrap: 'wrap', gap: '4px' } },
    u.isAdmin ? h('span', { class: 'badge-s admin', text: 'Admin' }) : null,
    u.canUpload || u.isAdmin ? h('span', { class: 'badge-s', text: 'Upload' }) : null,
    u.canSuggest || u.isAdmin ? h('span', { class: 'badge-s', text: 'Suggestions' }) : null,
    u.canDownload ? h('span', { class: 'badge-s', text: 'Download' }) : null);
}

function rightsInputs(u) {
  const own = u && u.id === app.me.id;
  const boxes = {
    canUpload: h('input', { type: 'checkbox', checked: u ? u.canUpload : false }),
    canSuggest: h('input', { type: 'checkbox', checked: u ? u.canSuggest : false }),
    canDownload: h('input', { type: 'checkbox', checked: u ? u.canDownload : true }),
    isAdmin: h('input', { type: 'checkbox', checked: u ? u.isAdmin : false, disabled: own }),
  };
  const labels = [
    h('label', { class: 'check' }, boxes.canUpload, 'Can upload music (goes to your review queue)'),
    h('label', { class: 'check' }, boxes.canSuggest, 'Can see Suggestions and suggest music'),
    h('label', { class: 'check' }, boxes.canDownload, 'Can download files'),
    h('label', { class: 'check' }, boxes.isAdmin, 'Admin (all rights, manage users, review uploads)'),
  ];
  const values = () => Object.fromEntries(Object.entries(boxes).map(([k, b]) => [k, b.checked]));
  return { labels, values };
}

function expirySelect(value = '7') {
  return h('select', { class: 'input' }, EXPIRY.map(([v, t]) => h('option', { value: v, text: t, selected: v === String(value) })));
}

function expiryText(inv) {
  if (inv.expired) return 'expired';
  return inv.expires ? `until ${fmtDate(inv.expires)}` : 'never expires';
}

async function showKey(title, name, key, expires) {
  await dialog(title, h('div', { class: 'form-grid' },
    h('p', { style: { margin: 0 } }, 'Send this key to ', h('b', { text: name }), '. On the login page they click ',
      h('b', { text: 'I have an invite key' }), ', paste it, and choose their own username and password.'),
    secretBox(key),
    h('p', { class: 'faint', style: { margin: 0 },
      text: `The key works once and ${expires ? `expires on ${fmtDate(expires)}` : 'does not expire'}. It is shown only now; if it gets lost, make a new one.` })),
  [{ label: 'Done', value: true, primary: true }]);
}

async function tempPassword(u) {
  if (!await confirmDialog('Temporary password', `Create a temporary password for ${u.name}? Their current password stops working and they are logged out everywhere. At the next login they must choose a new password.`, 'Create')) return;
  try {
    const { password } = await api(`/users/${u.id}/temp-password`, { method: 'POST' });
    await dialog('Temporary password', h('div', { class: 'form-grid' },
      h('p', { style: { margin: 0 } }, 'Send this to ', h('b', { text: u.name }), ` (username `, h('b', { text: u.username }), ').'),
      secretBox(password),
      h('p', { class: 'faint', style: { margin: 0 }, text: 'It is shown only now. Phone apps work again once they have set their new password on the website.' })),
    [{ label: 'Done', value: true, primary: true }]);
    reload();
  } catch (e) { showError(e); }
}

async function setLocked(u, locked) {
  if (locked && !await confirmDialog('Lock account', `Lock ${u.name}'s account? They are logged out everywhere and cannot log in (website or apps) until you unlock it. Nothing is deleted.`, 'Lock', true)) return;
  try {
    await api(`/users/${u.id}`, { method: 'PATCH', json: { locked } });
    toast(locked ? 'Account locked' : 'Account unlocked');
    reload();
  } catch (e) { showError(e); }
}

async function logoutUser(u) {
  const own = u.id === app.me.id;
  if (!await confirmDialog('Log out', own ? 'Log out all your other browsers? This one stays logged in.'
    : `Log ${u.name} out of the website on all devices? Phone apps keep working, because they send the password with each request; lock the account to stop those too.`, 'Log out')) return;
  try { await api(`/users/${u.id}/logout`, { method: 'POST' }); toast('Logged out'); } catch (e) { showError(e); }
}

export async function users() {
  const { users: rows, invites } = await api('/users');
  const el = h('div', {}, head('Users', `${plural(rows.length, 'account')}${invites.length ? ` · ${plural(invites.length, 'invite')} not used yet` : ''}`,
    h('button', { class: 'btn primary', type: 'button', onclick: () => newAccount() }, icon('add'), 'New account')));
  const tbody = h('tbody');
  const userRows = new Map();
  for (const u of rows) {
    const own = u.id === app.me.id;
    userRows.set(u, h('tr', {},
      h('td', {}, h('b', { text: u.username }), own ? h('span', { class: 'faint', text: ' (you)' }) : null),
      h('td', {}, u.name, u.locked ? h('span', { class: 'badge-s locked', text: 'Locked', style: { marginLeft: '6px' } }) : null,
        u.mustChangePassword ? h('span', { class: 'badge-s invite', text: 'Temp. password', style: { marginLeft: '6px' } }) : null),
      h('td', {}, rightsBadges(u)),
      h('td', { class: 'faint', text: u.lastSeen ? fmtDate(u.lastSeen) : 'never' }),
      h('td', { class: 'faint', text: fmtDate(u.created) }),
      h('td', { class: 'actions-cell' },
        iconBtn('logout', 'Log out everywhere', () => logoutUser(u)),
        own ? null : iconBtn(u.locked ? 'unlock' : 'lock', u.locked ? 'Unlock' : 'Lock', () => setLocked(u, !u.locked)),
        own ? null : iconBtn('key', 'Create temporary password', () => tempPassword(u)),
        iconBtn('edit', 'Edit name and rights', () => editUser(u)),
        own ? null : iconBtn('trash', 'Delete', async () => {
          if (!await confirmDialog('Delete user', `Delete “${u.username}” (${u.name})? Their playlists, favorites, suggestions and history are deleted too. Songs they uploaded stay.`, 'Delete', true)) return;
          try { await api(`/users/${u.id}`, { method: 'DELETE' }); toast('User deleted'); reload(); } catch (e) { showError(e); }
        }))));
  }
  const inviteRows = invites.map((inv) => h('tr', { class: 'dim' },
      h('td', {}, h('span', { class: 'badge-s invite', text: inv.expired ? 'Invite expired' : 'Invite sent' })),
      h('td', { text: inv.name }),
      h('td', {}, rightsBadges(inv)),
      h('td', { class: 'faint', text: `not used · ${expiryText(inv)}` }),
      h('td', { class: 'faint', text: fmtDate(inv.created) }),
      h('td', { class: 'actions-cell' },
        iconBtn('key', 'Make a new key', () => renewKey(inv)),
        iconBtn('trash', 'Cancel invite', async () => {
          if (!await confirmDialog('Cancel invite', `Cancel the invite for ${inv.name}? The key stops working.`, 'Cancel invite', true)) return;
          try { await api(`/invites/${inv.id}`, { method: 'DELETE' }); reload(); } catch (e) { showError(e); }
        }))));
  // invites stay below the accounts in every order
  const all = sortedList([
    ['username', 'Username', 'asc', (u) => u.username],
    ['name', 'Name', 'asc', (u) => u.name],
    ['seen', 'Last seen', 'desc', (u) => u.lastSeen],
    ['created', 'Created', 'desc', (u) => u.created],
  ], 'Default order', rows, (shown, by) => {
    tbody.replaceChildren(...shown.map((u) => userRows.get(u)), ...inviteRows);
    return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, [['username', 'Username'], ['name', 'Name'], ['', 'Rights'], ['seen', 'Last seen'], ['created', 'Created'], ['', '']]
        .map((c) => sortTh(by.table, {}, c)))),
      tbody));
  }, 'users');
  el.append(all.box);
  return el;
}

function reload() { window.dispatchEvent(new Event('hashchange')); }

async function newAccount() {
  const name = h('input', { class: 'input', autocomplete: 'off', maxlength: 60, required: true, placeholder: 'e.g. Amra Hodžić' });
  const expiry = expirySelect('7');
  const rights = rightsInputs(null);
  await dialog('New account', h('div', { class: 'form-grid' },
    h('p', { class: 'muted', style: { margin: 0 }, text: 'Zvuk creates a 40-character key. The person uses it to choose their own username and password. They cannot change the name.' }),
    h('label', { class: 'field' }, 'Name', name),
    h('label', { class: 'field' }, 'Key is valid for', expiry),
    ...rights.labels), [
    { label: 'Cancel', value: null },
    {
      label: 'Create key', primary: true, submit: true,
      action: async () => {
        try {
          const inv = await api('/invites', { method: 'POST', json: { name: name.value.trim(), expiresDays: Number(expiry.value), ...rights.values() } });
          reload();
          setTimeout(() => showKey('Invite key', inv.name, inv.key, inv.expires), 0);
          return true;
        } catch (e) { showError(e); return false; }
      },
    },
  ], { onOpen: () => name.focus() });
}

async function renewKey(inv) {
  const expiry = expirySelect(inv.expiresDays);
  await dialog(`New key for ${inv.name}`, h('div', { class: 'form-grid' },
    h('p', { class: 'muted', style: { margin: 0 }, text: 'The old key stops working.' }),
    h('label', { class: 'field' }, 'Key is valid for', expiry)), [
    { label: 'Cancel', value: null },
    {
      label: 'Create key', primary: true, submit: true,
      action: async () => {
        try {
          const r = await api(`/invites/${inv.id}/key`, { method: 'POST', json: { expiresDays: Number(expiry.value) } });
          reload();
          setTimeout(() => showKey('New invite key', r.name, r.key, r.expires), 0);
          return true;
        } catch (e) { showError(e); return false; }
      },
    },
  ]);
}

async function editUser(u) {
  const name = h('input', { class: 'input', value: u.name, autocomplete: 'off', maxlength: 60, required: true });
  const rights = rightsInputs(u);
  await dialog(`Edit ${u.username}`, h('div', { class: 'form-grid' },
    h('label', { class: 'field' }, 'Name', name), ...rights.labels), [
    { label: 'Cancel', value: null },
    {
      label: 'Save', primary: true, submit: true,
      action: async () => {
        try {
          await api(`/users/${u.id}`, { method: 'PATCH', json: { name: name.value.trim(), ...rights.values() } });
          toast('Saved');
          if (u.id === app.me.id) app.me.name = name.value.trim();
          reload();
          return true;
        } catch (e) { showError(e); return false; }
      },
    },
  ]);
}

// ---------------------------------------------------------------- suggestions
export async function suggestions() {
  const rows = await api('/suggestions');
  const isAdmin = app.me.isAdmin;
  const el = h('div', {}, head('Suggestions', isAdmin
    ? 'Music people would like to have in the library'
    : 'Suggest music you would like in the library. Only you and the admin see your suggestions.'));
  if (!rows.length) el.append(empty('No suggestions yet. Use the + button to add one.', 'bulb'));
  const cards = new Map();
  for (const s of rows) {
    const picker = h('select', { class: 'input st-select', 'aria-label': 'Status' },
      Object.entries(STATUS).map(([v, t]) => h('option', { value: v, text: t, selected: v === s.status })));
    picker.addEventListener('change', async () => {
      try { await api(`/suggestions/${s.id}`, { method: 'PATCH', json: { status: picker.value } }); app.refreshBadges?.(); reload(); } catch (e) { showError(e); picker.value = s.status; }
    });
    cards.set(s, h('div', { class: 'sugg' },
      h('div', {},
        h('div', { class: 't' }, s.artist ? `${s.artist} – ` : '', s.title),
        h('div', { class: 'meta' },
          isAdmin ? null : statusBadge(s.status),
          isAdmin ? h('span', { text: `from ${s.user}` }) : null,
          h('span', { text: fmtDate(s.created) }),
          s.url ? h('a', { class: 'url', href: s.url, target: '_blank', rel: 'noopener noreferrer nofollow' }, icon('link'), ' Link') : null)),
      h('div', { class: 'side' },
        isAdmin ? picker : null,
        iconBtn('trash', 'Delete', async () => {
          if (!await confirmDialog('Delete suggestion', `Delete “${s.title}”?`, 'Delete', true)) return;
          try { await api(`/suggestions/${s.id}`, { method: 'DELETE' }); app.refreshBadges?.(); reload(); } catch (e) { showError(e); }
        })),
      s.comment ? h('div', { class: 'comment', text: s.comment }) : null));
  }
  if (rows.length) {
    const all = sortedList([
      ['date', 'Date', 'desc', (x) => x.created],
      ['artist', 'Artist', 'asc', (x) => x.artist || null],
      ['title', 'Title', 'asc', (x) => x.title],
      ['status', 'Status', 'asc', (x) => Object.keys(STATUS).indexOf(x.status)],
      ...(isAdmin ? [['user', 'From', 'asc', (x) => x.user]] : []),
    ], 'Default order', rows, (shown) => h('div', {}, shown.map((x) => cards.get(x))), 'suggestions');
    el.append(h('div', { class: 'sort-row' }, all.control), all.box);
  }
  el.append(h('button', { class: 'fab', type: 'button', title: 'Suggest music', 'aria-label': 'Suggest music', onclick: suggestDialog }, icon('add')));
  return el;
}

async function suggestDialog() {
  const artist = h('input', { class: 'input', maxlength: 200, autocomplete: 'off' });
  const title = h('input', { class: 'input', maxlength: 200, autocomplete: 'off', required: true });
  const url = h('input', { class: 'input', maxlength: 500, autocomplete: 'off', placeholder: 'https://… (optional)', inputmode: 'url' });
  const comment = h('textarea', { class: 'input', rows: 3, maxlength: 1000 });
  await dialog('Suggest music', h('div', { class: 'form-grid' },
    h('label', { class: 'field' }, 'Title *', title),
    h('label', { class: 'field' }, 'Artist', artist),
    h('label', { class: 'field' }, 'Link (YouTube, Spotify, …)', url),
    h('label', { class: 'field' }, 'Comment', comment)), [
    { label: 'Cancel', value: null },
    {
      label: 'Send', primary: true, submit: true,
      action: async () => {
        try {
          await api('/suggestions', { method: 'POST', json: { title: title.value, artist: artist.value, url: url.value, comment: comment.value } });
          toast('Thanks! Suggestion sent');
          reload();
          return true;
        } catch (e) { showError(e); return false; }
      },
    },
  ], { onOpen: () => title.focus() });
}

// ---------------------------------------------------------------- library (admin)
export async function library() {
  const el = h('div');
  let timer = null;
  const render = async () => {
    const s = await api('/library');
    const summary = s.lastSummary || {};
    el.replaceChildren(
      head('Library', s.scanIntervalMin > 0 ? `Scanned automatically every ${s.scanIntervalMin} minutes` : 'Automatic scanning is off',
        h('button', { class: 'btn', type: 'button', disabled: s.scanning, onclick: () => scan(true) }, 'Full rescan'),
        h('button', { class: 'btn primary', type: 'button', disabled: s.scanning, onclick: () => scan(false) }, icon('refresh'), s.scanning ? 'Scanning…' : 'Scan now')),
      h('div', { class: 'stats' },
        h('div', { class: 'stat' }, h('b', { text: s.tracks }), h('span', { text: 'songs' })),
        h('div', { class: 'stat' }, h('b', { text: s.albums }), h('span', { text: 'albums' })),
        h('div', { class: 'stat' }, h('b', { text: s.artists }), h('span', { text: 'artists' })),
        h('div', { class: 'stat' }, h('b', { text: s.genres }), h('span', { text: 'genres' })),
        h('div', { class: 'stat' }, h('b', { text: `${Math.round(s.duration / 3600)} h` }), h('span', { text: 'of music' })),
        h('div', { class: 'stat' }, h('b', { text: fmtSize(s.size) }), h('span', { text: 'on disk' }))),
      h('div', { class: 'panel' },
        h('h3', { style: { marginTop: 0 }, text: 'Last scan' }),
        s.scanning ? h('p', { text: `Scanning… ${s.count} files checked so far` }) : null,
        s.lastScan ? h('p', { class: 'muted', text: `${fmtDate(s.lastScan)} · ${summary.files ?? '?'} files, ${summary.added ?? 0} new, ${summary.updated ?? 0} changed, ${summary.removed ?? 0} removed${summary.unreadable ? `, ${summary.unreadable} with unreadable tags` : ''} · ${summary.seconds ?? '?'} s` }) : h('p', { class: 'muted', text: 'Not scanned yet since the server started.' }),
        s.lastError ? h('div', { class: 'warnbox' }, icon('warning'), s.lastError) : null,
        h('p', { class: 'faint', text: '“Scan now” only reads new or changed files. “Full rescan” reads the tags of every file again (slow on big libraries). Favorites, ratings, playlists and play counts are kept.' })),
      s.pendingUploads ? h('div', { class: 'panel' }, h('a', { href: '#/admin/review', text: `${plural(s.pendingUploads, 'upload')} waiting for review →` })) : null);
    clearTimeout(timer);
    if (s.scanning && location.hash.startsWith('#/admin/library')) timer = setTimeout(render, 1500);
  };
  const scan = async (full) => {
    try {
      await api('/library/scan', { method: 'POST', json: { full } });
      toast('Scan started');
      setTimeout(render, 400);
    } catch (e) { showError(e); }
  };
  await render();
  return el;
}

// ---------------------------------------------------------------- settings
export async function settings() {
  const el = h('div', {}, head('Settings'));
  const cur = h('input', { class: 'input', type: 'password', autocomplete: 'current-password' });
  const nw = h('input', { class: 'input', type: 'password', autocomplete: 'new-password' });
  const nw2 = h('input', { class: 'input', type: 'password', autocomplete: 'new-password' });
  const pwForm = h('form', { class: 'form-grid', style: { maxWidth: '360px' } },
    h('label', { class: 'field' }, 'Current password', cur),
    h('label', { class: 'field' }, 'New password (at least 8 characters)', nw),
    h('label', { class: 'field' }, 'Repeat new password', nw2),
    h('div', {}, h('button', { class: 'btn primary', type: 'submit', text: 'Change password' })));
  pwForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (nw.value !== nw2.value) { toast('The new passwords do not match', true); return; }
    try {
      await api('/me/password', { method: 'POST', json: { current: cur.value, new: nw.value } });
      toast('Password changed. Other devices were logged out; update your apps too.');
      pwForm.reset();
    } catch (err) { showError(err); }
  });

  const quality = h('select', { class: 'input', style: { maxWidth: '360px' }, disabled: !app.me.transcoding },
    [['raw', 'Original file (best quality)'], ['mp3-320', 'MP3 320 kbps'], ['mp3-192', 'MP3 192 kbps'],
      ['mp3-128', 'MP3 128 kbps (saves data)'], ['opus-96', 'Opus 96 kbps (smallest, not on older iPhones)']]
      .map(([v, t]) => h('option', { value: v, text: t, selected: app.player.quality === v })));
  quality.addEventListener('change', () => { app.player.setQuality(quality.value); toast('Streaming quality saved for this browser'); });

  const origin = location.origin;
  el.append(
    h('div', { class: 'panel' }, h('h3', { style: { marginTop: 0 }, text: `Account: ${app.me.name} (${app.me.username})` }), pwForm),
    h('div', { class: 'panel' }, h('h3', { style: { marginTop: 0 }, text: 'Streaming quality in this browser' }), quality,
      h('p', { class: 'faint', text: app.me.transcoding
        ? 'Lower quality is converted on the server while you listen, which saves mobile data.'
        : 'Converting is not available because ffmpeg is missing on the server; files are sent as they are.' })),
    h('div', { class: 'panel' }, h('h3', { style: { marginTop: 0 }, text: 'Phone and desktop apps' }),
      h('p', { class: 'muted', text: 'Zvuk speaks the Subsonic API, so any Subsonic or OpenSubsonic app works, for example Symfonium, Tempo or DSub (Android), Substreamer or play:Sub (iPhone), Feishin or Sonixd (desktop). Add a server with:' }),
      h('div', { class: 'form-grid', style: { maxWidth: '480px' } },
        h('div', {}, 'Server address: ', h('code', { text: origin })),
        h('div', {}, 'Username: ', h('code', { text: app.me.username })),
        h('div', {}, 'Password: your Zvuk password')),
      h('p', { class: 'faint', text: 'Playlists, favorites, ratings and play counts are shared between the apps and this website.' })),
    h('div', { class: 'panel' }, h('button', {
      class: 'btn danger', type: 'button',
      onclick: async () => { try { await api('/logout', { method: 'POST' }); } catch (e) { /* ignore */ } location.reload(); },
    }, icon('logout'), 'Log out'), h('span', { class: 'faint', style: { marginLeft: '12px' }, text: `Zvuk ${app.me.version}` })));
  return el;
}

