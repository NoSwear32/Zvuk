// Talking to the server: the Subsonic API (/rest) and Zvuk's own JSON API (/api).
// The session cookie does the authentication; the custom header proves the request comes from this page.

const HEADERS = { 'X-Zvuk-Client': 'web' };

export class ApiError extends Error {
  constructor(message, status = 0, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function loggedOut() {
  window.dispatchEvent(new CustomEvent('zvuk:logout'));
}

/** Call a Subsonic method; returns the "subsonic-response" object. */
export async function sub(method, params = {}) {
  const body = new URLSearchParams({ f: 'json', v: '1.16.1', c: 'Zvuk Web' });
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach((x) => body.append(k, x));
    else body.append(k, v);
  }
  let res;
  try {
    res = await fetch(`/rest/${method}`, {
      method: 'POST',
      headers: { ...HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      credentials: 'same-origin',
    });
  } catch (e) {
    throw new ApiError('Cannot reach the server');
  }
  let data;
  try {
    data = (await res.json())['subsonic-response'];
  } catch (e) {
    throw new ApiError(`Server error (${res.status})`, res.status);
  }
  if (data.status !== 'ok') {
    const err = data.error || {};
    if (err.code === 10 && /: u$/.test(err.message || '')) {
      loggedOut();
      throw new ApiError('Logged out', 401, 10);
    }
    throw new ApiError(err.message || 'Request failed', res.status, err.code);
  }
  return data;
}

/** Call Zvuk's JSON API. */
export async function api(path, { method = 'GET', json, body, headers = {} } = {}) {
  const opts = { method, headers: { ...HEADERS, ...headers }, credentials: 'same-origin' };
  if (json !== undefined) {
    opts.body = JSON.stringify(json);
    opts.headers['Content-Type'] = 'application/json';
  } else if (body !== undefined) {
    opts.body = body;
  }
  let res;
  try {
    res = await fetch(`/api${path}`, opts);
  } catch (e) {
    throw new ApiError('Cannot reach the server');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* empty body */ }
  if (!res.ok) {
    if (res.status === 401 && path !== '/login') loggedOut();
    const msg = data && data.detail ? (typeof data.detail === 'string' ? data.detail : 'Invalid request') : `Error ${res.status}`;
    throw new ApiError(msg, res.status);
  }
  return data;
}

/** Upload one file with progress (fetch has no upload progress, so XHR). */
export function uploadFile(file, batch, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const q = new URLSearchParams({ name: file.name, batch });
    xhr.open('PUT', `/api/uploads?${q}`);
    xhr.setRequestHeader('X-Zvuk-Client', 'web');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (e) { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new ApiError((data && data.detail) || `Upload failed (${xhr.status})`, xhr.status));
    };
    xhr.onerror = () => reject(new ApiError('Network error during upload'));
    xhr.send(file);
  });
}

export function coverUrl(id, size = 300) {
  if (!id) return '';
  return `/rest/getCoverArt?id=${encodeURIComponent(id)}&size=${size}`;
}

export function downloadUrl(id) {
  return `/rest/download?id=${encodeURIComponent(id)}`;
}

/** Make sure a Subsonic list field is always an array. */
export function list(v) {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}
