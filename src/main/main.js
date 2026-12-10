const { app, BrowserWindow, ipcMain, dialog, protocol, shell, net, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');

const Store = require('./store');
const feat = require('./features');
const { scanLibrary, watchFolders } = require('./scanner');
const { runQueue, searchTmdb } = require('./metadata');
const { detectPlayers, launch } = require('./players');
const subs = require('./subtitles');
const tx = require('./transcode');

// Lets the built-in player switch audio tracks (e.g. Japanese / English dub)
app.commandLine.appendSwitch('enable-experimental-web-platform-features');
app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport');
// Smoother scrolling and animations: wheel smoothing + GPU raster/compositing
app.commandLine.appendSwitch('enable-smooth-scrolling');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');

protocol.registerSchemesAsPrivileged([{
  scheme: 'cv', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, bypassCSP: true, corsEnabled: true }
}]);

let win, store, stopWatching = () => {};
const enc = p => Buffer.from(p, 'utf8').toString('base64url');
const dec = s => Buffer.from(s, 'base64url').toString('utf8');

const MIME = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/webm', '.mov': 'video/mp4', '.ogv': 'video/ogg', '.jpg': 'image/jpeg', '.png': 'image/png',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.m4b': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.weba': 'audio/webm', '.alac': 'audio/mp4' };

