// Vinay Frames API — Cloudflare Worker + R2
// Public:  GET /api/videos, GET /api/stream/:id, GET /api/poster/:id
// Admin (Authorization: Bearer <ADMIN_PASSWORD>):
//   GET    /api/admin/videos
//   POST   /api/admin/upload/start      {filename, size, contentType}
//   PUT    /api/admin/upload/part?id=&key=&uploadId=&part=N   (raw bytes)
//   POST   /api/admin/upload/complete   {id, key, uploadId, contentType, parts:[{partNumber,etag}], meta:{...}}
//   POST   /api/admin/upload/abort      {id, key, uploadId}
//   PUT    /api/admin/poster/:id        (raw image bytes)
//   PATCH  /api/admin/videos/:id        {title_en,title_te,desc_en,desc_te,category,hidden}
//   POST   /api/admin/reorder           {ids:[...]}
//   DELETE /api/admin/videos/:id

const LIST_KEY = 'meta/videos.json';
const FIELDS = ['title_en', 'title_te', 'desc_en', 'desc_te', 'category', 'hidden'];

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '');
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      // Short-lived, signed preview URLs let the Admin frame picker use normal
      // byte-range streaming without exposing the admin password in a video tag.
      const previewMatch = path.match(/^\/api\/preview\/([\w-]+)$/);
      if (req.method === 'GET' && previewMatch) {
        if (!refererOk(req, env)) return text('Watch on Vinay Frames website only', 403, cors);
        const id = safeId(previewMatch[1]);
        const expires = Number(url.searchParams.get('expires'));
        const signature = url.searchParams.get('sig') || '';
        if (!await validPreviewSignature(id, expires, signature, env)) return text('Preview link expired', 403, cors);
        const video = (await readList(env)).find(item => item.id === id);
        if (!video) return text('Not found', 404, cors);
        return streamObject(req, env, video.objectKey || `videos/${video.id}.mp4`, video.contentType || 'video/mp4', cors);
      }

      // ---------- public ----------
      if (req.method === 'GET' && path === '/api/videos') {
        const list = (await readList(env)).filter(v => !v.hidden).map(publicView);
        return json(list, 200, cors, 'public, max-age=30');
      }
      const viewMatch = path.match(/^\/api\/view\/([\w-]+)$/);
      if (req.method === 'POST' && viewMatch) {
        if (!isAllowedWebsiteOrigin(req, env)) return text('Forbidden', 403, cors);
        const id = safeId(viewMatch[1]);
        const list = await readList(env);
        const video = list.find(v => v.id === id && !v.hidden);
        if (!video) return json({ error: 'Not found' }, 404, cors);
        video.views = Math.max(0, Number(video.views) || 0) + 1;
        await writeList(env, list);
        return json({ ok: true }, 202, cors, 'no-store');
      }

      let m;
      if (req.method === 'GET' && (m = path.match(/^\/api\/stream\/([\w-]+)$/))) {
        if (!refererOk(req, env)) return text('Watch on Vinay Frames website only', 403, cors);
        const v = (await readList(env)).find(x => x.id === m[1]);
        const admin = isAdmin(req, env, url);
        if (!v || (v.hidden && !admin)) return text('Not found', 404, cors);
        return streamObject(req, env, v.objectKey || `videos/${v.id}.mp4`, v.contentType || 'video/mp4', cors);
      }
      if (req.method === 'GET' && (m = path.match(/^\/api\/poster\/([\w-]+)$/))) {
        const obj = await env.BUCKET.get(`posters/${m[1]}.jpg`);
        if (!obj) return text('Not found', 404, cors);
        return new Response(obj.body, { headers: { ...cors, 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' } });
      }

      // ---------- admin ----------
      if (path.startsWith('/api/admin/')) {
        if (!isAdmin(req, env, url)) return json({ error: 'Wrong password' }, 401, cors);

        if (req.method === 'GET' && path === '/api/admin/videos') {
          return json(await readList(env), 200, cors, 'no-store');
        }
        if (req.method === 'POST' && (m = path.match(/^\/api\/admin\/preview\/([\w-]+)$/))) {
          const id = safeId(m[1]);
          const video = (await readList(env)).find(item => item.id === id);
          if (!video) return json({ error: 'Not found' }, 404, cors);
          const expires = Date.now() + 15 * 60 * 1000;
          const sig = await createPreviewSignature(id, expires, env);
          const previewUrl = `${url.origin}/api/preview/${id}?expires=${expires}&sig=${sig}`;
          return json({ url: previewUrl, expires }, 200, cors, 'no-store');
        }
        if (req.method === 'POST' && path === '/api/admin/upload/start') {
          const b = await req.json();
          const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
          const filename = safeFilename(b.filename);
          const extension = videoExtension(filename);
          const key = `videos/${id}.${extension}`;
          const contentType = normalizedVideoContentType(b.contentType, filename);
          const up = await env.BUCKET.createMultipartUpload(key, { httpMetadata: { contentType } });
          const session = { id, key, filename, size: Number(b.size) || 0, contentType, uploadId: up.uploadId, parts: [] };
          await env.BUCKET.put(uploadStateKey(id), JSON.stringify(session), { httpMetadata: { contentType: 'application/json' } });
          return json({ id, key, filename, contentType, uploadId: up.uploadId }, 200, cors);
        }
        if (req.method === 'GET' && path === '/api/admin/upload/status') {
          const id = safeId(url.searchParams.get('id'));
          const key = safeVideoKey(id, url.searchParams.get('key'));
          const uploadId = url.searchParams.get('uploadId') || '';
          const session = await readUploadState(env, id);
          if (!session || session.key !== key || session.uploadId !== uploadId) return json({ error: 'Upload session not found' }, 404, cors);
          if (session.status === 'complete') {
            const completed = (await readList(env)).find(item => item.id === id);
            if (completed) return json({ status: 'complete', video: completed, parts: [] }, 200, cors);
          }
          return json({ status: 'uploading', parts: session.parts || [], filename: session.filename, size: session.size }, 200, cors);
        }
        if (req.method === 'PUT' && path === '/api/admin/upload/part') {
          const id = safeId(url.searchParams.get('id'));
          const key = safeVideoKey(id, url.searchParams.get('key'));
          const n = parseInt(url.searchParams.get('part'), 10);
          if (!Number.isInteger(n) || n < 1) return json({ error: 'Invalid part number' }, 400, cors);
          const uploadId = url.searchParams.get('uploadId');
          if (!uploadId) return json({ error: 'Missing upload ID' }, 400, cors);
          const up = env.BUCKET.resumeMultipartUpload(key, uploadId);
          const part = await up.uploadPart(n, req.body);
          const session = await readUploadState(env, id);
          if (session && session.uploadId === uploadId && session.key === key) {
            const saved = (session.parts || []).filter(item => item.partNumber !== part.partNumber);
            saved.push({ partNumber: part.partNumber, etag: part.etag });
            saved.sort((a, b) => a.partNumber - b.partNumber);
            session.parts = saved;
            await env.BUCKET.put(uploadStateKey(id), JSON.stringify(session), { httpMetadata: { contentType: 'application/json' } });
          }
          return json({ partNumber: part.partNumber, etag: part.etag }, 200, cors);
        }
        if (req.method === 'POST' && path === '/api/admin/upload/complete') {
          const b = await req.json();
          const id = safeId(b.id);
          const key = safeVideoKey(id, b.key);
          const filename = safeFilename(b.filename);
          const contentType = normalizedVideoContentType(b.contentType, filename);
          const existingState = await readUploadState(env, id);
          if (existingState && existingState.status === 'complete' && existingState.uploadId === b.uploadId && existingState.key === key) {
            const existingVideo = (await readList(env)).find(item => item.id === id);
            if (existingVideo) return json(existingVideo, 200, cors);
          }
          const up = env.BUCKET.resumeMultipartUpload(key, b.uploadId);
          const obj = await up.complete(b.parts);
          const list = await readList(env);
          const meta = clean(b.meta || {});
          list.unshift({ id, objectKey: key, filename, contentType, size: obj.size, created: new Date().toISOString(), hidden: false, poster: false, views: 0,
            title_en: meta.title_en || 'New video', title_te: meta.title_te || '', desc_en: meta.desc_en || '', desc_te: meta.desc_te || '',
            category: meta.category || 'Name reveal' });
          await writeList(env, list);
          // Keep a tiny completion marker so a browser refresh immediately after
          // upload completion cannot accidentally start the same video again.
          await env.BUCKET.put(uploadStateKey(id), JSON.stringify({
            status: 'complete', id, key, uploadId: b.uploadId, filename, videoId: id
          }), { httpMetadata: { contentType: 'application/json' } });
          return json(list[0], 200, cors);
        }
        if (req.method === 'POST' && path === '/api/admin/upload/abort') {
          const b = await req.json();
          const id = safeId(b.id);
          const key = safeVideoKey(id, b.key || `videos/${id}.mp4`);
          await env.BUCKET.resumeMultipartUpload(key, b.uploadId).abort();
          await env.BUCKET.delete(uploadStateKey(id));
          return json({ ok: true }, 200, cors);
        }
        if (req.method === 'PUT' && (m = path.match(/^\/api\/admin\/poster\/([\w-]+)$/))) {
          await env.BUCKET.put(`posters/${m[1]}.jpg`, req.body, { httpMetadata: { contentType: 'image/jpeg' } });
          const list = await readList(env);
          const v = list.find(x => x.id === m[1]);
          if (v) { v.poster = true; v.posterV = Date.now(); await writeList(env, list); }
          return json({ ok: true }, 200, cors);
        }
        if (req.method === 'PATCH' && (m = path.match(/^\/api\/admin\/videos\/([\w-]+)$/))) {
          const list = await readList(env);
          const v = list.find(x => x.id === m[1]);
          if (!v) return json({ error: 'Not found' }, 404, cors);
          Object.assign(v, clean(await req.json()));
          await writeList(env, list);
          return json(v, 200, cors);
        }
        if (req.method === 'POST' && path === '/api/admin/reorder') {
          const { ids } = await req.json();
          const list = await readList(env);
          const byId = new Map(list.map(v => [v.id, v]));
          const next = ids.map(i => byId.get(i)).filter(Boolean);
          list.forEach(v => { if (!ids.includes(v.id)) next.push(v); });
          await writeList(env, next);
          return json({ ok: true }, 200, cors);
        }
        if (req.method === 'DELETE' && (m = path.match(/^\/api\/admin\/videos\/([\w-]+)$/))) {
          const list = await readList(env);
          const video = list.find(v => v.id === m[1]);
          const objectKey = video ? (video.objectKey || `videos/${m[1]}.mp4`) : `videos/${m[1]}.mp4`;
          await env.BUCKET.delete([objectKey, `posters/${m[1]}.jpg`, uploadStateKey(m[1])]);
          await writeList(env, list.filter(v => v.id !== m[1]));
          return json({ ok: true }, 200, cors);
        }
      }
      return text('Not found', 404, cors);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500, cors);
    }
  }
};

