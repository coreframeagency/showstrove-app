// Walks your library folders and groups video files into movies and TV shows.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { parseFile, isVideo } = require('./parser');

const SKIP_DIRS = /^(\$recycle\.bin|system volume information|\.|extras?$|featurettes?$|behind the scenes$|deleted scenes$|trailers?$|samples?$)/i;

// Files that look like movies but can't be played or listed, with a plain reason
const NOT_PLAYABLE = [
  [/\.(part|crdownload|!qb|!ut|bc!|tmp|download)$/i, 'Still downloading (unfinished file)'],
  [/\.(iso|img|bin|cue|nrg|mdf)$/i, 'Disc image. Mount it or rip it to MKV/MP4 first'],
  [/\.(rar|zip|7z|r\d\d)$/i, 'Inside a compressed archive. Extract it first'],
  [/\.(vob|ifo|bup)$/i, 'DVD folder files. Rip the DVD to MKV/MP4 first'],
  [/\.(rmvb|rm|divx|xvid)$/i, 'Old video format Showtrove doesn\'t read']
];
const SKIP_REASON = name =>
  /^\$recycle\.bin|^system volume information/i.test(name) ? null
  : /^\./.test(name) ? null
  : /^samples?$/i.test(name) ? 'Sample clips folder'
  : /^trailers?$/i.test(name) ? 'Trailers folder'
  : 'Bonus features folder (extras, featurettes, deleted scenes)';

// Release-group promo files (YTS / YIFY / RARBG … logos, ads, "do not mirror" clips): ignored completely
const PROMO = /^(www\.)?(yts|yify|rarbg|etrg|ettv|eztv|1337x|torrentgalaxy|tgx|psa|pahe|galaxyrg|mkvcage|ganool|ytsmx)([\s._-]*(mx|am|lt|ag|to|com|org|re|nz|in|li|me|pm))*([\s._-]*(do[\s._-]*not[\s._-]*mirror|logo|ad|promo|info|trailer))?$/i;
const isPromo = name => PROMO.test(path.parse(name).name) || /(^|[\s._-])(do[\s._-]?not[\s._-]?mirror)([\s._-]|$)/i.test(name);
// Skipped on purpose (bonus material) vs. real problems you may want to fix
const INTENDED = new Set(['Sample clip', 'Sample clips folder', 'Trailers folder', 'Bonus features folder (extras, featurettes, deleted scenes)']);

// Fast walk: subfolders are read in parallel and no per-file disk lookups are needed.
async function walk(dir, out = [], skipped = []) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch (e) { skipped.push({ path: dir, reason: e.code === 'EPERM' || e.code === 'EACCES' ? 'Folder is locked (no permission to read it)' : 'Folder could not be read' }); return out; }
  const subdirs = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.test(e.name)) subdirs.push(full);
      else { const r = SKIP_REASON(e.name); if (r) skipped.push({ path: full, reason: r }); }
    } else if (e.isFile() || e.isSymbolicLink()) {
      if (isPromo(e.name)) continue;
      if (isVideo(e.name)) {
        if (/(^|[\s._-])sample([\s._-]|$)/i.test(path.parse(e.name).name)) { skipped.push({ path: full, reason: 'Sample clip' }); continue; }
        out.push({ path: full });
      } else {
        const hit = NOT_PLAYABLE.find(([re]) => re.test(e.name));
        if (hit) skipped.push({ path: full, reason: hit[1] });
      }
    }
  }
  // 8 folders at a time keeps network drives / USB disks happy
  for (let i = 0; i < subdirs.length; i += 8) await Promise.all(subdirs.slice(i, i + 8).map(d => walk(d, out, skipped)));
  return out;
}

// Adult content: folder/file names that clearly say so. TMDB's "adult" flag is checked too.
const ADULT_RE = /(^|[^a-z])(xxx|porn\w*|nsfw|onlyfans|brazzers|bangbros|reality ?kings|naughty ?america|blacked(raw)?|tushy|pornhub|xvideos|xhamster|spankbang|eporner|x-?rated|18\+)([^a-z]|$)/i;
const ADULT_DIR_RE = /^(adults?( only)?|18\+|xxx|porn|nsfw|private)$/i;
function looksAdult(filePath, root) {
  const rel = path.relative(root, filePath);
  if (ADULT_RE.test(rel)) return true;
  return rel.split(path.sep).slice(0, -1).some(d => ADULT_DIR_RE.test(d.trim()));
}

// When the file landed on the drive (creation time on Windows), so "Newly added" means newly added
async function fileDate(p) {
  try { const st = await fsp.stat(p); const t = st.birthtimeMs && st.birthtimeMs > 0 ? Math.min(st.birthtimeMs, st.mtimeMs || Infinity) : st.mtimeMs; return Math.round(t) || Date.now(); }
  catch { return Date.now(); }
}

const norm = t => t.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/^the /, '').trim();
const keyOf = p => p.type === 'tv' ? 't:' + norm(p.title) : 'm:' + norm(p.title) + (p.year ? '|' + p.year : '');

/**
 * Scan all folders and merge results into store.data.items.
 * Keeps already-fetched metadata. Returns { added, removed }.
 */
