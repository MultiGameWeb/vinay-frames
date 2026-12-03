# Vinay Frames: setup (one time, ~15 min)

Website: GitHub Pages (this repo). Videos: Cloudflare R2. API: one Cloudflare Worker.
Nothing here touches your other Cloudflare projects (sitecraft-ai etc).

## 1. Upload these files to GitHub
Repo `MultiGameWeb/vinay-frames` → **Add file → Upload files** → drag everything from the zip
(`index.html`, `admin.html`, `config.js`, `media/`, `worker/`, `SETUP.md`) → **Commit changes**.

## 2. Create the video bucket
Cloudflare → **Storage & databases → R2 Object Storage → Create bucket**
Name: `vinay-frames-videos` → Create.

## 3. Create the Worker (API)
Cloudflare → **Compute → Workers & Pages → Create → Start with Hello World**
- Name: `vinay-frames-api` → **Deploy**
- **Edit code** → delete everything → paste all of `worker/src/index.js` → **Deploy**
- Worker → **Settings → Bindings → Add → R2 bucket**
  - Variable name: `BUCKET`  ·  Bucket: `vinay-frames-videos`
- Worker → **Settings → Variables and Secrets → Add**
  - Type **Text** · Name `ALLOWED_ORIGINS` · Value `https://multigameweb.github.io`
  - Type **Secret** · Name `ADMIN_PASSWORD` · Value: your own strong password
- Copy the Worker address, like `https://vinay-frames-api.xxxx.workers.dev`

## 4. Connect website to the Worker
GitHub → open `config.js` → ✏️ edit → paste the address:
```js
window.VF_API = 'https://vinay-frames-api.xxxx.workers.dev';
```
Commit. Wait 1 minute for GitHub Pages.

## 5. Use it
- Website: https://multigameweb.github.io/vinay-frames/
- Admin (upload / hide / delete / reorder / edit): https://multigameweb.github.io/vinay-frames/admin.html

Until the first video is uploaded, the website shows the 2 built-in preview videos.

## Cost
R2: 10 GB storage free each month, then about $0.015 per GB. Watching videos (bandwidth) is free.
Full LED videos are ~200–300 MB each: ~35 videos fit in the free 10 GB.
