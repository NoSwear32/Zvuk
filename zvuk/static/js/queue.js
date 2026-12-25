// The queue as shown on the full-screen player, with its edit mode.
import { h, icon, iconBtn, cover, fmtTime } from './ui.js';

/** Editing: names wave, rows can be dragged, and each gets a remove (playlists: move to the end) button. */
export function queueList(p, editing) {
  const box = h('div', { class: `q-list${editing ? ' editing' : ''}` });
  p.queue.forEach((s, i) => {
    const name = h('div', { class: 'txt' }, h('div', { class: 't ellipsis', text: s.title }), h('div', { class: 'a ellipsis', text: s.artist }));
    const row = h('div', { class: `q-item${i === p.index ? ' current' : ''}` });
    if (!editing) {
      row.append(cover(s.coverArt, 80), name, h('span', { class: 'faint', text: fmtTime(s.duration) }));
      row.tabIndex = 0;
      row.addEventListener('click', () => p.jump(i));
      row.addEventListener('keydown', (e) => { if (e.key === 'Enter') p.jump(i); });
    } else {
      const grip = h('button', { class: 'grip', type: 'button', 'aria-label': `Move ${s.title} with the arrow keys`, dataset: { i: String(i) } }, icon('drag'));
      grip.addEventListener('keydown', (e) => {
        const to = i + ({ ArrowUp: -1, ArrowDown: 1 }[e.key] || 0);
        if (to === i || to < 0 || to >= p.queue.length) return;
        e.preventDefault();
        p.move(i, to);
        document.querySelector(`.np-screen .grip[data-i="${to}"]`)?.focus();
      });
      const act = p.fromPlaylist
        ? iconBtn('toEnd', 'Move to the end', () => p.toEnd(i))
        : iconBtn('close', 'Remove from queue', () => p.removeAt(i));
      act.disabled = p.fromPlaylist && i === p.queue.length - 1;
      row.append(grip, cover(s.coverArt, 80), name, act);
      row.addEventListener('pointerdown', (e) => drag(e, p, box, row, i));
    }
    box.append(row);
  });
  return box;
}

// Pointer events, so it works with a finger too. A finger drags by the grip, leaving the rest free to scroll.
function drag(e, p, box, row, from) {
  if (e.button || e.target.closest('.icon-btn') || (e.pointerType !== 'mouse' && !e.target.closest('.grip'))) return;
  e.preventDefault();
  row.classList.add('dragging');
  const move = (ev) => {
    const over = [...box.children].find((r) => {
      const b = r.getBoundingClientRect();
      return r !== row && ev.clientY >= b.top && ev.clientY <= b.bottom;
    });
    if (over) box.insertBefore(row, row.compareDocumentPosition(over) & Node.DOCUMENT_POSITION_FOLLOWING ? over.nextSibling : over);
    const scroller = box.parentElement;
    const edge = scroller.getBoundingClientRect();
    if (ev.clientY < edge.top + 40) scroller.scrollTop -= 12;
    else if (ev.clientY > edge.bottom - 40) scroller.scrollTop += 12;
  };
  const end = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    row.classList.remove('dragging');
    const to = [...box.children].indexOf(row);
    if (box.isConnected && to !== from) p.move(from, to); // a redraw mid-drag cancels it
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}