async function scanLibrary(store) {
  const items = store.data.items;
  const seen = new Set();
  const liveRoots = [];
  let added = 0;
  const skipped = [], offline = [];
  const owner = new Map(); // file -> { it, ek } it currently belongs to (so regrouping moves files, never duplicates)
  for (const it of Object.values(items)) {
    if (it.type === 'movie') for (const f of it.files) owner.set(f, { it });
    else for (const [ek, e] of Object.entries(it.episodes)) owner.set(e.path, { it, ek });
  }
  const release = (file, keep) => {
    const o = owner.get(file);
    if (!o || o.it === keep) return;
    if (o.ek) { if (o.it.episodes[o.ek]?.path === file) delete o.it.episodes[o.ek]; }
    else o.it.files = o.it.files.filter(x => x !== file);
    // carry your flag / hidden choice / progress-related picks over to the regrouped title
    if (o.it.flag && !keep.flag) keep.flag = o.it.flag;
    if (o.it.hidden !== undefined && keep.hidden === undefined) keep.hidden = o.it.hidden;
  };

  for (const root of store.data.folders) {
    if (!fs.existsSync(root)) { offline.push(root); continue; } // drive unplugged: keep its items, don't delete
    liveRoots.push(root);
    const files = await walk(root, [], skipped);
    const perDir = {};
    for (const f of files) { const d = path.dirname(f.path); perDir[d] = (perDir[d] || 0) + 1; }
    for (const f of files) {
      const p = parseFile(f.path, root, { siblings: perDir[path.dirname(f.path)] });
      const id = keyOf(p);
      seen.add(id);
      let it = items[id];
      if (!it) {
        it = items[id] = {
          id, type: p.type, title: p.title, year: p.year || null, root,
          addedAt: await fileDate(f.path), dateFromFile: true, files: [], episodes: {}, meta: null, metaStatus: 'pending'
        };
        added++;
      } else if (!it.dateFromFile) { it.addedAt = await fileDate(f.path); it.dateFromFile = true; } // fix older entries once
      it.root = root;
      if (!it.year && p.year) it.year = p.year;
      if (looksAdult(f.path, root)) it.autoAdult = true;
      release(f.path, it);
      if (p.type === 'movie') {
        owner.set(f.path, { it });
        if (!it.files.includes(f.path)) it.files.push(f.path);
        it.files = it.files.filter(x => fs.existsSync(x)).sort();
      } else {
        const ek = `${p.season}x${p.episode}`;
        const prev = it.episodes[ek] || {};
        it.episodes[ek] = { ...prev, season: p.season, episode: p.episode, episodeEnd: p.episodeEnd, path: f.path, addedAt: prev.addedAt && prev.dateFromFile ? prev.addedAt : await fileDate(f.path), dateFromFile: true };
        owner.set(f.path, { it, ek });
        it.latestAt = Math.max(it.latestAt || 0, it.episodes[ek].addedAt);
      }
    }
  }

  // Drop entries whose files are gone (only for drives that are currently connected)
  let removed = 0;
  for (const [id, it] of Object.entries(items)) {
    const rootLive = liveRoots.includes(it.root);
    const rootKnown = store.data.folders.includes(it.root);
    if (!rootKnown) { delete items[id]; removed++; continue; }
    if (it.type === 'tv' ? !Object.keys(it.episodes).length : !it.files.length && !seen.has(id)) { delete items[id]; removed++; continue; }
    if (!rootLive) continue;
    if (it.type === 'tv') {
      for (const [k, ep] of Object.entries(it.episodes)) if (!fs.existsSync(ep.path)) delete it.episodes[k];
      if (!Object.keys(it.episodes).length) { delete items[id]; removed++; }
    } else {
      it.files = it.files.filter(x => fs.existsSync(x));
      if (!it.files.length && !seen.has(id)) { delete items[id]; removed++; }
    }
  }
  // Report for Settings → Library: what's showing, what isn't and why
  const all = Object.values(items);
  store.data.scanReport = {
    at: Date.now(),
    folders: store.data.folders.map(root => {
      const mine = all.filter(i => i.root === root);
      return { root, online: !offline.includes(root), movies: mine.filter(i => i.type === 'movie').length,
        shows: mine.filter(i => i.type === 'tv').length,
        episodes: mine.filter(i => i.type === 'tv').reduce((n, i) => n + Object.keys(i.episodes).length, 0) };
    }),
    skippedCount: skipped.filter(x => !INTENDED.has(x.reason)).length,
    intendedCount: skipped.filter(x => INTENDED.has(x.reason)).length,
    skipped: [...skipped.filter(x => !INTENDED.has(x.reason)), ...skipped.filter(x => INTENDED.has(x.reason))].slice(0, 400).map(x => ({ ...x, intended: INTENDED.has(x.reason) }))
  };
  store.save();
  return { added, removed };
}

/** Watch folders so new downloads show up on their own. */
function watchFolders(store, onChange) {
  const watchers = [];
  let t = null;
  const kick = () => { clearTimeout(t); t = setTimeout(onChange, 4000); }; // wait for copies to settle
  for (const root of store.data.folders) {
    try {
      const w = fs.watch(root, { recursive: true }, (ev, name) => {
        if (!name) return kick();
        if (isVideo(name) || !path.extname(name)) kick();
      });
      w.on('error', () => {});
      watchers.push(w);
    } catch { /* recursive watch unsupported here; manual rescan still works */ }
  }
  return () => watchers.forEach(w => w.close());
}

module.exports = { scanLibrary, watchFolders, walk, looksAdult };
