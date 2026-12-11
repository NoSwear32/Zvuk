// Uploading, the admin review queue, user management, library status and personal settings.
import { api, uploadFile, list } from './api.js';
import {
  h, icon, iconBtn, cover, fmtTime, fmtSize, fmtDate, plural, toast, showError, confirmDialog, dialog, debounce,
} from './ui.js';
import { app, empty } from './components.js';

const AUDIO_ACCEPT = '.mp3,.flac,.m4a,.ogg,.oga,.opus,.wav,.zip';
const FIELDS = [
  ['title', 'Title', 'w2'], ['artist', 'Artist', ''], ['albumartist', 'Album artist', ''],
  ['album', 'Album', 'w2'], ['track', 'Track #', ''], ['disc', 'Disc #', ''], ['year', 'Year', ''], ['genre', 'Genre', ''],
];

function randomId() {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function head(title, subtitle = '', ...extra) {
  return h('div', { class: 'page-head' }, h('div', {}, h('h1', { text: title }), subtitle ? h('div', { class: 'sub', text: subtitle }) : null),
    h('div', { class: 'spacer' }), ...extra);
}

function statusBadge(status) {
  const label = { pending: 'Waiting for review', approved: 'Added to library', rejected: 'Rejected' }[status] || status;
  return h('span', { class: `badge-s ${status}`, text: label });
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
      h('td', {}, statusBadge(u.status), u.note ? h('div', { class: 'faint', text: `“${u.note}”` }) : null,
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
  const items = await api('/uploads?scope=pending');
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
    const inputs = {};
    const fields = h('div', { class: 'review-fields' });
    const saveState = h('span', { class: 'faint' });
    const target = h('div', { class: 'review-target' });
    const dupBox = h('div');
    const check = h('input', { type: 'checkbox', 'aria-label': 'Select', onchange: refreshBar });
    for (const [key, label, cls] of FIELDS) {
      const input = h('input', { class: 'input', value: u.tags[key] ?? '', maxlength: 300, inputmode: ['track', 'disc', 'year'].includes(key) ? 'numeric' : null });
      inputs[key] = input;
      const guessed = (u.guessed || []).includes(key);
      fields.append(h('label', { class: `field ${cls}${guessed ? ' guessed' : ''}`, title: guessed ? 'Guessed from the file name – please check' : null },
        label + (['title', 'artist', 'album'].includes(key) ? ' *' : '') + (guessed ? ' (guessed)' : ''), input));
    }
    const values = () => Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value.trim()]));
    const show = (data) => {
      target.textContent = `→ ${data.target}`;
      dupBox.replaceChildren(...(data.duplicates && data.duplicates.length ? [h('div', { class: 'warnbox' }, icon('warning'),
        `Possibly already in the library: ${data.duplicates.map((d) => `${d.path} (${d.suffix}${d.bitrate ? `, ${d.bitrate} kbps` : ''})`).join(' · ')}`)] : []));
    };
    show(u);
    const save = async () => {
      saveState.textContent = 'Saving…';
      try {
        const data = await api(`/uploads/${u.id}`, { method: 'PATCH', json: { tags: values() } });
        show(data);
        saveState.textContent = 'Saved';
      } catch (e) { saveState.textContent = ''; showError(e); }
    };
    const autosave = debounce(save, 700);
    Object.values(inputs).forEach((i) => i.addEventListener('input', () => { saveState.textContent = 'Editing…'; autosave(); }));

    const coverBox = h('div', { title: 'Click to change the cover' });
    const paintCover = (bust) => coverBox.replaceChildren(cover(null, 200, { src: u.hasCover || bust ? `/api/uploads/${u.id}/cover?size=200&t=${bust || 0}` : '' }),
    );
    paintCover(0);
    coverBox.firstChild.append(h('div', { class: 'edit', text: 'Change' }));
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
        coverBox.firstChild.append(h('div', { class: 'edit', text: 'Change' }));
        toast('Cover replaced');
      } catch (e) { showError(e); }
    });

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
        const res = await api(`/uploads/${u.id}/approve`, { method: 'POST', json: { tags: values() } });
        node.remove();
        toast(`Added: ${res.finalPath}`);
        return true;
      } catch (e) { node.classList.remove('busy'); showError(e); return false; } finally { refreshBar(); afterChange(); }
    };
    card.reject = async (note) => {
      node.classList.add('busy');
      try {
        if (previewBtn === listenBtn) stopPreview();
        await api(`/uploads/${u.id}/reject`, { method: 'POST', json: { note } });
        node.remove();
        return true;
      } catch (e) { node.classList.remove('busy'); showError(e); return false; } finally { refreshBar(); afterChange(); }
    };
    node.append(check, h('div', {}, coverBox, coverInput),
      h('div', { class: 'review-body' },
        h('div', { class: 'review-meta' }, h('b', { text: u.originalName }),
          h('span', { text: `by ${u.user}` }), h('span', { text: fmtDate(u.created) }),
          h('span', { text: `${u.suffix.toUpperCase()} · ${fmtTime(u.duration)} · ${u.bitrate ? `${u.bitrate} kbps · ` : ''}${fmtSize(u.size)}` })),
        fields, h('div', { style: { marginTop: '8px' } }, target), dupBox,
        h('div', { class: 'review-actions' }, listenBtn,
          h('button', { class: 'btn small primary', type: 'button', onclick: () => card.approve() }, icon('check'), 'Approve'),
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
  }, icon('check'), 'Approve selected');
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
  el.append(h('table', { class: 'table' },
    h('thead', {}, h('tr', {}, ['File', 'Uploader', 'Result', 'Reviewed'].map((t) => h('th', { text: t })))),
    h('tbody', {}, items.map((u) => h('tr', {},
      h('td', {}, h('div', { class: 'ellipsis', text: u.finalPath || u.originalName }), h('div', { class: 'faint ellipsis', text: u.originalName })),
      h('td', { text: u.user }),
      h('td', {}, statusBadge(u.status), u.note ? h('div', { class: 'faint', text: u.note }) : null),
      h('td', { class: 'faint', text: `${fmtDate(u.reviewedAt)} · ${u.reviewedBy || ''}` }))))));
  return el;
}

