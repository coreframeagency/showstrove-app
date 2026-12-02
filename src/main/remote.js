// Phone remote + "watch on any device at home": a small web server on your home Wi-Fi.
// Off until you turn it on in Settings. Every request needs the pairing code from the QR.

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT_DEFAULT = 8737;
const VIDEO_DIRECT = new Set(['.mp4', '.m4v', '.webm', '.mov']);
const OK_VCODEC = new Set(['h264', 'vp8', 'vp9', 'av1']);
const OK_ACODEC = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
const MIME = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.jpg': 'image/jpeg', '.png': 'image/png',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.m4b': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav' };

const b64 = s => Buffer.from(s, 'utf8').toString('base64url');
const unb64 = s => Buffer.from(s, 'base64url').toString('utf8');

function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (/^169\.254\./.test(a.address)) continue;
      const score = /^192\.168\./.test(a.address) ? 0 : /^10\./.test(a.address) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(a.address) ? 2 : 5;
      out.push({ ip: a.address, name, score: score + (/vethernet|virtual|vmware|vbox|hyper-v|wsl|docker/i.test(name) ? 10 : 0) });
    }
  }
  return out.sort((a, b) => a.score - b.score).map(a => a.ip);
}

function createRemote(ctx) {
  const { tx, subs, getState, sendCmd, onChange } = ctx;
  let server = null, port = null, nowPlaying = null, lastSeen = 0;
  const cfg = () => (ctx.store.data.remote ||= { enabled: false, token: crypto.randomBytes(6).toString('base64url') });

  function info() {
    const c = cfg(), ips = lanAddresses();
    const url = server && ips[0] ? `http://${ips[0]}:${port}/?k=${c.token}` : null;
    return { enabled: !!c.enabled, running: !!server, port, url, ips, phoneConnected: Date.now() - lastSeen < 15000 };
  }
  async function start() {
    if (server) return info();
    cfg().enabled = true; ctx.store.save();
    server = http.createServer((req, res) => handle(req, res).catch(e => { try { res.writeHead(500); res.end(String(e.message || e)); } catch { /* closed */ } }));
    for (const p of [cfg().port || PORT_DEFAULT, PORT_DEFAULT + 1, PORT_DEFAULT + 2, 0]) {
      try { await new Promise((ok, bad) => { server.once('error', bad); server.listen(p, '0.0.0.0', () => { server.off('error', bad); ok(); }); }); port = server.address().port; break; }
      catch { /* port busy: try the next */ }
    }
    cfg().port = port; ctx.store.save();
    onChange?.();
    return info();
  }
  function stop() {
    cfg().enabled = false; ctx.store.save();
    tx.stopSlot?.('remote');
    if (server) { server.close(); server.closeAllConnections?.(); server = null; port = null; }
    onChange?.();
    return info();
  }
  function newCode() { cfg().token = crypto.randomBytes(6).toString('base64url'); ctx.store.save(); onChange?.(); return info(); }

  /* ---------- request handling ---------- */
  const json = (res, obj, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const cookieToken = req => /(?:^|;\s*)st_k=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  async function readBody(req) { let s = ''; for await (const c of req) { s += c; if (s.length > 1e5) break; } try { return JSON.parse(s || '{}'); } catch { return {}; } }

  function itemFile(id, s, e) {
    const it = ctx.store.data.items[id]; if (!it) return null;
    if (it.type === 'tv') { const ep = it.episodes[`${s}x${e}`]; return ep ? { it, file: ep.path, ep } : null; }
    return { it, file: it.files[0] };
  }
  function sendFile(req, res, file, type) {
    return fsp.stat(file).then(({ size }) => {
      const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
      if (range) {
        const start = range[1] ? +range[1] : 0, end = range[2] ? Math.min(+range[2], size - 1) : size - 1;
        res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' });
        fs.createReadStream(file, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes' });
        fs.createReadStream(file).pipe(res);
      }
    });
  }
  const allowedFile = f => {
    const d = ctx.store.data;
    for (const it of Object.values(d.items)) {
      if (it.type === 'movie' ? it.files.includes(f) : Object.values(it.episodes).some(e => e.path === f)) return true;
    }
    return !!d.audio?.files?.[f];
  };

  async function handle(req, res) {
    const u = new URL(req.url, 'http://x');
    const c = cfg();
    const k = u.searchParams.get('k') || cookieToken(req);
    if (k !== c.token) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<meta name="viewport" content="width=device-width"><body style="background:#111;color:#eee;font:16px system-ui;padding:40px;text-align:center"><h2>Scan the QR code again</h2><p>Open Showtrove on your PC → Settings → Phone and other devices.</p>');
    }
    lastSeen = Date.now();
    const p = u.pathname;

    if (p === '/' || p === '/index.html') {
      const page = await fsp.readFile(path.join(__dirname, '..', 'web', 'remote.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': `st_k=${c.token}; Path=/; Max-Age=31536000; SameSite=Lax`, 'Cache-Control': 'no-store' });
      return res.end(page);
    }
    if (p === '/icon.png') return sendFile(req, res, path.join(__dirname, '..', 'web', 'icon.png'), 'image/png').catch(() => { res.writeHead(404); res.end(); });
    if (p.startsWith('/img/')) {
      const f = path.join(ctx.store.imagesDir, path.basename(decodeURIComponent(p.slice(5))));
      if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'image/jpeg', 'Cache-Control': 'max-age=31536000' });
      return fs.createReadStream(f).pipe(res);
    }
    if (p === '/api/library') {
      const st = getState();
      const hidden = i => i.hidden === true || (i.hidden !== false && st.settings?.autoHideAdult !== false && (i.autoAdult || i.meta?.adult));
      const prof = (st.profiles || []).find(x => x.id === st.activeProfile);
      const kidsRe = /^(G|PG|U|TV-Y|TV-Y7|TV-Y7-FV|TV-G|TV-PG)$/i;
      const kidsOk = i => { const c2 = i.meta?.certification, g = i.meta?.genres || []; if (g.includes('Horror')) return false; return c2 ? kidsRe.test(c2) : g.some(x => x === 'Family' || x === 'Animation'); };
      const items = Object.values(ctx.store.data.items).filter(i => !hidden(i) && (!prof?.kids || kidsOk(i))).map(i => ({
        id: i.id, type: i.type, title: i.meta?.title || i.title, year: i.meta?.year || i.year, poster: i.meta?.poster || null, backdrop: i.meta?.backdrop || null,
        genres: i.meta?.genres || [], rating: i.meta?.imdbRating || i.meta?.rating || null, overview: i.meta?.overview || '', logo: i.meta?.logo || null,
        added: Math.max(i.addedAt || 0, i.latestAt || 0), runtime: i.meta?.runtime || null,
        episodes: i.type === 'tv' ? Object.values(i.episodes).sort((a, b) => a.season - b.season || a.episode - b.episode).map(e => ({ s: e.season, e: e.episode, title: i.meta?.seasons?.[e.season]?.episodes?.[e.episode]?.title || null, still: i.meta?.seasons?.[e.season]?.episodes?.[e.episode]?.still || null })) : undefined
      }));
      const artA = ctx.store.data.audioArt?.albums || {};
      const music = Object.values(ctx.store.data.audio?.files || {}).filter(t => t.kind !== 'books').map(t => ({ id: b64(t.path), title: t.title, artist: t.albumArtist || t.artist, album: t.album, track: t.track, disc: t.disc, cover: t.cover || artA[`${(t.albumArtist || t.artist || 'Unknown artist').toLowerCase()}|${(t.album || 'Unknown album').toLowerCase()}`]?.cover || null, duration: t.duration }));
      return json(res, { items, music, progress: ctx.store.data.progress || {}, profile: prof?.name || null });
    }
    if (p === '/api/play-info') {
      const r = itemFile(u.searchParams.get('id'), +u.searchParams.get('s'), +u.searchParams.get('e'));
      if (!r || !fs.existsSync(r.file)) return json(res, { error: 'This file isn\'t available right now. Is the drive plugged in?' }, 404);
      const info = await tx.probe(r.file).catch(() => null);
      const ext = path.extname(r.file).toLowerCase();
      const v = info?.video?.codec, a = info?.audio?.[0]?.codec;
      const ten = info?.video?.tenBit;
      const direct = VIDEO_DIRECT.has(ext) && (!v || OK_VCODEC.has(v)) && (!a || OK_ACODEC.has(a)) && !ten;
      const mode = direct ? 'direct' : (v === 'h264' && !ten ? 'audio' : 'full');
      const prog = ctx.store.data.progress?.[r.file];
      const localSubs = await subs.findLocalSubs(r.file).catch(() => []);
      const subList = [
        ...localSubs.map(s2 => ({ label: s2.label, lang: s2.lang, url: `/sub/${b64(s2.path)}` })),
        ...(info?.subtitles || []).filter(s2 => s2.text).map(s2 => ({ label: (tx.langName(s2.lang) || s2.title || 'Subtitles') + ' · in file', lang: (s2.lang || '').slice(0, 2), url: `/emb/${b64(r.file)}?s=${s2.index}` }))
      ];
      return json(res, { mode, duration: info?.duration || 0, start: prog && prog.pos > 30 && prog.pos < prog.dur * 0.95 ? prog.pos : 0, subs: subList, canConvert: tx.available(),
        title: r.it.meta?.title || r.it.title, sub: r.ep ? `S${r.ep.season} · E${r.ep.episode}` : (r.it.meta?.year || r.it.year || '') });
    }
    if (p === '/media') {
      const r = itemFile(u.searchParams.get('id'), +u.searchParams.get('s'), +u.searchParams.get('e'));
      if (!r) { res.writeHead(404); return res.end(); }
      return sendFile(req, res, r.file, MIME[path.extname(r.file).toLowerCase()] || 'video/mp4');
    }
    if (p === '/tx') {
      const r = itemFile(u.searchParams.get('id'), +u.searchParams.get('s'), +u.searchParams.get('e'));
      if (!r) { res.writeHead(404); return res.end(); }
      const s = tx.stream(r.file, { ss: +u.searchParams.get('ss') || 0, mode: u.searchParams.get('m') === 'full' ? 'full' : 'audio', slot: 'remote', maxWidth: 1280 });
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
      s.node.pipe(res);
      req.on('close', s.kill);
      return;
    }
    if (p.startsWith('/track/')) {
      const f = unb64(p.slice(7));
      if (!allowedFile(f)) { res.writeHead(403); return res.end(); }
      return sendFile(req, res, f, MIME[path.extname(f).toLowerCase()] || 'audio/mpeg');
    }
    if (p.startsWith('/sub/')) {
      const f = unb64(p.slice(5));
      if (!/\.(srt|vtt|ass|ssa)$/i.test(f) || !fs.existsSync(f)) { res.writeHead(403); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
      return res.end(await subs.loadAsVtt(f));
    }
    if (p.startsWith('/emb/')) {
      const f = unb64(p.slice(5));
      if (!allowedFile(f)) { res.writeHead(403); return res.end(); }
      const vtt = await tx.extractSub(f, +u.searchParams.get('s') || 0, path.join(path.dirname(ctx.store.file), 'subcache'));
      res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
      return res.end(vtt);
    }
    if (p === '/api/progress' && req.method === 'POST') {
      const b = await readBody(req);
      const r = itemFile(b.id, +b.s, +b.e);
      if (r && b.dur > 0) { ctx.store.data.progress[r.file] = { pos: +b.pos || 0, dur: +b.dur, at: Date.now() }; ctx.store.save(); }
      return json(res, { ok: true });
    }
    if (p === '/api/state') return json(res, { playing: nowPlaying, at: Date.now() });
    if (p === '/api/cmd' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.cmd === 'playTracks') b.tracks = (b.tracks || []).map(unb64).filter(f => ctx.store.data.audio?.files?.[f]);
      sendCmd(b);
      return json(res, { ok: true });
    }
    res.writeHead(404); res.end();
  }

  return { start, stop, info, newCode, setNowPlaying: np => { nowPlaying = np; }, autoStart: () => cfg().enabled && start() };
}

module.exports = { createRemote, lanAddresses };