// ---------- helpers ----------
function uploadStateKey(id) { return `uploads/${id}.json`; }
async function readUploadState(env, id) {
  const obj = await env.BUCKET.get(uploadStateKey(id));
  return obj ? await obj.json() : null;
}
async function readList(env) {
  const obj = await env.BUCKET.get(LIST_KEY);
  return obj ? await obj.json() : [];
}
async function writeList(env, list) {
  await env.BUCKET.put(LIST_KEY, JSON.stringify(list), { httpMetadata: { contentType: 'application/json' } });
}
function publicView(v) {
  return { id: v.id, title_en: v.title_en, title_te: v.title_te, desc_en: v.desc_en, desc_te: v.desc_te,
           category: v.category, poster: v.poster, posterV: v.posterV || 0 };
}
function clean(o) {
  const out = {};
  for (const k of FIELDS) if (k in o) out[k] = k === 'hidden' ? !!o[k] : String(o[k]).slice(0, 400);
  return out;
}
function safeId(s) {
  if (!/^[\w-]{4,40}$/.test(s || '')) throw new Error('Bad id');
  return s;
}
function safeFilename(value) {
  const name = String(value || 'video').split(/[\\/]/).pop().trim().slice(0, 180);
  return name || 'video';
}
function videoExtension(filename) {
  const match = String(filename || '').match(/\.([a-z0-9]{1,12})$/i);
  return match ? match[1].toLowerCase() : 'bin';
}
function safeVideoKey(id, key) {
  const value = String(key || '');
  const prefix = 'videos/' + id + '.';
  if (!value.startsWith(prefix)) throw new Error('Bad video object key');
  const extension = value.slice(prefix.length);
  if (!/^[a-z0-9]{1,12}$/i.test(extension)) throw new Error('Bad video object key');
  return value;
}
function normalizedVideoContentType(value, filename) {
  const supplied = String(value || '').split(';')[0].trim().toLowerCase();
  if (/^video\/[a-z0-9][a-z0-9.+-]*$/.test(supplied)) return supplied;
  const ext = videoExtension(filename);
  const types = {
    mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime', qt: 'video/quicktime',
    webm: 'video/webm', ogv: 'video/ogg', ogg: 'video/ogg', avi: 'video/x-msvideo',
    mkv: 'video/x-matroska', mpg: 'video/mpeg', mpeg: 'video/mpeg', m2v: 'video/mpeg',
    '3gp': 'video/3gpp', '3g2': 'video/3gpp2', wmv: 'video/x-ms-wmv', flv: 'video/x-flv',
    ts: 'video/mp2t', mts: 'video/mp2t', m2ts: 'video/mp2t', vob: 'video/dvd', asf: 'video/x-ms-asf'
  };
  return types[ext] || 'application/octet-stream';
}
function isAdmin(req, env, url) {
  const h = req.headers.get('Authorization') || '';
  const given = h.startsWith('Bearer ') ? h.slice(7) : '';
  const want = env.ADMIN_PASSWORD || '';
  if (!want || given.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= given.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}
async function createPreviewSignature(id, expires, env) {
  const secret = env.ADMIN_PASSWORD || '';
  if (!secret) throw new Error('Admin password is not configured');
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const bytes = new Uint8Array(await crypto.subtle.sign(
    'HMAC', key, new TextEncoder().encode(id + '.' + expires)
  ));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
async function validPreviewSignature(id, expires, signature, env) {
  if (!Number.isSafeInteger(expires) || expires < Date.now() || expires > Date.now() + 16 * 60 * 1000) return false;
  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = await createPreviewSignature(id, expires, env);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}
function allowedOrigins(env) {
  return (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
}
function isAllowedWebsiteOrigin(req, env) {
  const origin = req.headers.get('Origin') || '';
  return allowedOrigins(env).includes(origin);
}
function corsHeaders(req, env) {
  const origin = req.headers.get('Origin') || '';
  const list = allowedOrigins(env);
  const allow = list.length === 0 ? '*' : (list.includes(origin) ? origin : list[0]);
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization,Content-Type,Range',
    'Access-Control-Expose-Headers': 'Content-Range,Content-Length,Accept-Ranges',
    'Vary': 'Origin'
  };
}
// Videos play only when the page asking is our own site (stops pasting the link in a new tab / other sites).
function refererOk(req, env) {
  const ref = req.headers.get('Referer');
  const list = allowedOrigins(env);
  if (!ref || list.length === 0) return true;
  try { return list.includes(new URL(ref).origin); } catch { return false; }
}
async function streamObject(req, env, key, type, cors) {
  const range = req.headers.get('Range');
  const head = await env.BUCKET.head(key);
  if (!head) return text('Not found', 404, cors);
  const size = head.size;
  const base = { ...cors, 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600',
                 'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff' };
  const m = range && range.match(/bytes=(\d*)-(\d*)/);
  if (m) {
    let start = m[1] === '' ? size - parseInt(m[2], 10) : parseInt(m[1], 10);
    let end = m[2] === '' || m[1] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
    if (isNaN(start) || start < 0 || start >= size || end < start) {
      return new Response(null, { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}` } });
    }
    const obj = await env.BUCKET.get(key, { range: { offset: start, length: end - start + 1 } });
    return new Response(obj.body, { status: 206, headers: { ...base, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) } });
  }
  const obj = await env.BUCKET.get(key);
  return new Response(obj.body, { headers: { ...base, 'Content-Length': String(size) } });
}
function json(data, status, cors, cache) {
  return new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': cache || 'no-store' } });
}
function text(t, status, cors) {
  return new Response(t, { status, headers: { ...cors, 'Content-Type': 'text/plain' } });
}