// ---------------------------------------------------------------- users (admin)
export async function users() {
  const rows = await api('/users');
  const el = h('div', {}, head('Users', plural(rows.length, 'account'),
    h('button', { class: 'btn primary', type: 'button', onclick: () => editUser(null) }, icon('add'), 'New user')));
  el.append(h('table', { class: 'table' },
    h('thead', {}, h('tr', {}, ['User', 'Rights', 'Last seen', ''].map((t) => h('th', { text: t })))),
    h('tbody', {}, rows.map((u) => h('tr', {},
      h('td', {}, h('b', { text: u.username }), u.id === app.me.id ? h('span', { class: 'faint', text: ' (you)' }) : null),
      h('td', {}, h('div', { class: 'row' },
        u.isAdmin ? h('span', { class: 'badge-s admin', text: 'Admin' }) : null,
        u.canUpload || u.isAdmin ? h('span', { class: 'badge-s', text: 'Upload' }) : null,
        u.canDownload ? h('span', { class: 'badge-s', text: 'Download' }) : null)),
      h('td', { class: 'faint', text: u.lastSeen ? fmtDate(u.lastSeen) : 'never' }),
      h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
        iconBtn('edit', 'Edit', () => editUser(u)),
        u.id !== app.me.id ? iconBtn('trash', 'Delete', async () => {
          if (!await confirmDialog('Delete user', `Delete “${u.username}”? Their playlists, favorites and history are deleted too. Songs they uploaded stay.`, 'Delete', true)) return;
          try { await api(`/users/${u.id}`, { method: 'DELETE' }); toast('User deleted'); reload(); } catch (e) { showError(e); }
        }) : null))))));
  return el;
}

function reload() { window.dispatchEvent(new Event('hashchange')); }

async function editUser(u) {
  const isNew = !u;
  const name = h('input', { class: 'input', value: u ? u.username : '', disabled: !isNew, autocomplete: 'off', maxlength: 32 });
  const pw = h('input', { class: 'input', type: 'password', autocomplete: 'new-password', placeholder: isNew ? 'At least 8 characters' : 'Leave empty to keep' });
  const admin = h('input', { type: 'checkbox', checked: u ? u.isAdmin : false, disabled: u && u.id === app.me.id });
  const upload = h('input', { type: 'checkbox', checked: u ? u.canUpload : false });
  const download = h('input', { type: 'checkbox', checked: u ? u.canDownload : true });
  await dialog(isNew ? 'New user' : `Edit ${u.username}`, h('div', { class: 'form-grid' },
    h('label', { class: 'field' }, 'Username', name),
    h('label', { class: 'field' }, isNew ? 'Password' : 'New password', pw),
    h('label', { class: 'check' }, upload, 'Can upload music (goes to your review queue)'),
    h('label', { class: 'check' }, download, 'Can download files'),
    h('label', { class: 'check' }, admin, 'Admin (manage users, review uploads, scan library)')), [
    { label: 'Cancel', value: null },
    {
      label: isNew ? 'Create' : 'Save', primary: true, submit: true,
      action: async () => {
        const body = { isAdmin: admin.checked, canUpload: upload.checked, canDownload: download.checked };
        if (pw.value) body.password = pw.value;
        try {
          if (isNew) await api('/users', { method: 'POST', json: { ...body, username: name.value.trim(), password: pw.value } });
          else await api(`/users/${u.id}`, { method: 'PATCH', json: body });
          toast(isNew ? 'User created' : 'Saved');
          reload();
          return true;
        } catch (e) { showError(e); return false; }
      },
    },
  ]);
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
    h('div', { class: 'panel' }, h('h3', { style: { marginTop: 0 }, text: `Account: ${app.me.username}` }), pwForm),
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

