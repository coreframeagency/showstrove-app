// Music and audiobooks: reads tags (title, artist, album, cover) from audio files in your audio folders.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const AUDIO_EXT = new Set(['.mp3', '.m4a', '.m4b', '.aac', '.flac', '.ogg', '.oga', '.opus', '.wav', '.alac', '.weba']);
const isAudio = f => AUDIO_EXT.has(path.extname(f).toLowerCase());
const COVER_NAMES = /^(cover|folder|front|album|albumart(small|large)?|artwork)\.(jpe?g|png|webp)$/i;

let mm = null;
const lib = () => (mm ||= require('music-metadata'));

async function walk(dir, out = []) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return out; }
  const subs = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/^(\.|\$recycle\.bin|system volume information)/i.test(e.name)) subs.push(full); }
    else if (isAudio(e.name) && !e.name.startsWith('._')) out.push(full);
  }
  for (let i = 0; i < subs.length; i += 8) await Promise.all(subs.slice(i, i + 8).map(d => walk(d, out)));
  return out;
}

const hash = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

async function saveCover(store, key, data, ext) {
  const name = `a_${hash(key)}${ext}`;
  const file = path.join(store.imagesDir, name);
  if (!fs.existsSync(file)) await fsp.writeFile(file, data);
  return name;
}
const folderCoverCache = new Map();
async function folderCover(store, dir) {
  if (folderCoverCache.has(dir)) return folderCoverCache.get(dir);
  let name = null;
  try {
    const f = (await fsp.readdir(dir)).find(n => COVER_NAMES.test(n));
    if (f) name = await saveCover(store, path.join(dir, f), await fsp.readFile(path.join(dir, f)), path.extname(f).toLowerCase() === '.png' ? '.png' : '.jpg');
  } catch { /* no art */ }
  folderCoverCache.set(dir, name);
  return name;
}

const cleanName = s => String(s || '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
// "03 - Song name.mp3" / "03. Song" -> track 3, "Song name"
function fromFileName(f) {
  const base = path.parse(f).name;
  const m = /^(?:(\d{1,2})[-.](\d{1,3})|(\d{1,3}))[\s._-]+(.+)$/.exec(base);
  if (m) return { disc: m[1] ? +m[1] : null, track: +(m[2] || m[3]), title: cleanName(m[4]) };
  return { title: cleanName(base) };
}

async function readTags(store, file, kind) {
  const st = await fsp.stat(file);
  const base = fromFileName(file);
  const t = { path: file, kind, mt: Math.round(st.mtimeMs), size: st.size, addedAt: Math.round(Math.min(st.birthtimeMs || st.mtimeMs, st.mtimeMs)) || Date.now(),
    title: base.title, track: base.track || null, disc: base.disc || null, artist: null, albumArtist: null, album: null, year: null, genre: null, duration: 0, cover: null, composer: null };
  try {
    const r = await lib().parseFile(file, { duration: true, skipCovers: false });
    const c = r.common || {};
    Object.assign(t, {
      title: cleanName(c.title) || t.title,
      artist: cleanName(c.artist || c.artists?.[0]) || null,
      albumArtist: cleanName(c.albumartist) || null,
      album: cleanName(c.album) || null,
      track: c.track?.no || t.track, disc: c.disk?.no || t.disc,
      year: c.year || null, genre: c.genre?.[0] || null,
      composer: cleanName(c.composer?.[0]) || null,
      duration: Math.round(r.format?.duration || 0)
    });
    const pic = c.picture?.[0];
    if (pic?.data?.length) {
      const key = (t.albumArtist || t.artist || '') + '|' + (t.album || path.dirname(file));
      t.cover = await saveCover(store, key, pic.data, /png/i.test(pic.format) ? '.png' : '.jpg');
    }
  } catch { /* unreadable tags: keep the file name */ }
  if (!t.cover) t.cover = await folderCover(store, path.dirname(file));
  if (!t.album) t.album = kind === 'books' ? null : cleanName(path.basename(path.dirname(file)));
  return t;
}

let scanning = null;
async function scanAudio(store, onProgress) {
  if (scanning) return scanning;
  scanning = (async () => {
    const d = store.data;
    d.audioFolders ||= [];
    d.audio ||= { files: {} };
    const files = d.audio.files;
    const seen = new Set(), live = [];
    for (const f of d.audioFolders) {
      if (!fs.existsSync(f.path)) continue;
      live.push(f.path);
      const list = await walk(f.path);
      const todo = [];
      for (const p of list) {
        seen.add(p);
        const prev = files[p];
        if (prev && prev.kind === f.kind) {
          try { const st = await fsp.stat(p); if (Math.round(st.mtimeMs) === prev.mt && st.size === prev.size) continue; } catch { continue; }
        }
        todo.push(p);
      }
      let done = 0;
      for (let i = 0; i < todo.length; i += 6) {
        const batch = await Promise.all(todo.slice(i, i + 6).map(p => readTags(store, p, f.kind).catch(() => null)));
        for (const t of batch) if (t) files[t.path] = t;
        done += batch.length;
        onProgress?.({ done, total: todo.length });
        if (done % 120 === 0) store.save();
      }
    }
    // Drop files that are gone (only from connected folders) or whose folder was removed
    for (const p of Object.keys(files)) {
      const root = d.audioFolders.find(f => p.startsWith(f.path));
      if (!root) { delete files[p]; continue; }
      if (live.includes(root.path) && !seen.has(p)) delete files[p];
    }
    d.audio.scannedAt = Date.now();
    store.save();
    return audioState(store);
  })().finally(() => { scanning = null; });
  return scanning;
}

function audioState(store) {
  const d = store.data;
  return {
    folders: (d.audioFolders || []).map(f => ({ ...f, online: fs.existsSync(f.path) })),
    tracks: Object.values(d.audio?.files || {}),
    bookProgress: d.bookProgress || {},
    audioRecent: d.audioRecent || {},
    art: d.audioArt || { albums: {}, artists: {}, books: {} },
    analysis: d.audioAnalysis || {},
    ratings: d.ratings || {},
    likes: d.likes || {},
    sets: d.djSets || [],
    scannedAt: d.audio?.scannedAt || 0
  };
}

module.exports = { scanAudio, audioState, isAudio };
