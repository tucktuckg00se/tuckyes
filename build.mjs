// Builds tuckyes.com from the markdown files in content/ into dist/.
//
//   npm run build              normal build (pulls Letterboxd + GitHub stats)
//   npm run build -- --offline skip the network, build from content only
//
// Nothing in here needs editing for day-to-day use. Write posts in
// content/posts, recipes in content/cookbook, and push.

import { readFile, writeFile, readdir, mkdir, cp, rm, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { marked } from 'marked';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONTENT = path.join(ROOT, 'content');
const OUT = path.join(ROOT, 'dist');
const OFFLINE = process.argv.includes('--offline');
const NOW = new Date();

marked.setOptions({ gfm: true });

// ---------- small helpers ----------

const exists = p => access(p).then(() => true, () => false);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const unquote = s => s.trim().replace(/^(['"])(.*)\1$/, '$2');
const list = v => (Array.isArray(v) ? v : v ? [v] : []).filter(Boolean);
const warn = msg => console.warn('  ! ' + msg);
const slugify = s => s.toLowerCase().replace(/\.md$/, '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'untitled';
const isHidden = d => /^(true|yes|1)$/i.test(String(d.hidden || ''));
const splitPipe = s => String(s).split('|').map(x => x.trim());

// Front matter: the simple YAML that Obsidian's properties write.
function parse(src) {
  const data = {};
  let body = src;
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
  if (m) {
    body = src.slice(m[0].length);
    let key = null;
    for (const raw of m[1].split(/\r?\n/)) {
      if (!raw.trim() || raw.trim().startsWith('#')) continue;
      const item = /^\s*-\s*(.*)$/.exec(raw);
      if (item && key) {
        if (!Array.isArray(data[key])) data[key] = data[key] ? [data[key]] : [];
        if (item[1].trim()) data[key].push(unquote(item[1]));
        continue;
      }
      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw);
      if (kv) {
        key = kv[1];
        // "layout:   # big, row, ..." is a YAML comment, not the value. Only a
        // # with a space after it counts, so "#030304" stays a color.
        const v = /^['"]/.test(kv[2]) ? kv[2] : kv[2].replace(/(^|\s)#(\s.*)?$/, '');
        data[key] = v.trim() === '' ? '' : unquote(v);
      }
    }
  }
  return { data, body: body.trim() };
}

// "antenna.jpg" means content/media/antenna.jpg; "assets/..." stays as is.
function src(p, rel) {
  if (!p) return '';
  if (/^https?:\/\//.test(p)) return p;
  p = p.replace(/^\/+/, '');
  if (!p.includes('/')) p = 'media/' + p;
  return rel + p.split('/').map(encodeURIComponent).join('/');
}

// ---------- images ----------
// Photos in content/media are never changed. The build writes web-sized
// copies to dist/media (at most FULL px on the long edge) and small square
// thumbnails to dist/media/_thumbs/<size>/ for tiles, so a 3 MB photo used as
// a 60px friend tile costs a few KB. Without sharp it just copies the files.
const FULL = 1600;
const RASTER = /\.(jpe?g|png|webp|avif|tiff?)$/i;
const thumbJobs = new Map();
const sharp = await import('sharp').then(m => m.default, () => { warn('sharp is not installed; copying images at full size'); return null; });

// Width and height of each photo in content/media, read before any HTML is
// written so <img> tags can carry their size and the page doesn't jump while
// photos load. Rotated phone photos (EXIF orientation 5-8) swap the two.
const dims = new Map();
async function readDims() {
  const from = path.join(CONTENT, 'media');
  if (!sharp || !(await exists(from))) return;
  const names = (await readdir(from, { withFileTypes: true })).filter(e => e.isFile() && RASTER.test(e.name)).map(e => e.name);
  await Promise.all(names.map(async name => {
    try {
      const { width, height, orientation } = await sharp(path.join(from, name)).metadata();
      if (width && height) dims.set(name, orientation >= 5 ? { w: height, h: width } : { w: width, h: height });
    } catch { /* buildMedia warns about unreadable files */ }
  }));
}
const dimsOf = p => {
  const name = String(p || '').replace(/^\/+/, '').replace(/^media\//, '');
  return name.includes('/') ? null : dims.get(name) || null;
};
function thumb(p, size, rel) {
  if (!p || /^https?:\/\//.test(p) || p.replace(/^\/+/, '').includes('/') || !RASTER.test(p)) return src(p, rel);
  const out = `_thumbs/${size}/${p.replace(/\.[^.]+$/, '')}.webp`;
  thumbJobs.set(out, { file: p, size });
  return src(`media/${out}`, rel);
}
async function buildMedia() {
  const from = path.join(CONTENT, 'media'), to = path.join(OUT, 'media');
  await mkdir(to, { recursive: true });
  const names = (await exists(from)) ? (await readdir(from, { withFileTypes: true })).filter(e => e.isFile()).map(e => e.name) : [];
  await Promise.all(names.map(async name => {
    const a = path.join(from, name), b = path.join(to, name);
    if (!sharp || !RASTER.test(name)) return cp(a, b);
    try {
      const img = sharp(a, { failOn: 'none' }).rotate();
      const { w = 0, h = 0 } = dims.get(name) || {};
      const bytes = (await readFile(a)).length;
      if (Math.max(w, h) <= FULL && bytes <= 400_000) return cp(a, b);
      const resized = img.resize({ width: FULL, height: FULL, fit: 'inside', withoutEnlargement: true });
      const ext = name.split('.').pop().toLowerCase();
      const outBuf = await (ext === 'png' ? resized.png({ compressionLevel: 9, palette: true, quality: 90 })
        : ext === 'webp' ? resized.webp({ quality: 82 })
        : ext === 'avif' ? resized.avif({ quality: 60 })
        : resized.jpeg({ quality: 82, mozjpeg: true })).toBuffer();
      await writeFile(b, outBuf.length < bytes ? outBuf : await readFile(a));
    } catch (e) { warn(`${name}: could not resize (${e.message}); copied as is`); await cp(a, b); }
  }));
  await Promise.all([...thumbJobs].map(async ([out, { file, size }]) => {
    const a = path.join(from, file), b = path.join(to, out);
    if (!(await exists(a))) return;
    await mkdir(path.dirname(b), { recursive: true });
    if (!sharp) return cp(a, b);
    try { await sharp(a, { failOn: 'none' }).rotate().resize(size, size, { fit: 'cover', position: 'attention' }).webp({ quality: 80 }).toFile(b); }
    catch (e) { warn(`${file}: no thumbnail (${e.message})`); await cp(a, b); }
  }));
}

// Obsidian hides %% comments %% when reading a note, so the site does too.
const stripComments = text => String(text || '').replace(/%%[\s\S]*?%%/g, '');

// Markdown with Obsidian extras: ![[image.png]] embeds and [[links]].
function md(text, rel, { inline = false } = {}) {
  const t = stripComments(text)
    .replace(/!\[\[([^\]|]+?)(?:\|([^\]]*))?\]\]/g, (_, file, alt) => `![${(alt && !/^\d+$/.test(alt)) ? alt : ''}](${src(file.trim(), rel)})`)
    .replace(/\[\[([^\]|]+?)(?:\|([^\]]*))?\]\]/g, (_, page, label) => label || page);
  return inline ? marked.parseInline(t) : marked.parse(t);
}

const plain = text => stripComments(text)
  .replace(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g, '')
  .replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_, a, b) => b || a)
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/[*_`>#]/g, '').replace(/\s+/g, ' ').trim();

const fmtDate = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const isoDate = d => d.toISOString().slice(0, 10);

// --ar on the figure is the photo's shape (width / height), for layouts that
// keep photos uncropped. Thumbnails are square crops, so they skip it.
function photo(file, alt, rel, size = 0, cls = '') {
  const full = src(file, rel), shown = size ? thumb(file, size, rel) : full;
  const d = shown === full ? dimsOf(file) : null;
  const attrs = (cls ? ` class="${cls}"` : '') + (d ? ` style="--ar:${+(d.w / d.h).toFixed(4)}"` : '');
  return `<figure${attrs}><button type="button"><img src="${esc(shown)}"${shown !== full ? ` data-full="${esc(full)}"` : ''}${d ? ` width="${d.w}" height="${d.h}"` : ''} alt="${esc(alt)}" loading="lazy" onerror="this.closest('figure').classList.add('gone')"></button></figure>`;
}
function photos(items, rel) {
  if (!items.length) return '';
  return `<div class="photos">${items.map(s => { const [f, a = ''] = splitPipe(s); return photo(f, a, rel); }).join('')}</div>`;
}

// ---------- photo sets in posts ----------
// Photos on lines of their own, with only blank lines between them, show
// together as a set. A set's layout comes from an Obsidian callout around it
// ("> [!row]"), else "layout:" at the top of the post, else how many photos
// it has: 1 big, 2-3 a row, 4 or more a grid.
const LAYOUTS = ['big', 'row', 'grid', 'carousel', 'mosaic'];
const IMAGE = /\.(jpe?g|png|webp|avif|gif|svg)$/i;
const EMBED = /!\[\[([^\]|]+?)(?:\|([^\]]*))?\]\]|!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

// The photos on a line, or null if the line has anything else on it.
function photoLine(line) {
  const items = [];
  let other = false;
  const rest = line.replace(EMBED, (m, file, alt, mdAlt, url) => {
    if (file && !IMAGE.test(file.trim())) { other = true; return m; } // ![[Some note]] isn't a photo
    const a = file ? (alt && !/^\d+(x\d+)?$/.test(alt.trim()) ? alt.trim() : '') : mdAlt;
    items.push({ file: (file || url).trim(), alt: a });
    return '';
  });
  return items.length && !other && !rest.trim() ? items : null;
}

function pickLayout(name, count) {
  let l = String(name || '').trim().toLowerCase();
  if (!LAYOUTS.includes(l)) l = count <= 1 ? 'big' : count <= 3 ? 'row' : 'grid';
  if (count === 1) return 'big';
  if (l === 'mosaic' && count < 3) return 'row';
  return l;
}

// Splits a set into rows of at most 3 that are as even as possible: 4 is 2+2, 5 is 3+2.
function rowsOf3(items) {
  const rows = [];
  for (let k = 0, left = Math.ceil(items.length / 3); left > 0; left--) {
    const n = Math.ceil((items.length - k) / left);
    rows.push(items.slice(k, k += n));
  }
  return rows;
}

function renderSet(items, layout, rel, caption = '') {
  if (!items.length) return '';
  const l = pickLayout(layout, items.length);
  const fig = (it, cls = '') => photo(it.file, it.alt, rel, 0, cls);
  let inner, style = '';
  if (l === 'row') {
    inner = rowsOf3(items).map(r => `<div class="line">${r.map(it => fig(it)).join('')}</div>`).join('');
  } else if (l === 'mosaic') {
    // A 6-column grid. The first photo takes 4 columns and 2 rows with two
    // small ones stacked beside it; the rest go underneath in rows of 3, or
    // of 2 (wider tiles) so no row is left with one. With exactly 4, the big
    // photo goes across the top and the other 3 sit under it.
    if (items.length === 4) inner = fig(items[0], 'top') + items.slice(1).map(it => fig(it)).join('');
    else inner = fig(items[0]) + items.slice(1, 3).map(it => fig(it)).join('')
      + rowsOf3(items.slice(3)).map(r => r.map(it => fig(it, r.length === 2 ? 'w3' : '')).join('')).join('');
  } else {
    inner = items.map(it => fig(it)).join('');
    if (l === 'carousel') {
      // The frame takes the first photo's shape, kept between 4:5 and 16:9.
      const d = dimsOf(items[0].file);
      style = ` style="--frame:${d ? +Math.min(16 / 9, Math.max(0.8, d.w / d.h)).toFixed(4) : 1.3333}"`;
    }
  }
  const cap = caption ? `<p class="set-cap">${md(caption, rel, { inline: true })}</p>` : '';
  return `<div class="photos ${l}"${style}>${inner}</div>${cap}`;
}

// A post's body with its photo sets laid out. Text between sets goes through
// md() as usual; photos in the middle of a sentence stay where they are.
function postBody(text, rel, layout, extra = []) {
  const lines = stripComments(text).split(/\r?\n/);
  const out = [];
  let buf = [], set = null, fence = null;
  const flushText = () => { if (buf.join('').trim()) out.push(md(buf.join('\n'), rel)); buf = []; };
  const flushSet = () => { if (set) out.push(renderSet(set, layout, rel)); set = null; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) { buf.push(line); if (line.trim().startsWith(fence)) fence = null; continue; }
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) { flushSet(); fence = f[1]; buf.push(line); continue; }

    // > [!row] Optional caption
    // > ![[a.jpg]]
    const call = /^\s*>\s*\[!([A-Za-z]+)\][+-]?\s*(.*)$/.exec(line);
    if (call && LAYOUTS.includes(call[1].toLowerCase())) {
      const head = photoLine(call[2]);
      const items = head || [], words = [];
      for (; i + 1 < lines.length && /^\s*>/.test(lines[i + 1]); i++) {
        const inner = lines[i + 1].replace(/^\s*>\s?/, '');
        const ps = photoLine(inner);
        if (ps) items.push(...ps); else words.push(inner);
      }
      flushSet(); flushText();
      out.push(renderSet(items, call[1], rel, head ? '' : call[2].trim()));
      if (words.join('').trim()) out.push(md(words.join('\n'), rel));
      continue;
    }

    const ps = photoLine(line);
    if (ps) { if (!set) { flushText(); set = []; } set.push(...ps); continue; }
    if (set && !line.trim()) continue;
    flushSet();
    buf.push(line);
  }
  flushSet(); flushText();
  if (extra.length) out.push(renderSet(extra, layout, rel));
  return out.join('');
}

async function readDir(dir) {
  if (!(await exists(dir))) return [];
  const names = (await readdir(dir)).filter(n => n.endsWith('.md') && !n.startsWith('_') && !n.startsWith('.'));
  const items = await Promise.all(names.map(async name => ({ name, ...parse(await readFile(path.join(dir, name), 'utf8')) })));
  return items.filter(it => !isHidden(it.data));
}
const readText = p => readFile(path.join(CONTENT, p), 'utf8').catch(() => '');
const lines = text => text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => l.replace(/^[-*]\s+/, ''));

function dated(items) {
  return items.map(n => {
    const raw = n.data.date || (/^(\d{4}-\d{2}-\d{2})/.exec(n.name) || [])[1];
    const date = raw ? new Date(String(raw).slice(0, 10) + 'T00:00:00Z') : null;
    if (!date || isNaN(date)) warn(`${n.name} has no date; add "date: YYYY-MM-DD" at the top`);
    return { ...n, date: date && !isNaN(date) ? date : new Date(0), slug: slugify(n.name) };
  }).sort((a, b) => b.date - a.date || b.name.localeCompare(a.name));
}

// ---------- content ----------

async function loadSite() {
  const { data } = parse(await readFile(path.join(CONTENT, 'site.md'), 'utf8'));
  return {
    name: data.name || 'Tucker',
    fullName: data.full_name || data.name || 'Tucker',
    url: (data.url || 'https://tuckyes.com').replace(/\/$/, ''),
    email: data.email || '',
    portrait: data.portrait || '',
    github: data.github || '',
    letterboxd: data.letterboxd || '',
    headline: data.headline || '',
    description: data.description || '',
    location: data.location || '',
    weather: (() => {
      if (!data.weather) return null;
      const [lat, lon] = String(data.weather).split(',').map(Number);
      if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return { lat, lon };
      warn('weather in site.md should be "latitude, longitude", like "47.42, -120.31"');
      return null;
    })(),
    mood: data.mood || '',
    comments: (() => {
      const v = String(data.comments || '').trim().toLowerCase();
      if (v && v !== 'email' && v !== 'github') warn(`comments in site.md should be "email" or "github", not "${data.comments}"; using email`);
      return v === 'github' ? 'github' : 'email';
    })(),
    playlist: data.playlist || '',
    song: data.song || '',
    songTitle: data.song_title || '',
    details: list(data.details).map(splitPipe).map(([label, value = '']) => ({ label, value })),
    effect: /^(none|off|false)$/i.test(data.background_effect || '') ? 'none' : /^(grain|stars)$/i.test(data.background_effect || '') ? data.background_effect.toLowerCase() : 'pixels',
    bgColor: data.background_color || '#030304',
    bgDots: data.background_dots || '',
    bgImage: data.background_image || '',
    postsOnProfile: parseInt(data.posts_on_profile, 10) || 8,
    filmsToShow: Number.isNaN(parseInt(data.films_to_show, 10)) ? 4 : parseInt(data.films_to_show, 10),
  };
}

// Recipes are one note each, like in Obsidian. A subfolder of content/cookbook
// is a category ("cookbook/Soups/Pho.md"). The file name is the title.
async function readRecipes(dir) {
  if (!(await exists(dir))) return [];
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) {
      for (const it of await readDir(path.join(dir, entry.name))) out.push({ ...it, category: it.data.category || entry.name });
    } else if (entry.name.endsWith('.md')) {
      const it = parse(await readFile(path.join(dir, entry.name), 'utf8'));
      if (!isHidden(it.data)) out.push({ name: entry.name, ...it, category: it.data.category || '' });
    }
  }
  return out;
}

function loadRecipes(items) {
  const used = new Set();
  return items.map(r => {
    let body = r.body;
    let title = r.data.title;
    const h1 = /^#\s+(.+)\s*$/m.exec(body);
    if (!title && h1 && body.trimStart().startsWith('#')) title = h1[1].trim();
    if (h1 && title && h1[1].trim() === title) body = body.replace(h1[0], '').trim();
    title = title || r.name.replace(/\.md$/, '');
    let slug = slugify(r.name);
    if (used.has(slug)) slug = `${slug}-${slugify(r.category || 'more')}`;
    used.add(slug);
    return { ...r, title, body, slug };
  }).sort((a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }));
}

// ---------- things pulled from elsewhere ----------

async function getJSON(url, headers = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': 'tuckyes-build', ...headers }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${res.status} from ${url}`);
  return res.json();
}

// The repo this site lives in, as "owner/repo". GitHub Actions says so in
// GITHUB_REPOSITORY; on your computer it comes from the git remote.
function siteRepo() {
  if (/^[\w.-]+\/[\w.-]+$/.test(process.env.GITHUB_REPOSITORY || '')) return process.env.GITHUB_REPOSITORY;
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return (/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url) || [])[1] || null;
  } catch { return null; }
}

