// Vinay Frames API — Cloudflare Worker + R2
// Public:  GET /api/videos, GET /api/stream/:id, GET /api/poster/:id
// Admin (Authorization: Bearer <ADMIN_PASSWORD>):
//   GET    /api/admin/videos
//   POST   /api/admin/upload/start      {filename, size}
//   PUT    /api/admin/upload/part?id=&uploadId=&part=N   (raw bytes, <= 90 MB)
//   POST   /api/admin/upload/complete   {id, uploadId, parts:[{partNumber,etag}], meta:{...}}
//   POST   /api/admin/upload/abort      {id, uploadId}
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
        return streamObject(req, env, `videos/${v.id}.mp4`, 'video/mp4', cors);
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
        if (req.method === 'POST' && path === '/api/admin/upload/start') {
          const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
          const up = await env.BUCKET.createMultipartUpload(`videos/${id}.mp4`, { httpMetadata: { contentType: 'video/mp4' } });
          return json({ id, uploadId: up.uploadId }, 200, cors);
        }
        if (req.method === 'PUT' && path === '/api/admin/upload/part') {
          const id = safeId(url.searchParams.get('id'));
          const n = parseInt(url.searchParams.get('part'), 10);
          const up = env.BUCKET.resumeMultipartUpload(`videos/${id}.mp4`, url.searchParams.get('uploadId'));
          const part = await up.uploadPart(n, req.body);
          return json({ partNumber: part.partNumber, etag: part.etag }, 200, cors);
        }
        if (req.method === 'POST' && path === '/api/admin/upload/complete') {
          const b = await req.json();
          const id = safeId(b.id);
          const up = env.BUCKET.resumeMultipartUpload(`videos/${id}.mp4`, b.uploadId);
          const obj = await up.complete(b.parts);
          const list = await readList(env);
          const meta = clean(b.meta || {});
          list.unshift({ id, size: obj.size, created: new Date().toISOString(), hidden: false, poster: false, views: 0,
            title_en: meta.title_en || 'New video', title_te: meta.title_te || '', desc_en: meta.desc_en || '', desc_te: meta.desc_te || '',
            category: meta.category || 'Name reveal' });
          await writeList(env, list);
          return json(list[0], 200, cors);
        }
        if (req.method === 'POST' && path === '/api/admin/upload/abort') {
          const b = await req.json();
          await env.BUCKET.resumeMultipartUpload(`videos/${safeId(b.id)}.mp4`, b.uploadId).abort();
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
          await env.BUCKET.delete([`videos/${m[1]}.mp4`, `posters/${m[1]}.jpg`]);
          await writeList(env, (await readList(env)).filter(v => v.id !== m[1]));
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
function isAdmin(req, env, url) {
  const h = req.headers.get('Authorization') || '';
  const given = h.startsWith('Bearer ') ? h.slice(7) : '';
  const want = env.ADMIN_PASSWORD || '';
  if (!want || given.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= given.charCodeAt(i) ^ want.charCodeAt(i);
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
