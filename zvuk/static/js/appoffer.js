// Offers the Android app to people who open the website on an Android phone.
import { h, iconBtn } from './ui.js';

const KEY = 'zvuk.appOffer'; // the version that was closed or downloaded

export async function offerApp() {
  if (!/Android/i.test(navigator.userAgent)) return;
  let release;
  try {
    const r = await fetch('/api/app');
    if (!r.ok) return;
    release = await r.json();
  } catch (e) { return; }
  if (localStorage.getItem(KEY) === String(release.versionCode)) return;
  const done = () => {
    localStorage.setItem(KEY, String(release.versionCode));
    setTimeout(() => bar.remove(), 0); // removing the link during its own click would cancel the download
  };
  const bar = h('div', { class: 'app-offer', role: 'region', 'aria-label': 'Android app' },
    h('span', { text: `Zvuk ${release.versionName} for Android` }),
    h('a', { class: 'btn primary', href: '/api/app/download', download: '', onclick: done }, 'Download'),
    iconBtn('close', 'Close', done));
  document.body.append(bar);
}
