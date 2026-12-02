// Artwork for music and audiobooks that have none in their files:
//   album covers  -> MusicBrainz + Cover Art Archive (free, no key)
//   artist photos -> fanart.tv (built-in key), found through MusicBrainz
//   book covers   -> Open Library (free, no key)
// Looks things up once, saves the images, then works offline.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const UA = 'Showtrove/1.5 ( https://showtrove.vercel.app )';
const RETRY_DAYS = 30;
const hash = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
const q = s => '"' + String(s).replace(/["\\]/g, '\\$&') + '"';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clean = s => String(s || '').replace(/\s*[([](deluxe|remaster(ed)?|expanded|bonus|special|anniversary)[^)\]]*[)\]]/gi, '').trim();

function albumKeyOf(t) { return `${(t.albumArtist || t.artist || 'Unknown artist').toLowerCase()}|${(t.album || 'Unknown album').toLowerCase()}`; }
function bookIdOf(t) { return 'b:' + (/\.m4b$/i.test(t.path) ? t.path : t.path.replace(/[\\/][^\\/]+$/, '')); }

function createArt(ctx) {
  const { fetchImpl, keys, onChange } = ctx;
  const store = new Proxy({}, { get: (_t, k) => ctx.store[k] });
  let running = null, lastMb = 0;
  const art = () => (store.data.audioArt ||= { albums: {}, artists: {}, books: {} });
  const due = rec => !rec || (!rec.done && Date.now() - (rec.tried || 0) > RETRY_DAYS * 864e5);

  async function getJson(url, headers = {}) {
    const r = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'application/json', ...headers } });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  }
  async function mb(pathAndQuery) {
    const wait = 1100 - (Date.now() - lastMb); if (wait > 0) await sleep(wait); // MusicBrainz asks for 1 request a second
    lastMb = Date.now();
    return getJson(`https://musicbrainz.org/ws/2/${pathAndQuery}${pathAndQuery.includes('?') ? '&' : '?'}fmt=json`);
  }
  async function saveImage(url, key) {
    const r = await fetchImpl(url, { headers: { 'User-Agent': UA } });
    if (!r.ok) return null;
    const type = r.headers.get('content-type') || '';
    if (!/image\//.test(type)) return null;
    const name = `m_${hash(key)}${/png/.test(type) ? '.png' : '.jpg'}`;
    await fsp.writeFile(path.join(store.imagesDir, name), Buffer.from(await r.arrayBuffer()));
    return name;
  }

  async function albumCover(artist, album) {
    const d = await mb(`release-group/?query=${encodeURIComponent(`releasegroup:${q(clean(album))} AND artist:${q(artist)}`)}&limit=5`);
    const hit = (d?.['release-groups'] || []).find(g => g.score >= 85);
    if (!hit) return null;
    return saveImage(`https://coverartarchive.org/release-group/${hit.id}/front-500`, 'album|' + artist + '|' + album);
  }
  async function artistArt(name) {
    const d = await mb(`artist/?query=${encodeURIComponent(`artist:${q(name)}`)}&limit=3`);
    const hit = (d?.artists || []).find(a => a.score >= 95);
    if (!hit) return null;
    const out = { mbid: hit.id };
    const key = keys().fanartKey;
    if (key) {
      const f = await getJson(`https://webservice.fanart.tv/v3/music/${hit.id}?api_key=${encodeURIComponent(key)}`).catch(() => null);
      const pick = arr => (arr || []).sort((a, b) => (+b.likes || 0) - (+a.likes || 0))[0]?.url;
      const thumb = pick(f?.artistthumb), bg = pick(f?.artistbackground), logo = pick(f?.hdmusiclogo || f?.musiclogo);
      if (thumb) out.photo = await saveImage(thumb, 'artist|' + name).catch(() => null);
      if (bg) out.backdrop = await saveImage(bg, 'artistbg|' + name).catch(() => null);
      if (logo) out.logo = await saveImage(logo, 'artistlogo|' + name).catch(() => null);
    }
    return out;
  }
  async function bookCover(title, author) {
    const u = `https://openlibrary.org/search.json?title=${encodeURIComponent(clean(title))}${author ? `&author=${encodeURIComponent(author)}` : ''}&limit=5&fields=cover_i,title`;
    const d = await getJson(u);
    const doc = (d?.docs || []).find(x => x.cover_i);
    if (!doc) return null;
    return saveImage(`https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg?default=false`, 'book|' + title + '|' + author);
  }

  async function run() {
    if (running) return running;
    running = (async () => {
      const a = art(), files = Object.values(store.data.audio?.files || {});
      const albums = new Map(), artists = new Set(), books = new Map();
      for (const t of files) {
        if (t.kind === 'books') {
          const id = bookIdOf(t);
          const b = books.get(id) || { title: t.album || t.title, author: t.albumArtist || t.artist, hasCover: false };
          if (t.cover) b.hasCover = true; books.set(id, b);
        } else {
          const k = albumKeyOf(t);
          const al = albums.get(k) || { artist: t.albumArtist || t.artist, album: t.album, hasCover: false };
          if (t.cover) al.hasCover = true; albums.set(k, al);
          if (al.artist) artists.add(al.artist);
        }
      }
      let changed = 0;
      const bump = () => { changed++; store.save(); if (changed % 4 === 0) onChange?.(); };
      for (const [k, al] of albums) {
        if (al.hasCover || !al.artist || !al.album || /^unknown/i.test(al.album) || !due(a.albums[k])) continue;
        try { const c = await albumCover(al.artist, al.album); a.albums[k] = { cover: c, done: !!c, tried: Date.now() }; if (c) bump(); }
        catch { a.albums[k] = { tried: Date.now() }; }
      }
      for (const name of artists) {
        const k = name.toLowerCase();
        if (/^(unknown|various)/i.test(name) || !due(a.artists[k])) continue;
        try { const r = await artistArt(name); a.artists[k] = { ...(r || {}), done: !!r?.photo, tried: Date.now() }; if (r?.photo) bump(); }
        catch { a.artists[k] = { tried: Date.now() }; }
      }
      for (const [id, b] of books) {
        if (b.hasCover || !b.title || !due(a.books[id])) continue;
        try { const c = await bookCover(b.title, b.author); a.books[id] = { cover: c, done: !!c, tried: Date.now() }; if (c) bump(); }
        catch { a.books[id] = { tried: Date.now() }; }
      }
      store.save();
      if (changed) onChange?.();
      return changed;
    })().finally(() => { running = null; });
    return running;
  }
  return { run };
}

module.exports = { createArt, albumKeyOf, bookIdOf };