// cv://img/<file>   cached poster/cast/backdrop images
// cv://media/<b64>  video streaming with seek (HTTP range) support
// cv://sub/<b64>    subtitle converted to WebVTT
function registerProtocol() {
  protocol.handle('cv', async (req) => {
    const u = new URL(req.url);
    const kind = u.hostname;
    const arg = decodeURIComponent(u.pathname.slice(1));
    try {
      if (kind === 'img') {
        const file = path.join(store.imagesDir, path.basename(arg));
        return new Response(fs.createReadStream(file), { headers: { 'Content-Type': MIME[path.extname(file)] || 'image/jpeg', 'Cache-Control': 'max-age=31536000', 'Access-Control-Allow-Origin': '*' } });
      }
      if (kind === 'emb') {
        // subtitle track built into the video file (MKV/MP4)
        const vtt = await tx.extractSub(dec(arg), +u.searchParams.get('s') || 0, path.join(app.getPath('userData'), 'subcache'));
        return new Response(vtt, { headers: { 'Content-Type': 'text/vtt; charset=utf-8' } });
      }
      if (kind === 'sub') {
        return new Response(await subs.loadAsVtt(dec(arg)), { headers: { 'Content-Type': 'text/vtt; charset=utf-8' } });
      }
      if (kind === 'tx') {
        // converted stream for files the built-in player can't decode
        const file = dec(arg);
        const s = tx.stream(file, { ss: +u.searchParams.get('ss') || 0, audio: +u.searchParams.get('a') || 0, mode: u.searchParams.get('m') === 'full' ? 'full' : 'audio' });
        req.signal?.addEventListener?.('abort', s.kill);
        return new Response(s.body, { headers: { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' } });
      }
      if (kind === 'media') {
        const file = dec(arg);
        const { size } = await fs.promises.stat(file);
        const type = MIME[path.extname(file).toLowerCase()] || 'video/mp4';
        const range = req.headers.get('range');
        if (range) {
          const m = /bytes=(\d*)-(\d*)/.exec(range);
          const start = m[1] ? +m[1] : 0;
          const end = m[2] ? Math.min(+m[2], size - 1) : size - 1;
          return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), {
            status: 206,
            headers: { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' }
          });
        }
        return new Response(Readable.toWeb(fs.createReadStream(file)), { headers: { 'Content-Type': type, 'Content-Length': String(size), 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' } });
      }
    } catch (e) { return new Response(String(e.message), { status: 404 }); }
    return new Response('not found', { status: 404 });
  });
}

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }
function stateForUi() {
  return {
    items: Object.values(store.data.items),
    folders: store.data.folders,
    progress: store.data.progress,
    settings: store.userSettings,
    builtIn: Object.keys(require('./builtin-keys')),
    scanReport: store.data.scanReport || null,
    dismissed: store.data.dismissed || {},
    intros: store.data.intros || {},
    profiles: store.data.profiles, activeProfile: store.data.activeProfile,
    drives: store.data.drives || {},
    tidyUndo: store.data.tidyLog ? { at: store.data.tidyLog.at, count: store.data.tidyLog.moves.length } : null,
    players: detectPlayers(store.settings).map(({ id, name }) => ({ id, name })),
    online: net.isOnline()
  };
}

async function fetchMeta(opts = {}) {
  await runQueue(store, {
    ...opts,
    onProgress: p => send('meta-progress', p),
    onItem: it => send('item-updated', it),
    onError: msg => send('toast', msg === 'offline' ? 'Offline: showing saved info. Details will update when you\'re back online.' : msg)
  });
}

async function rescan() {
  send('scan-status', { scanning: true });
  await feat.syncDrives(store).catch(() => {});
  const r = await scanLibrary(store);
  send('library', stateForUi());
  send('scan-status', { scanning: false, ...r });
  fetchMeta();
  return r;
}

function restartWatchers() {
  stopWatching();
  stopWatching = watchFolders(store, rescan);
}

// ---------- Play ----------
function resolveTarget(item, season, episode) {
  if (item.type === 'tv') {
    const ep = item.episodes[`${season}x${episode}`];
    if (!ep) throw new Error('Episode not found on disk');
    const sorted = Object.values(item.episodes).sort((a, b) => a.season - b.season || a.episode - b.episode);
    const idx = sorted.findIndex(e => e.season === season && e.episode === episode);
    const next = sorted[idx + 1];
    const title = item.meta?.seasons?.[season]?.episodes?.[episode]?.title;
    return {
      file: ep.path,
      label: `${item.meta?.title || item.title} · S${season}E${String(episode).padStart(2, '0')}${title ? ' · ' + title : ''}`,
      ctx: { parentImdbId: item.meta?.imdbId, season, episode, title: item.meta?.title || item.title },
      next: next ? { season: next.season, episode: next.episode } : null
    };
  }
  return {
    file: item.files[0],
    label: item.meta?.title || item.title,
    ctx: { imdbId: item.meta?.imdbId, title: item.meta?.title || item.title, year: item.meta?.year || item.year },
    next: null
  };
}

ipcMain.handle('play', async (_e, { id, season, episode, playerId, skipSubs }) => {
  const item = store.data.items[id];
  if (!item) throw new Error('Not in library');
  const t = resolveTarget(item, season, episode);
  if (!fs.existsSync(t.file)) throw new Error('File not found. Is the drive connected?');
  const settings = store.settings;

  let found = { subs: await subs.findLocalSubs(t.file), downloaded: null };
  // Subtitles already inside the file count: no need to download when one is in a language you want
  const emb = await builtInSubs(t.file);
  const wantLangs = (settings.subtitleLanguages || 'en').split(',').map(s => s.trim().toLowerCase().slice(0, 2));
  const embGood = emb.some(s => !s.forced && (wantLangs.includes(s.lang) || !s.lang));
  if (settings.autoSubtitles && !skipSubs && !found.subs.length && !embGood && (settings.opensubtitlesKey || settings.subdlKey) && net.isOnline()) {
    send('toast', 'Looking for subtitles…');
    try { found = await subs.ensureSubtitles(t.file, t.ctx, settings, await subOpts(t.file)); }
    catch (e) { send('toast', e.message); }
    if (found.downloaded) send('toast', 'Subtitles downloaded ✓');
  }

  const prog = store.data.progress[t.file];
  const start = prog && prog.pos > 30 && prog.pos < prog.dur * 0.95 ? prog.pos : 0;
  // AI subtitles kept in Showtrove's own folder (when the video's folder was read-only)
  const aiOwn = stt().aiSubFor(t.file);
  if (aiOwn && !found.subs.some(s => s.path === aiOwn)) found.subs.push({ path: aiOwn, lang: 'en', ai: true, label: 'English · made by AI' });
  // Nothing anywhere: make subtitles from the audio, offline, starting where you are
  let aiStarted = false;
  if (settings.aiAutoSubs && !skipSubs && !found.subs.length && !embGood && stt().available()) {
    stt().enqueue({ id: 'v:' + t.file, kind: 'video', files: [t.file], title: t.label, translate: false, lang: 'auto', startAt: start, urgent: true });
    aiStarted = true;
  }
  store.data.lastPlayed = { ...(store.data.lastPlayed || {}), [id]: { season, episode, at: Date.now() } };
  store.save();

  if (playerId === 'builtin') {
    return {
      mode: 'builtin', file: t.file, src: `cv://media/${enc(t.file)}`, title: t.label, start, next: t.next, aiStarted,
      subs: (() => {
        const files = found.subs.map(s => ({ label: s.label, lang: s.lang, ai: !!s.ai, url: `cv://sub/${enc(s.path)}` }));
        const embSorted = [...emb].sort((a, b) => (a.forced - b.forced) || ((wantLangs.indexOf(a.lang) + 1 || 99) - (wantLangs.indexOf(b.lang) + 1 || 99)));
        return files.length ? [...files, ...embSorted] : [...embSorted, ...files];
      })()
    };
  }
  await launch(playerId, t.file, { sub: found.subs[0]?.path, start }, settings);
  return { mode: 'external' };
});

ipcMain.handle('discover', async (_e, force) => {
  try { return await require('./metadata').discover(store, { force: !!force }); }
  catch (e) { return store.data.discover ? { ...store.data.discover, offline: true } : { error: e.message }; }
});
ipcMain.handle('discover-extra', async (_e, { kind, id }) => {
  try { return await require('./metadata').discoverExtra(store, kind, id); } catch { return null; }
});
ipcMain.handle('probe', async (_e, file) => {
  const info = await tx.probe(file);
  return info ? { ...info, canConvert: tx.available(), txBase: `cv://tx/${enc(file)}` } : { canConvert: false };
});
ipcMain.handle('stop-convert', () => tx.stopAll());

// Text subtitle tracks inside the video file (SRT/ASS in MKV, mov_text in MP4). Picture subs (PGS/VobSub) can't be drawn here.
async function builtInSubs(file) {
  const info = await tx.probe(file).catch(() => null);
  return (info?.subtitles || []).filter(s => s.text).map(s => ({
    label: [tx.langName(s.lang) || s.title || `Track ${s.index + 1}`, s.forced ? 'forced' : '', 'in file'].filter(Boolean).join(' · '),
    lang: (s.lang || '').slice(0, 2), url: `cv://emb/${enc(file)}?s=${s.index}`, builtIn: true, forced: s.forced
  }));
}
const subTried = file => (store.data.subTried ||= {})[file] ||= [];
const subOpts = async file => ({ duration: (await tx.probe(file).catch(() => null))?.duration || 0, tried: subTried(file), onTried: id => { subTried(file).push(id); store.save(); } });

ipcMain.handle('find-subtitles', async (_e, { id, season, episode }) => {
  const item = store.data.items[id];
  const t = resolveTarget(item, season, episode);
  const r = await subs.ensureSubtitles(t.file, t.ctx, store.settings, { force: true, ...(await subOpts(t.file)) });
  const emb = await builtInSubs(t.file);
  return [...r.subs.map(s => ({ label: s.label, lang: s.lang, url: `cv://sub/${enc(s.path)}` })), ...emb];
});

ipcMain.handle('add-subtitle-file', async (_e, { file }) => {
  const r = await dialog.showOpenDialog(win, { title: 'Load subtitle', defaultPath: path.dirname(file), filters: [{ name: 'Subtitles', extensions: ['srt', 'vtt', 'ass', 'ssa'] }], properties: ['openFile'] });
  if (r.canceled) return null;
  const p = r.filePaths[0];
  return { label: path.basename(p), lang: '', url: `cv://sub/${enc(p)}` };
});

// Remove a title from Continue watching (your resume spot is kept; playing it again brings it back)
ipcMain.handle('dismiss-continue', (_e, { id, undo }) => {
  store.data.dismissed ||= {};
  if (undo) delete store.data.dismissed[id]; else store.data.dismissed[id] = Date.now();
  store.save();
  return store.data.dismissed;
});
// Skip intro: where a show's opening ends (learned when you mark it once in the player)
ipcMain.handle('set-intro', (_e, { id, start, end }) => {
  store.data.intros ||= {};
  if (end == null) delete store.data.intros[id]; else store.data.intros[id] = { start: Math.max(0, start || 0), end };
  store.save();
  return store.data.intros;
});
ipcMain.handle('save-progress', (_e, { file, pos, dur }) => {
  if (!file || !dur) return;
  store.data.progress[file] = { pos, dur, at: Date.now() };
  store.save();
});

// ---------- Library ----------
ipcMain.handle('get-state', () => stateForUi());
// Profiles, storage, tidy files
// Phone remote + watch on other devices (local Wi-Fi only, off until turned on)
const remote = require('./remote').createRemote({
  get store() { return store; }, tx, subs, getState: () => stateForUi(),
  sendCmd: c => send('remote-cmd', c),
  onChange: () => send('remote-info', remote.info())
});
ipcMain.handle('remote-info', () => remote.info());
ipcMain.handle('remote-start', () => remote.start());
ipcMain.handle('remote-stop', () => remote.stop());
ipcMain.handle('remote-code', () => remote.newCode());
ipcMain.handle('remote-qr', async () => { const i = remote.info(); return i.url ? require('qrcode').toDataURL(i.url, { margin: 1, width: 360, color: { dark: '#0b0d12', light: '#ffffff' } }) : null; });
let nowPlaying = null;
ipcMain.on('remote-state', (_e, np) => {
  nowPlaying = np; remote.setNowPlaying(np);
  // keep the PC smooth while a video plays: music analysis waits
  analyzerInst?.pause(np?.kind === 'video' && !np.paused);
});
// Offline AI: audiobook transcripts and subtitles made from the audio
let sttInst = null;
const stt = () => (sttInst ||= require('./transcribe').createTranscriber({
  store, tx, ffmpegPath: tx.ffmpegPath, dataDir: path.dirname(store.file), appRoot: path.join(__dirname, '..', '..'),
  send: (ch, d) => send(ch, d), fetchImpl: (u) => net.fetch(u)
}));
ipcMain.handle('stt-state', () => stt().state());
ipcMain.handle('stt-model', (_e, q) => stt().downloadModel(q).then(() => stt().state()));
ipcMain.handle('stt-cancel', (_e, id) => stt().cancel(id));
ipcMain.handle('stt-start', (_e, o) => {
  if (o.kind === 'video') {
    const item = store.data.items[o.id]; if (!item) throw new Error('Not in library');
    const t = resolveTarget(item, o.s, o.e);
    return stt().enqueue({ id: 'v:' + t.file, kind: 'video', files: [t.file], title: t.label, translate: !!o.translate, lang: o.lang || 'auto', startAt: o.startAt || 0, urgent: !!o.urgent });
  }
  // Audiobooks: every section (a part file, or a chapter of a single-file book) is its own job,
  // so each one is ready as soon as it's done and you can do just the one you're listening to.
  const known = f => !!store.data.audio?.files?.[f];
  const secs = (o.sections || []).filter(x => x && known(x.file));
  if (secs.length) {
    let st;
    for (const x of o.urgent ? [...secs].reverse() : secs) { // urgent ones jump the line, so keep their order
      const range = Number.isFinite(+x.end) && +x.end > 0 ? [Math.max(0, +x.start || 0), +x.end] : null;
      st = stt().enqueue({ id: `b:${o.id}#s${x.i | 0}`, kind: 'book', files: [x.file], range, title: x.title ? `${o.title || 'Audiobook'} · ${x.title}` : (o.title || 'Audiobook'), lang: o.lang || 'auto', urgent: !!o.urgent });
    }
    return st;
  }
  const files = (o.files || []).filter(known);
  if (!files.length) throw new Error('Book not found');
  return stt().enqueue({ id: 'b:' + o.id, kind: 'book', files, title: o.title || 'Audiobook', lang: o.lang || 'auto' });
});
ipcMain.handle('stt-transcript', (_e, files) => Object.fromEntries((files || []).map(f => [f, stt().transcript(f)?.segments || null])));
ipcMain.handle('stt-has', (_e, files) => (files || []).map(f => { const t = stt().transcript(f); return t ? { complete: !!t.complete, n: t.segments.length, chunks: t.chunks || [], chunk: require('./transcribe').CHUNK } : null; }));
ipcMain.handle('ai-sub', async (_e, file) => {
  const p = stt().aiSubFor(file) || (await subs.findLocalSubs(file)).find(s => s.ai)?.path;
  return p ? { url: `cv://sub/${enc(p)}?v=${Date.now()}`, label: 'English · made by AI' } : null;
});
// Switch from Plex: copy what you've watched
const plex = require('./plex');
let plexServers = [];
ipcMain.handle('plex-login', async () => {
  const { id, url } = await plex.startLogin(store);
  shell.openExternal(url);
  const token = await plex.waitLogin(store, id);
  plexServers = await plex.servers(store, token);
  return plexServers.map((s, i) => ({ i, name: s.name, owned: s.owned }));
});
ipcMain.handle('plex-import', async (_e, i) => {
  const srv = plexServers[i]; if (!srv) throw new Error('Sign in with Plex again');
  const r = await plex.importWatched(store, srv, p => send('plex-progress', p));
  send('library', stateForUi());
  return r;
});
// Music and audiobooks
const audio = require('./audio');
const audioArt = require('./audioart').createArt({ get store() { return store; }, fetchImpl: (u, o) => net.fetch(u, o), keys: () => store.settings, onChange: () => send('audio', audio.audioState(store)) });
// Tempo, key, energy, intro/outro for every song, in a low-priority background process
let analyzerInst = null;
const analyzer = () => (analyzerInst ||= require('./analysis').createAnalyzer({
  getStore: () => store, ffmpegPath: tx.ffmpegPath, send: (c, d) => send(c, d),
  onBatch: () => send('audio', audio.audioState(store))
}));
ipcMain.handle('analysis-status', () => analyzer().status());
ipcMain.handle('reanalyze', (_e, f) => analyzer().reanalyze(f));
ipcMain.handle('like-track', (_e, { file, on }) => {
  store.data.likes ||= {};
  if (on) store.data.likes[file] = Date.now(); else delete store.data.likes[file];
  store.save(); return store.data.likes;
});
// Liked songs as a real folder: copies them (originals stay where they are)
ipcMain.handle('copy-likes', async () => {
  const files = Object.keys(store.data.likes || {}).filter(f => fs.existsSync(f));
  if (!files.length) return { copied: 0 };
  const r = await dialog.showOpenDialog(win, { title: 'Choose where to put your liked songs', defaultPath: app.getPath('music'), buttonLabel: 'Copy here', properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const dir = path.join(r.filePaths[0], 'Showtrove Likes');
  await fs.promises.mkdir(dir, { recursive: true });
  let copied = 0, skipped = 0;
  for (const f of files) {
    const to = path.join(dir, path.basename(f));
    try { await fs.promises.copyFile(f, to, fs.constants.COPYFILE_EXCL); copied++; } catch { skipped++; }
  }
  return { copied, skipped, dir };
});
ipcMain.handle('rate-track', (_e, { file, stars }) => { store.data.ratings ||= {}; if (stars) store.data.ratings[file] = Math.max(1, Math.min(5, +stars)); else delete store.data.ratings[file]; store.save(); });
ipcMain.handle('save-set', (_e, set) => {
  const sets = (store.data.djSets ||= []);
  const i = sets.findIndex(s => s.id === set.id);
  const clean = { id: set.id, name: String(set.name || 'My set').slice(0, 80), tracks: (set.tracks || []).filter(f => store.data.audio?.files?.[f]), vibe: set.vibe, approved: !!set.approved, at: Date.now() };
  if (i >= 0) sets[i] = clean; else sets.unshift(clean);
  store.save(); return sets;
});
ipcMain.handle('delete-set', (_e, id) => { store.data.djSets = (store.data.djSets || []).filter(s => s.id !== id); store.save(); return store.data.djSets; });
ipcMain.handle('save-tracklist', async (_e, { name, text, m3u }) => {
  const safe = String(name || 'Showtrove mix').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim() || 'Showtrove mix';
  const r = await dialog.showSaveDialog(win, { title: 'Save tracklist', defaultPath: path.join(app.getPath('music'), `${safe} - tracklist.txt`), filters: [{ name: 'Text', extensions: ['txt'] }] });
  if (r.canceled || !r.filePath) return null;
  await fs.promises.writeFile(r.filePath, text.replace(/\n/g, '\r\n'), 'utf8');
  let m3uPath = null;
  if (m3u) { m3uPath = r.filePath.replace(/\.txt$/i, '') + '.m3u8'; await fs.promises.writeFile(m3uPath, m3u, 'utf8'); }
  return { file: r.filePath, m3u: m3uPath };
});
const scanAudioNow = () => audio.scanAudio(store, p => send('audio-progress', p)).then(st => {
  send('audio', st);
  setTimeout(() => analyzer().enqueueAll(), 1500);
  if (net.isOnline()) audioArt.run().catch(() => {}); // covers and artist photos for what's missing
  return st;
});
ipcMain.handle('audio-state', () => audio.audioState(store));
ipcMain.handle('rescan-audio', () => scanAudioNow());
ipcMain.handle('add-audio-folder', async (_e, kind) => {
  const r = await dialog.showOpenDialog(win, { title: kind === 'books' ? 'Choose your audiobooks folder' : 'Choose your music folder', properties: ['openDirectory', 'multiSelections'] });
  if (r.canceled) return audio.audioState(store);
  store.data.audioFolders ||= [];
  for (const f of r.filePaths) if (!store.data.audioFolders.some(x => x.path === f)) store.data.audioFolders.push({ path: f, kind: kind === 'books' ? 'books' : 'music' });
  store.save();
  return scanAudioNow();
});
ipcMain.handle('remove-audio-folder', (_e, p) => { store.data.audioFolders = (store.data.audioFolders || []).filter(f => f.path !== p); return scanAudioNow(); });
ipcMain.handle('book-progress', (_e, { id, file, pos, speed, done }) => {
  store.data.bookProgress ||= {};
  store.data.bookProgress[id] = { file, pos, speed, done: !!done, at: Date.now() };
  store.save();
});
ipcMain.handle('audio-played', (_e, key) => { store.data.audioRecent ||= {}; store.data.audioRecent[key] = Date.now(); store.save(); });
ipcMain.handle('chapters', async (_e, file) => (await tx.probe(file).catch(() => null))?.chapters || []);
ipcMain.handle('switch-profile', (_e, id) => { feat.switchProfile(store, id); return stateForUi(); });
ipcMain.handle('save-profile', (_e, p) => { feat.saveProfile(store, p); return stateForUi(); });
ipcMain.handle('remove-profile', (_e, id) => { feat.removeProfile(store, id); return stateForUi(); });
ipcMain.handle('storage-report', () => feat.storageReport(store));
ipcMain.handle('tidy-plan', (_e, ids) => feat.tidyPlan(store, ids));
ipcMain.handle('tidy-apply', async (_e, moves) => { stopWatching(); const r = await feat.tidyApply(store, moves); restartWatchers(); await rescan(); return { ...r, state: stateForUi() }; });
ipcMain.handle('tidy-undo', async () => { stopWatching(); const r = await feat.tidyUndo(store); restartWatchers(); await rescan(); return { ...r, state: stateForUi() }; });
ipcMain.handle('rescan', () => { scanAudioNow().catch(() => {}); return rescan(); });
ipcMain.handle('add-folder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a folder with movies or TV shows', properties: ['openDirectory', 'multiSelections'] });
  if (r.canceled) return stateForUi();
  for (const f of r.filePaths) if (!store.data.folders.includes(f)) store.data.folders.push(f);
  store.save();
  restartWatchers();
  await rescan();
  return stateForUi();
});
ipcMain.handle('remove-folder', async (_e, folder) => {
  store.data.folders = store.data.folders.filter(f => f !== folder);
  await rescan();
  restartWatchers();
  return stateForUi();
});
ipcMain.handle('save-settings', (_e, patch) => {
  const before = store.settings;
  store.setSettings(patch);
  if (patch.tmdbKey && patch.tmdbKey !== before.tmdbKey) {
    for (const it of Object.values(store.data.items)) if (it.metaStatus === 'error') it.metaStatus = 'pending';
    fetchMeta();
  }
  // New OMDb key: go back and add IMDb / Rotten Tomatoes scores to everything already in the library
  if (patch.omdbKey && patch.omdbKey !== before.omdbKey) {
    for (const it of Object.values(store.data.items)) if (it.metaStatus === 'ok' && !it.meta?.imdbRating) it.metaStatus = 'pending';
    fetchMeta();
  }
  // Different language for titles/plots: re-download details
  if (patch.metadataLanguage && patch.metadataLanguage !== before.metadataLanguage) {
    for (const it of Object.values(store.data.items)) if (it.metaStatus === 'ok') it.metaStatus = 'pending';
    fetchMeta();
  }
  // New fanart.tv key: fetch title logos for everything missing one
  if (patch.fanartKey && patch.fanartKey !== before.fanartKey) {
    for (const it of Object.values(store.data.items)) if (it.metaStatus === 'ok' && !it.meta?.logo) it.metaStatus = 'pending';
    fetchMeta();
  }
  return stateForUi();
});
ipcMain.handle('refresh-item', async (_e, id) => {
  const it = store.data.items[id];
  if (it) { it.metaStatus = 'pending'; if (it.meta?.seasons) for (const s of Object.values(it.meta.seasons)) s.checked = false; }
  await fetchMeta();
  return store.data.items[id];
});
ipcMain.handle('refresh-all', async () => {
  for (const it of Object.values(store.data.items)) it.metaStatus = 'pending';
  fetchMeta({ retryNotFound: true });
});
ipcMain.handle('search-tmdb', (_e, { query, type }) => searchTmdb(query, type, store.settings));
ipcMain.handle('fix-match', async (_e, { id, tmdbId, type }) => {
  const it = store.data.items[id];
  it.override = { tmdbId };
  if (type && type !== it.type) it.type = type;
  it.metaStatus = 'pending';
  await fetchMeta();
  return store.data.items[id];
});
// Flags: priority labels the user puts on titles (high / medium / low, or null to clear)
ipcMain.handle('set-flag', (_e, { id, level }) => {
  const it = store.data.items[id]; if (!it) return null;
  if (['high', 'medium', 'low'].includes(level)) it.flag = { level, at: it.flag?.level === level ? it.flag.at : Date.now() };
  else delete it.flag;
  store.save();
  return it;
});
ipcMain.handle('mark-watched', (_e, { file, watched }) => {
  if (watched) store.data.progress[file] = { pos: 1, dur: 1, at: Date.now(), watched: true };
  else delete store.data.progress[file];
  store.save();
  return store.data.progress;
});
ipcMain.handle('browse-exe', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose player .exe', filters: [{ name: 'Programs', extensions: ['exe'] }], properties: ['openFile'] });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('open-external', (_e, url) => { if (/^https:\/\//.test(url)) shell.openExternal(url); });
ipcMain.handle('show-in-folder', (_e, file) => shell.showItemInFolder(file));
ipcMain.handle('toggle-fullscreen', () => { win.setFullScreen(!win.isFullScreen()); return win.isFullScreen(); });
ipcMain.handle('set-fullscreen', (_e, v) => { win.setFullScreen(!!v); });

// Pop-out player: the window shrinks into a small video that floats over your other apps
let compact = null; // where the window was before, to put it back
// The music / audiobook pop-out is see-through so you can see what's behind it.
// Windows 11: a frosted-glass (acrylic) background behind crisp text. Elsewhere: the whole window goes
// slightly transparent and turns solid while the mouse is over it, so it's always easy to read.
const POP_OPACITY = 0.86;
function winBuild() { try { return +require('os').release().split('.')[2] || 0; } catch { return 0; } }
function seeThrough(on) {
  if (!win || win.isDestroyed()) return null;
  try {
    if (process.platform === 'win32' && typeof win.setBackgroundMaterial === 'function' && winBuild() >= 22621) {
      win.setBackgroundColor(on ? '#00000000' : '#0b0b0f');
      win.setBackgroundMaterial(on ? 'acrylic' : 'none');
      return on ? 'material' : null;
    }
    if (process.platform !== 'linux') { win.setOpacity(on ? POP_OPACITY : 1); return on ? 'opacity' : null; }
  } catch { /* not supported here: stays solid */ }
  return null;
}
ipcMain.handle('pop-hover', (_e, over) => { if (compact?.glass === 'opacity' && !win.isDestroyed()) win.setOpacity(over ? 1 : POP_OPACITY); });
function setCompact(on, kind = 'video') {
  if (!win || win.isDestroyed()) return false;
  if (on && !compact) {
    const audio = kind === 'audio';
    if (win.isFullScreen()) win.setFullScreen(false);
    compact = { bounds: win.getNormalBounds?.() || win.getBounds(), max: win.isMaximized() };
    if (win.isMinimized()) win.restore();
    if (win.isMaximized()) win.unmaximize();
    const saved = audio ? store.data.popoutAudio : store.data.popout;
    const wa = screen.getDisplayMatching(saved || win.getBounds()).workArea;
    const w = Math.round(Math.min(saved?.width || (audio ? 400 : 480), wa.width * 0.6));
    const h = audio ? Math.round(Math.min(saved?.height || 270, wa.height * 0.7)) : Math.round(w * 9 / 16);
    const x = saved ? Math.min(Math.max(saved.x, wa.x), wa.x + wa.width - w) : wa.x + wa.width - w - 24;
    const y = saved ? Math.min(Math.max(saved.y, wa.y), wa.y + wa.height - h) : wa.y + wa.height - h - 24;
    win.setMinimumSize(audio ? 300 : 256, audio ? 160 : 144);
    win.setBounds({ x, y, width: w, height: h });
    win.setAspectRatio(audio ? 0 : 16 / 9);
    // audio: a level above other always-on-top windows, so it stays in front while you use other apps
    win.setAlwaysOnTop(true, audio ? 'screen-saver' : 'floating');
    win.setVisibleOnAllWorkspaces?.(true);
    win.setMaximizable(false);
    if (audio) { compact.glass = seeThrough(true); win.moveTop?.(); }
    if (process.platform === 'win32') { try { win.setTitleBarOverlay({ color: '#00000000', symbolColor: '#00000000', height: 1 }); } catch { /* older Windows */ } }
    compact.kind = kind;
    send('compact', { on: true, kind, glass: compact.glass || null });
  } else if (!on && compact) {
    try { store.data[compact.kind === 'audio' ? 'popoutAudio' : 'popout'] = win.getBounds(); store.save(); } catch { /* fine */ }
    const was = compact.kind;
    if (compact.glass) seeThrough(false);
    win.setAlwaysOnTop(false);
    win.setVisibleOnAllWorkspaces?.(false);
    win.setAspectRatio(0);
    win.setMaximizable(true);
    win.setMinimumSize(640, 480);
    if (process.platform === 'win32') { try { win.setTitleBarOverlay({ color: '#00000000', symbolColor: '#ffffff', height: 40 }); } catch { /* older Windows */ } }
    win.setBounds(compact.bounds);
    if (compact.max) win.maximize();
    compact = null;
    send('compact', { on: false, kind: was });
    win.focus();
  }
  return !!compact;
}
ipcMain.handle('set-compact', (_e, on, kind) => setCompact(!!on, kind === 'audio' ? 'audio' : 'video'));

// ---------- App ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1400, height: 880, minWidth: 640, minHeight: 480,
    backgroundColor: '#0b0b0f',
    title: 'Showtrove',
    icon: path.join(__dirname, '..', 'renderer', 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: process.platform === 'win32' ? { color: '#00000000', symbolColor: '#ffffff', height: 40 } : undefined,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Big screens: scale the whole interface up (like a TV app) instead of leaving it tiny
  const fitZoom = () => {
    if (win.isDestroyed()) return;
    const [w, h] = win.getContentSize();
    const z = Math.max(1, Math.min(1.6, Math.min(w / 1600, h / 1000)));
    win.webContents.setZoomFactor(Math.round(z * 20) / 20);
  };
  win.on('resize', fitZoom);
  win.webContents.on('did-finish-load', fitZoom);
  win.on('enter-full-screen', () => send('fullscreen', true));
  // Minimising while a video plays pops it out instead, so you can keep watching over other apps
  win.on('minimize', () => {
    if (compact || store?.settings?.popOutOnMinimize === false) return;
    if (nowPlaying?.kind === 'video' && !nowPlaying.paused) setImmediate(() => { win.restore(); setCompact(true); });
    else if ((nowPlaying?.kind === 'book' || nowPlaying?.kind === 'music') && !nowPlaying.paused) setImmediate(() => { win.restore(); setCompact(true, 'audio'); });
  });
  win.on('leave-full-screen', () => send('fullscreen', false));
}

app.whenReady().then(async () => {
  store = new Store(process.env.SHOWTROVE_DATA || app.getPath('userData'));
  feat.ensureProfiles(store);
  registerProtocol();
  setTimeout(() => scanAudioNow().catch(() => {}), 2500);
  setTimeout(() => { try { remote.autoStart(); } catch { /* port busy */ } }, 3000);
  createWindow();
  restartWatchers();
  win.webContents.once('did-finish-load', () => rescan());
  if (process.env.CV_HOOK) require(process.env.CV_HOOK)(win, app); // test automation only
  setupUpdates();

  // Safety net: rescan every 10 minutes and when you come back to the window
  let lastScan = Date.now();
  const softRescan = () => { if (Date.now() - lastScan > 60000) { lastScan = Date.now(); rescan(); } };
  setInterval(softRescan, 10 * 60 * 1000);
  win.on('focus', softRescan);

  // Came back online? Fetch whatever was waiting.
  let wasOnline = net.isOnline();
  setInterval(() => {
    const now = net.isOnline();
    if (now !== wasOnline) { send('online', now); if (now) fetchMeta(); }
    wasOnline = now;
  }, 15000);
});

/* ---------- Auto-update from GitHub Releases ---------- */
function setupUpdates() {
  if (!app.isPackaged) return;
  // Microsoft Store version: the Store installs updates itself
  if (process.windowsStore) { ipcMain.handle('install-update', () => {}); ipcMain.handle('check-updates', () => null); return; }
  let autoUpdater;
  try { ({ autoUpdater } = require('electron-updater')); } catch { return; }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-available', i => send('update', { state: 'downloading', version: i.version }));
  autoUpdater.on('update-downloaded', i => send('update', { state: 'ready', version: i.version }));
  autoUpdater.on('error', e => console.log('update check failed:', e?.message));
  ipcMain.handle('install-update', () => autoUpdater.quitAndInstall(false, true));
  ipcMain.handle('check-updates', async () => {
    try { const r = await autoUpdater.checkForUpdates(); return r?.updateInfo?.version || null; } catch { return null; }
  });
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 8000);
  setInterval(check, 4 * 60 * 60 * 1000);
}
ipcMain.handle('app-version', () => app.getVersion());

/* ---------- Hidden titles + PIN ---------- */
const crypto = require('crypto');
const pinHash = pin => crypto.createHash('sha256').update('showtrove:' + String(pin)).digest('hex');
ipcMain.handle('set-hidden', (_e, { id, hidden }) => {
  const it = store.data.items[id]; if (!it) return stateForUi();
  it.hidden = !!hidden;
  if (!hidden && it.metaStatus === 'skipped') { it.metaStatus = 'pending'; fetchMeta(); }
  store.save();
  return stateForUi();
});
ipcMain.handle('pin-status', () => ({ set: !!store.data.pin }));
ipcMain.handle('pin-check', (_e, pin) => !!store.data.pin && store.data.pin === pinHash(pin));
ipcMain.handle('pin-set', (_e, { pin, old }) => {
  if (store.data.pin && store.data.pin !== pinHash(old)) return false;
  if (!/^\d{4,8}$/.test(String(pin))) return false;
  store.data.pin = pinHash(pin); store.save(); return true;
});

app.on('before-quit', () => { try { store.flush(); } catch { /* ignore */ } });
app.on('window-all-closed', () => app.quit());