// Comments left as GitHub issues through .github/ISSUE_TEMPLATE/comment.yml.
// Only issues with both the "comment" and "approved" labels show, so nothing
// goes up until Tucker adds "approved". Uses GitHub's own sanitized HTML for
// the text (never md(), which would let raw HTML from strangers through).
async function githubComments(repo) {
  const headers = { Accept: 'application/vnd.github.full+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  let issues = [];
  for (let page = 1; page <= 3; page++) {
    const batch = await getJSON(`https://api.github.com/repos/${repo}/issues?labels=comment,approved&state=all&per_page=100&page=${page}`, headers);
    issues = issues.concat(batch);
    if (batch.length < 100) break;
  }
  return issues.filter(i => !i.pull_request && i.user).map(i => ({
    name: i.user.login,
    link: i.user.html_url,
    avatar: i.user.avatar_url ? `${i.user.avatar_url}${i.user.avatar_url.includes('?') ? '&' : '?'}s=160` : '',
    date: new Date(i.created_at),
    // the issue form puts its field label at the top as a heading; drop it
    html: String(i.body_html || '').replace(/^\s*<h3[^>]*>\s*Your comment\s*<\/h3>\s*/i, '').trim(),
  })).filter(c => c.html);
}

async function githubStats(repo) {
  const headers = { Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  let releases = [];
  for (let page = 1; page <= 3; page++) {
    const batch = await getJSON(`https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`, headers);
    releases = releases.concat(batch);
    if (batch.length < 100) break;
  }
  const stable = releases.find(r => !r.draft && !r.prerelease);
  const downloads = releases.reduce((sum, r) => sum + (r.assets || []).reduce((s, a) => s + (a.download_count || 0), 0), 0);
  return stable ? { tag: stable.tag_name, date: new Date(stable.published_at), url: stable.html_url, downloads } : null;
}

const decode = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

async function letterboxdFilms(user, count) {
  const res = await fetch(`https://letterboxd.com/${user}/rss/`, { headers: { 'User-Agent': 'tuckyes-build' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${res.status} from Letterboxd`);
  const xml = await res.text();
  const tag = (s, t) => { const m = new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(s); return m ? decode(m[1]).trim() : ''; };
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)]
    .map(m => m[1])
    .map(s => ({ title: tag(s, 'letterboxd:filmTitle'), year: tag(s, 'letterboxd:filmYear'), rating: parseFloat(tag(s, 'letterboxd:memberRating')), link: tag(s, 'link') }))
    .filter(f => f.title)
    .slice(0, count);
}

// Newest songs on the playlist, read (never changed) through Spotify's API.
// Needs SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET and SPOTIFY_REFRESH_TOKEN
// (GitHub repo secrets). Spotify only lets new apps read a playlist as its
// owner, so the refresh token comes from logging in once: tools/spotify-login.mjs.
// Spotify adds songs to the end, so this reads the end and flips it.
async function spotifyNewest(url, count) {
  const id = (/open\.spotify\.com\/(?:intl-[a-z]+\/)?playlist\/([A-Za-z0-9]+)/.exec(url || '') || [])[1];
  const { SPOTIFY_CLIENT_ID: cid, SPOTIFY_CLIENT_SECRET: secret, SPOTIFY_REFRESH_TOKEN: refresh } = process.env;
  if (!id || !cid || !secret) return null;
  const tok = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${cid}:${secret}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: refresh ? `grant_type=refresh_token&refresh_token=${encodeURIComponent(refresh)}` : 'grant_type=client_credentials',
    signal: AbortSignal.timeout(15000),
  });
  if (!tok.ok) throw new Error(`${tok.status} getting a Spotify token`);
  const auth = { Authorization: `Bearer ${(await tok.json()).access_token}` };
  // Spotify renamed /tracks to /items for newer apps; try the new name first.
  let base = `https://api.spotify.com/v1/playlists/${id}/items`, first;
  try { first = await getJSON(`${base}?limit=1`, auth); }
  catch (e) {
    base = `https://api.spotify.com/v1/playlists/${id}/tracks`;
    try { first = await getJSON(`${base}?limit=1`, auth); }
    catch (e2) { throw new Error(`${e.message}; ${e2.message}${refresh ? '' : ' (no SPOTIFY_REFRESH_TOKEN; run tools/spotify-login.mjs)'}`); }
  }
  const offset = Math.max(0, (first.total || 0) - count);
  const page = await getJSON(`${base}?limit=${count}&offset=${offset}`, auth);
  return (page.items || [])
    .map(it => ({ added: it.added_at, t: it.item || it.track }))
    .filter(x => x.t && x.t.id && x.t.type !== 'episode')
    .map(x => ({ id: x.t.id, title: x.t.name, artists: (x.t.artists || []).map(a => a.name).join(', '), added: x.added }))
    .reverse();
}

// Spotify share links become embeds: open.spotify.com/playlist/ID -> /embed/playlist/ID
function spotifyEmbed(url) {
  const m = /open\.spotify\.com\/(?:intl-[a-z]+\/)?(playlist|album|track|artist|episode|show)\/([A-Za-z0-9]+)/.exec(url || '');
  return m ? { embed: `https://open.spotify.com/embed/${m[1]}/${m[2]}?utm_source=generator&theme=0`, link: `https://open.spotify.com/${m[1]}/${m[2]}` } : null;
}

const stars = r => (!r || isNaN(r)) ? '' : '★'.repeat(Math.floor(r)) + (r % 1 ? '½' : '');

// ---------- rendering ----------

function renderStatus(latest) {
  if (!latest) return '';
  const days = (NOW - latest.date) / 86400000;
  return days <= 2
    ? `<p class="online"><span class="dot" aria-hidden="true"></span>Online now!</p>`
    : `<p class="login">Last login: ${fmtDate(latest.date)}</p>`;
}

// Photos listed under "images:" at the top of a post become one more set.
const listedPhotos = n => list(n.data.images).concat(list(n.data.image)).map(s => { const [file, alt = ''] = splitPipe(s); return { file, alt }; });

function renderPost(n, rel) {
  const mood = n.data.mood ? ` <span class="post-mood">mood: ${esc(n.data.mood)}</span>` : '';
  return `<article class="post" id="${esc(n.slug)}"><p class="post-when"><time datetime="${isoDate(n.date)}">${fmtDate(n.date)}</time>${mood}</p><div class="post-body">${postBody(n.body, rel, n.data.layout, listedPhotos(n))}</div></article>`;
}

function renderMade(items, stats, rel) {
  return items.map((it, i) => {
    const d = it.data;
    const pics = list(d.images);
    const st = d.github && stats[d.github];
    const statLine = st ? `<p class="stats">Latest release <a href="${esc(st.url)}">${esc(st.tag)}</a>, ${fmtDate(st.date)}. Downloaded ${st.downloads.toLocaleString('en-US')} times so far.</p>` : '';
    const link = d.link ? ` <a href="${esc(d.link)}">${esc(d.link_text || 'Take a look.')}</a>` : '';
    let body = md(it.body, rel);
    if (link) body = /<\/p>\s*$/.test(body) ? body.replace(/<\/p>\s*$/, `${link}</p>`) : body + `<p>${link.trim()}</p>`;
    const title = d.title || it.name.replace(/\.md$/, '');
    let thumb;
    if (pics.length) {
      const [f, a = ''] = splitPipe(pics[0]);
      thumb = `<div class="photos thumb">${photo(f, a || title, rel, 180)}</div>`;
    } else {
      thumb = `<div class="tile t${i % 6}" aria-hidden="true">${esc(d.short || title)}</div>`;
    }
    const more = pics.length > 1 ? photos(pics.slice(1), rel) : '';
    return `<article class="made" id="made-${esc(slugify(it.name))}">${thumb}<div class="made-text"><h3>${esc(title)}</h3>${body}${statLine}${more}</div></article>`;
  }).join('\n');
}

function renderFriends(friends, rel, max = 8) {
  return `<ol class="top8">${friends.slice(0, max).map(([name, link = '', pic = ''], i) => {
    const img = pic ? `<img src="${esc(thumb(pic, 160, rel))}" alt="" loading="lazy" onerror="this.remove()">` : '';
    const inner = `<span class="tile t${i % 6}">${img}<span class="tile-name">${esc(name.slice(0, 1).toUpperCase())}</span></span><span class="label">${esc(name)}</span>`;
    return `<li>${link ? `<a href="${esc(link)}">${inner}</a>` : `<span>${inner}</span>`}</li>`;
  }).join('')}</ol>`;
}

function renderInterests(text, films, rel) {
  const rows = text.split(/\r?\n/).map(l => /^\s*[-*]\s+\*\*(.+?)\*\*\s*[:\-–—]?\s*(.*)$/.exec(l)).filter(Boolean).map(([, k, v]) => [k, md(v, rel, { inline: true })]);
  if (films.length) {
    const recent = `Recently watched:<ul class="watched">${films.map(f => `<li><a href="${esc(f.link)}">${esc(f.title)}</a>${f.year ? ` (${esc(f.year)})` : ''}${stars(f.rating) ? ` <span class="stars" aria-label="${f.rating} out of 5">${stars(f.rating)}</span>` : ''}</li>`).join('')}</ul>`;
    const row = rows.find(([k]) => /movie|film/i.test(k));
    if (row) row[1] += `<br>${recent}`; else rows.push(['Movies', recent]);
  }
  return rows.map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td>${v}</td></tr>`).join('');
}

const renderDetails = details => details.map(({ label, value }) => `<tr><th scope="row">${esc(label)}</th><td>${esc(value)}</td></tr>`).join('');

// Comments come in two kinds, both shaped { name, link, avatar, date, html }:
// ones Tucker pasted into content/comments, and approved GitHub issues.
function renderComments(comments) {
  if (!comments.length) return '<p class="empty">No comments yet. Be the first.</p>';
  return comments.map(c => {
    const name = esc(c.name || 'Someone');
    const pic = c.avatar ? `<img src="${esc(c.avatar)}" width="80" height="80" alt="" loading="lazy">` : '';
    const label = pic ? `${pic}<span>${name}</span>` : name;
    const who = c.link ? `<a href="${esc(c.link)}">${label}</a>` : label;
    return `<div class="comment"><div class="who">${who}</div><div class="said"><p class="when">${fmtDate(c.date)}</p>${c.html}</div></div>`;
  }).join('');
}

function renderRecipeList(recipes, rel) {
  return `<ul class="recipes">${recipes.map(r => `<li><a href="${rel}cookbook/${esc(r.slug)}.html">${esc(r.title)}</a></li>`).join('')}</ul>`;
}

const categoriesOf = recipes => [...new Set(recipes.map(r => r.category))]
  .sort((a, b) => (a === '') - (b === '') || a.localeCompare(b, 'en', { sensitivity: 'base' }));

// The full cookbook page: grouped by category when there are categories.
function renderCookbook(recipes, rel) {
  const cats = categoriesOf(recipes);
  if (cats.length === 1 && cats[0] === '') return renderRecipeList(recipes, rel);
  return cats.map(c => `<h3 class="cat" id="cat-${esc(slugify(c || 'more'))}">${esc(c || 'Everything else')}</h3>${renderRecipeList(recipes.filter(r => r.category === c), rel)}`).join('');
}

// The box on the profile: the whole list while it's short, then a summary.
function renderCookbookBox(recipes, rel, max = 15) {
  if (recipes.length <= max) return renderCookbook(recipes, rel);
  const cats = categoriesOf(recipes);
  const all = `<p class="viewall"><a href="${rel}cookbook/">See all ${recipes.length} recipes</a></p>`;
  if (cats.length === 1 && cats[0] === '') return renderRecipeList(recipes.slice(0, max), rel) + all;
  return `<ul class="recipes">${cats.map(c => `<li><a href="${rel}cookbook/#cat-${esc(slugify(c || 'more'))}">${esc(c || 'Everything else')}</a> (${recipes.filter(r => r.category === c).length})</li>`).join('')}</ul>${all}`;
}

function renderRecipe(r, rel) {
  const d = r.data;
  const facts = [d.serves && `Serves ${esc(d.serves)}`, d.time && esc(d.time)].filter(Boolean).join(' | ');
  const pic = d.photo ? photos([`${d.photo} | ${r.title}`], rel) : '';
  return `<article class="box recipe"><h2>${esc(r.title)}</h2>${facts ? `<p class="facts">${facts}</p>` : ''}${pic}<div class="recipe-body">${md(r.body, rel)}</div></article>`;
}

function feed(site, posts) {
  const items = posts.slice(0, 30).map(n => {
    const link = `${site.url}/posts/#${n.slug}`;
    const html = postBody(n.body, site.url + '/', n.data.layout, listedPhotos(n));
    const t = plain(n.body);
    const title = (t.length > 80 ? t.slice(0, 77).replace(/\s+\S*$/, '') + '...' : t) || fmtDate(n.date);
    return `<item><title>${esc(title)}</title><link>${link}</link><guid isPermaLink="true">${link}</guid><pubDate>${n.date.toUTCString()}</pubDate><description><![CDATA[${html}]]></description></item>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>${esc(site.fullName)}</title><link>${site.url}/</link><description>Posts from ${esc(site.name)}'s profile.</description><language>en-us</language>
${items}
</channel></rss>
`;
}

// ---------- search engines and link previews ----------
// None of this shows on the page. It goes in <head>, robots.txt and
// sitemap.xml, and uses the full name where the page itself says "Tucker".
// Each page has one address (its canonical URL): /, /posts/, /cookbook/,
// /friends/ and /cookbook/<recipe>.html. Internal links use the same forms.

const SITE_NAME = 'tuckyes';

// About n characters of text, cut at a word.
const clip = (s, n = 160) => s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, '').replace(/[\s,;:.!?&·-]+$/, '') + '…';
const sentence = s => (s = String(s || '').trim()) && (/[.!?…]["”’)]*$/.test(s) ? s : s + '.');
const ld = obj => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, '\\u003c')}</script>`;

// The <head> tags for one page. "at" is its path, like "/cookbook/".
// Without an image of its own, link previews show the portrait.
function meta(site, { at, title, description, image = '', imageAlt = '', type = 'website', jsonld = [] }) {
  const url = site.url + at;
  const pic = image || (site.portrait ? src(site.portrait, site.url + '/') : '');
  return [
    `<link rel="canonical" href="${esc(url)}">`,
    `<meta name="description" content="${esc(description)}">`,
    `<meta property="og:type" content="${type}">`,
    `<meta property="og:site_name" content="${SITE_NAME}">`,
    `<meta property="og:url" content="${esc(url)}">`,
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta property="og:description" content="${esc(description)}">`,
    ...(pic ? [`<meta property="og:image" content="${esc(pic)}">`, `<meta property="og:image:alt" content="${esc(image ? imageAlt : site.fullName)}">`] : []),
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">`,
    ...jsonld.map(ld),
  ].join('\n');
}

// The trail of links at the top of a subpage, for search results. Each step is [name, path].
const breadcrumbs = (site, steps) => ({
  '@context': 'https://schema.org',
  '@type': 'BreadcrumbList',
  itemListElement: steps.map(([name, at], i) => ({ '@type': 'ListItem', position: i + 1, name, item: site.url + at })),
});

function profileLD(site) {
  const id = s => `${site.url}/#${s}`;
  const sameAs = [site.github && `https://github.com/${site.github}`, site.letterboxd && `https://letterboxd.com/${site.letterboxd}/`].filter(Boolean);
  return {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebSite', '@id': id('website'), name: SITE_NAME, alternateName: site.url.replace(/^https?:\/\//, ''), url: site.url + '/' },
      { '@type': 'ProfilePage', '@id': id('page'), url: site.url + '/', name: `${site.fullName}'s profile`, isPartOf: { '@id': id('website') }, mainEntity: { '@id': id('person') } },
      {
        '@type': 'Person', '@id': id('person'), name: site.fullName, url: site.url + '/',
        ...(site.portrait ? { image: src(site.portrait, site.url + '/') } : {}),
        ...(site.headline ? { description: site.headline } : {}),
        ...(site.location ? { homeLocation: { '@type': 'Place', name: site.location } } : {}),
        ...(sameAs.length ? { sameAs } : {}),
      },
    ],
  };
}

// A recipe's ingredients and steps, from the list items under its
// "Ingredients" and "Steps" (or Instructions, Directions, Method) headings.
// Deeper headings, like "### For the sauce", stay in the section above them.
function recipeParts(body) {
  const ingredients = [], steps = [];
  let section = null, depth = 0;
  const text = s => plain(String(s).replace(/\\([!-\/:-@\[-`{-~])/g, '$1'));
  for (const t of marked.lexer(stripComments(body))) {
    if (t.type === 'heading') {
      const kind = /ingredient/i.test(t.text) ? ingredients : /step|instruction|direction|method/i.test(t.text) ? steps : null;
      if (kind) { section = kind; depth = t.depth; }
      else if (t.depth <= depth) section = null;
    } else if (t.type === 'list' && section) {
      for (const item of t.items) { const s = text(item.text); if (s) section.push(s); }
    }
  }
  return { ingredients, steps };
}

// "1 hr 30 min" -> "PT1H30M". Anything less clear-cut gives ''.
function duration(s) {
  const t = String(s || '').toLowerCase();
  const hours = [...t.matchAll(/(\d+(?:\.\d+)?)\s*(?:h|hrs?|hours?)\b/g)], mins = [...t.matchAll(/(\d+)\s*(?:m|mins?|minutes?)\b/g)];
  if (hours.length > 1 || mins.length > 1 || (!hours.length && !mins.length)) return '';
  const total = Math.round((hours.length ? parseFloat(hours[0][1]) * 60 : 0) + (mins.length ? parseInt(mins[0][1], 10) : 0));
  if (!total) return '';
  return `PT${Math.floor(total / 60) ? Math.floor(total / 60) + 'H' : ''}${total % 60 ? (total % 60) + 'M' : ''}`;
}

function recipeMeta(site, r) {
  const d = r.data, at = `/cookbook/${r.slug}.html`;
  const { ingredients, steps } = recipeParts(r.body);
  const blurb = plain(r.body.split(/^#{1,6}\s/m)[0]);
  const counts = [ingredients.length && `${ingredients.length} ingredients`, steps.length && `${steps.length} steps`].filter(Boolean).join(', ');
  const description = blurb
    ? clip(`${r.title}, from ${site.fullName}'s cookbook. ${blurb}`)
    : clip(`How to make ${r.title}, from ${site.fullName}'s cookbook.${d.serves ? ` Serves ${d.serves}.` : ''}${counts ? ` ${counts}.` : ''}`);
  const image = d.photo ? src(d.photo, site.url + '/') : '';
  const time = duration(d.time);
  const recipe = {
    '@context': 'https://schema.org',
    '@type': 'Recipe',
    name: r.title,
    url: site.url + at,
    description,
    ...(image ? { image: [image] } : {}),
    ...(r.category ? { recipeCategory: r.category } : {}),
    ...(d.serves ? { recipeYield: String(d.serves) } : {}),
    ...(time ? { totalTime: time } : {}),
    ...(ingredients.length ? { recipeIngredient: ingredients } : {}),
    ...(steps.length ? { recipeInstructions: steps.map(text => ({ '@type': 'HowToStep', text })) } : {}),
  };
  const trail = [[site.fullName, '/'], ['Cookbook', '/cookbook/'], ...(r.category ? [[r.category, `/cookbook/#cat-${slugify(r.category)}`]] : []), [r.title, at]];
  return meta(site, { at, title: `${r.title}, from ${site.fullName}'s cookbook`, description, image, imageAlt: r.title, type: 'article', jsonld: [recipe, breadcrumbs(site, trail)] });
}

const sitemap = (site, paths) => `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${paths.map(at => `<url><loc>${esc(site.url + at)}</loc></url>`).join('\n')}
</urlset>
`;

const robots = site => `User-agent: *
Allow: /

Sitemap: ${site.url}/sitemap.xml
`;

function themeCSS(site, rel) {
  const color = /^#?[0-9a-f]{3,8}$/i.test(site.bgColor) ? (site.bgColor.startsWith('#') ? site.bgColor : '#' + site.bgColor) : '#030304';
  let image = 'none', size = 'auto';
  if (site.bgImage) { image = `url("${src(site.bgImage, rel)}")`; }
  else if (site.bgDots) { image = `radial-gradient(${site.bgDots} 1.6px, transparent 1.8px)`; size = '14px 14px'; }
  return `<style>:root{--page-bg:${color};--page-bg-image:${image};--page-bg-size:${size};}</style>`;
}

const fill = (tpl, vars) => tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => (k in vars ? vars[k] : ''));

// ---------- build ----------

const t0 = Date.now();
const site = await loadSite();
const [posts, madeRaw, mdComments, recipesRaw, introSrc, meetSrc, interestsSrc, friendsSrc] = await Promise.all([
  readDir(path.join(CONTENT, 'posts')).then(dated),
  readDir(path.join(CONTENT, 'made')),
  readDir(path.join(CONTENT, 'comments')).then(dated),
  readRecipes(path.join(CONTENT, 'cookbook')),
  readText('intro.md'), readText('meet.md'), readText('interests.md'), readText('friends.md'),
]);
const made = madeRaw.sort((a, b) => (parseFloat(a.data.order) || 99) - (parseFloat(b.data.order) || 99) || a.name.localeCompare(b.name));
const recipes = loadRecipes(recipesRaw);
const friends = lines(friendsSrc).map(splitPipe).filter(f => f[0]);
const shown = posts.filter(n => stripComments(n.body).trim() || list(n.data.images).length || n.data.image);
for (const n of shown) {
  const l = String(n.data.layout || '').trim().toLowerCase();
  if (l && !LAYOUTS.includes(l)) warn(`${n.name}: layout "${n.data.layout}" isn't one of ${LAYOUTS.join(', ')}; each set picks its own`);
}
await readDims();

// Comments: the ones pasted into content/comments always show. With
// "comments: github" in site.md, approved GitHub issues show too, and
// Add Comment opens the issue form instead of an email.
const commentsRepo = site.comments === 'github' ? siteRepo() : null;
if (site.comments === 'github' && !commentsRepo) warn("comments: github, but I can't tell which GitHub repo this is (no GITHUB_REPOSITORY or git remote); using email");
let ghComments = [];

let films = [];
let newest = null;
const stats = {};
if (!OFFLINE) {
  if (commentsRepo) {
    try { ghComments = await githubComments(commentsRepo); }
    catch (e) { warn(`GitHub comments skipped: ${e.message}`); }
  }
  if (site.letterboxd && site.filmsToShow > 0) {
    try { films = await letterboxdFilms(site.letterboxd, site.filmsToShow); }
    catch (e) { warn(`Letterboxd skipped: ${e.message}`); }
  }
  if (site.playlist) {
    try { newest = await spotifyNewest(site.playlist, 10); }
    catch (e) { warn(`Newest Spotify songs skipped, showing the plain playlist: ${e.message}`); }
  }
  for (const repo of new Set(made.map(m => m.data.github).filter(Boolean))) {
    try { const s = await githubStats(repo); if (s) stats[repo] = s; }
    catch (e) { warn(`GitHub stats for ${repo} skipped: ${e.message}`); }
  }
}

const comments = [
  ...mdComments.map(c => ({ name: c.data.name, link: c.data.link, avatar: '', date: c.date, html: md(c.body, '') })),
  ...ghComments,
].sort((a, b) => b.date - a.date);
const commentMail = `mailto:${site.email}?subject=A%20comment%20for%20your%20profile`;

const latest = shown[0];
const mood = (latest && latest.data.mood) || site.mood;
const [tplIndex, tplPage] = await Promise.all([
  readFile(path.join(ROOT, 'template', 'index.html'), 'utf8'),
  readFile(path.join(ROOT, 'template', 'page.html'), 'utf8'),
]);

const shared = rel => ({
  rel,
  home: rel || './',
  theme: themeCSS(site, rel),
  effect: site.effect,
  name: esc(site.name),
  full_name: esc(site.fullName),
  url: esc(site.url),
  host: esc(site.url.replace(/^https?:\/\//, '')),
  email: esc(site.email),
  github: esc(site.github),
  letterboxd: esc(site.letterboxd),
  year: String(NOW.getUTCFullYear()),
  recipes_nav: recipes.length ? `<a href="${rel}cookbook/">Recipes</a>` : '',
  recipes_viewmy: recipes.length ? ` <span aria-hidden="true">/</span> <a href="${rel}cookbook/">Recipes</a>` : '',
});
const hide = cond => (cond ? '' : 'hidden');

const onProfile = shown.slice(0, site.postsOnProfile);
const indexHtml = fill(tplIndex, {
  ...shared(''),
  meta: meta(site, {
    at: '/',
    title: `${site.fullName}'s profile`,
    description: site.description || clip([`${site.fullName}${site.location ? ` in ${site.location}` : ''}`, site.headline, plain(introSrc)].map(sentence).filter(Boolean).join(' ')),
    type: 'profile',
    jsonld: [profileLD(site)],
  }),
  portrait: site.portrait ? `<img src="${esc(thumb(site.portrait, 320, ''))}" alt="${esc(site.fullName)}" fetchpriority="high" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'no-photo',textContent:'No photo'}))">` : '<span class="no-photo">No photo</span>',
  headline: esc(site.headline),
  location: esc(site.location),
  weather: site.weather ? `data-lat="${site.weather.lat}" data-lon="${site.weather.lon}"` : 'hidden',
  weather_place: esc(site.location.split(',')[0].trim() || 'Wenatchee'),
  status: renderStatus(latest),
  mood: mood ? `<p class="mood">Mood: <strong>${esc(mood)}</strong></p>` : '',
  music: (() => {
    const sp = spotifyEmbed(site.playlist);
    if (site.playlist && !sp) warn('playlist in site.md is not a Spotify link I recognize');
    if (sp && newest && newest.length) {
      const top = newest[0];
      const player = `<iframe class="sp-player" title="Newest song on ${esc(site.name)}'s playlist" src="https://open.spotify.com/embed/track/${esc(top.id)}?utm_source=generator&theme=0" width="100%" height="152" frameborder="0" allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture" loading="lazy"></iframe>`;
      const row = (t, i) => `<li${i === 0 ? ' class="on"' : ''}><a href="https://open.spotify.com/track/${esc(t.id)}" data-track="${esc(t.id)}">${esc(t.title)}</a> <span class="by">· ${esc(t.artists)}</span></li>`;
      return `${player}<p class="sp-label">Newest on the playlist</p><ol class="sp-list">${newest.map(row).join('')}</ol><p class="music-link"><a href="${esc(sp.link)}">Open the whole playlist in Spotify</a></p>`;
    }
    const spotify = sp ? `<iframe title="${esc(site.name)}'s playlist on Spotify" src="${esc(sp.embed)}" width="100%" height="152" frameborder="0" allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture" loading="lazy"></iframe><p class="music-link"><a href="${esc(sp.link)}">Open in Spotify</a></p>` : '';
    const song = site.song ? `<p class="now">${esc(site.songTitle || 'Profile song')}</p><audio controls preload="none" src="${esc(src(site.song, ''))}"></audio>` : '';
    return song + spotify;
  })(),
  music_box: hide(site.song || spotifyEmbed(site.playlist)),
  intro: md(introSrc, ''),
  meet: meetSrc.trim() ? `<h3>Who I'd like to meet:</h3>${md(meetSrc, '')}` : '',
  posts: onProfile.length ? onProfile.map(n => renderPost(n, '')).join('\n') : '<p class="empty">No posts yet.</p>',
  posts_more: shown.length > onProfile.length ? `<p class="viewall"><a href="posts/">See older posts</a></p>` : '',
  friends: renderFriends(friends, '') + (friends.length > 8 ? `<p class="viewall"><a href="friends/">View all ${friends.length} friends</a></p>` : ''),
  friend_count: String(friends.length),
  friends_box: hide(friends.length),
  made: renderMade(made, stats, ''),
  made_box: hide(made.length),
  recipes: renderCookbookBox(recipes, ''),
  recipe_count: String(recipes.length),
  recipes_box: hide(recipes.length),
  interests: renderInterests(interestsSrc, films, ''),
  details: renderDetails(site.details),
  details_box: hide(site.details.length),
  comments: renderComments(comments),
  comment_count: String(comments.length),
  comment_link: esc(commentsRepo ? `https://github.com/${commentsRepo}/issues/new?template=comment.yml` : commentMail),
  comment_alt: commentsRepo ? ` <span class="alt">· No GitHub? <a href="${esc(commentMail)}">Email it</a></span>` : '',
});

const page = (rel, title, crumbs, body, head) => fill(tplPage, { ...shared(rel), page_title: esc(title), crumbs, body, meta: head });
const crumb = (rel, ...parts) => `<a href="${rel || './'}">${esc(site.name)}'s profile</a> &gt; ${parts.join(' &gt; ')}`;

await rm(OUT, { recursive: true, force: true });
await mkdir(path.join(OUT, 'posts'), { recursive: true });
await mkdir(path.join(OUT, 'cookbook'), { recursive: true });
if (friends.length > 8) await mkdir(path.join(OUT, 'friends'), { recursive: true });

const writes = [
  writeFile(path.join(OUT, 'index.html'), indexHtml),
  writeFile(path.join(OUT, 'posts', 'index.html'), page('../', `${site.fullName}'s posts`, crumb('../', 'Posts'),
    `<h1>${esc(site.name)}'s Posts <a class="sub" href="feed.xml">Subscribe</a></h1><section class="box posts-all">${shown.map(n => renderPost(n, '../')).join('\n') || '<p class="empty">No posts yet.</p>'}</section>`,
    meta(site, { at: '/posts/', title: `${site.fullName}'s posts`, description: `Everything ${site.fullName} has posted, newest first.`, jsonld: [breadcrumbs(site, [[site.fullName, '/'], ['Posts', '/posts/']])] }))),
  writeFile(path.join(OUT, 'posts', 'feed.xml'), feed(site, shown)),
  writeFile(path.join(OUT, 'cookbook', 'index.html'), page('../', `${site.fullName}'s cookbook`, crumb('../', 'Cookbook'),
    `<h1>${esc(site.name)}'s Cookbook</h1><section class="box cookbook-all">${recipes.length ? renderCookbook(recipes, '../') : '<p class="empty">No recipes yet.</p>'}</section>`,
    meta(site, { at: '/cookbook/', title: `${site.fullName}'s cookbook`, description: clip(`${recipes.length} recipes from ${site.fullName}'s cookbook.${categoriesOf(recipes).filter(Boolean).length ? ' ' + categoriesOf(recipes).filter(Boolean).join(' · ') : ''}`), jsonld: [breadcrumbs(site, [[site.fullName, '/'], ['Cookbook', '/cookbook/']])] }))),
  ...recipes.map(r => writeFile(path.join(OUT, 'cookbook', `${r.slug}.html`), page('../', `${r.title}, from ${site.fullName}'s cookbook`,
    crumb('../', `<a href="./">Cookbook</a>`, ...(r.category ? [`<a href="./#cat-${esc(slugify(r.category))}">${esc(r.category)}</a>`] : []), esc(r.title)), renderRecipe(r, '../'), recipeMeta(site, r)))),
  cp(path.join(ROOT, 'template', 'style.css'), path.join(OUT, 'style.css')),
  cp(path.join(ROOT, 'template', 'site.js'), path.join(OUT, 'site.js')),
  cp(path.join(ROOT, 'template', 'favicon.svg'), path.join(OUT, 'favicon.svg')),
  cp(path.join(ROOT, 'template', 'favicon-32.png'), path.join(OUT, 'favicon-32.png')),
  cp(path.join(ROOT, 'template', 'apple-touch-icon.png'), path.join(OUT, 'apple-touch-icon.png')),
  cp(path.join(ROOT, 'template', 'fonts'), path.join(OUT, 'fonts'), { recursive: true }),
  cp(path.join(ROOT, 'assets'), path.join(OUT, 'assets'), { recursive: true }),
];
if (friends.length > 8) writes.push(writeFile(path.join(OUT, 'friends', 'index.html'), page('../', `${site.fullName}'s friends`, crumb('../', 'Friends'),
  `<h1>${esc(site.name)}'s Friends</h1><section class="box friends-all"><p class="count">${esc(site.name)} has <strong>${friends.length}</strong> friends.</p>${renderFriends(friends, '../', Infinity)}</section>`,
  meta(site, { at: '/friends/', title: `${site.fullName}'s friends`, description: `All ${friends.length} of ${site.fullName}'s friends.`, jsonld: [breadcrumbs(site, [[site.fullName, '/'], ['Friends', '/friends/']])] }))));
// For search engines: robots.txt points them at the sitemap, which lists
// every page by its canonical address. An empty Posts page stays out of it.
writes.push(
  writeFile(path.join(OUT, 'robots.txt'), robots(site)),
  writeFile(path.join(OUT, 'sitemap.xml'), sitemap(site, [
    '/',
    ...(shown.length ? ['/posts/'] : []),
    '/cookbook/',
    ...recipes.map(r => `/cookbook/${r.slug}.html`),
    ...(friends.length > 8 ? ['/friends/'] : []),
  ])),
);
writes.push(buildMedia());
await Promise.all(writes);

console.log(`Built ${shown.length} posts, ${made.length} projects, ${recipes.length} recipes, ${friends.length} friends, ${comments.length} comments${ghComments.length ? ` (${ghComments.length} from GitHub)` : ''}, ${films.length} films${Object.keys(stats).length ? ', GitHub stats' : ''} in ${Date.now() - t0} ms.`);
