// Offline speech-to-text with whisper.cpp: audiobook transcripts (read-along, search) and AI subtitles for videos.
// The model downloads once; after that everything runs on this PC with no internet.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const MODELS = {
  fast: { file: 'ggml-base.bin', size: 147951465, label: 'Fast', url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin' },
  best: { file: 'ggml-small.bin', size: 487601967, label: 'Best quality', url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin' }
};
const CHUNK = 300; // seconds of audio per step: results show up as each step finishes

// Which CHUNK-sized steps cover the [start, end) seconds of a file
function chunksFor([start, end], dur = 0) {
  const total = dur ? Math.max(1, Math.ceil(dur / CHUNK)) : Infinity;
  const a = Math.max(0, Math.floor((start || 0) / CHUNK));
  const b = Math.min(total - 1, Math.max(a, Math.ceil((end || 0) / CHUNK) - 1));
  const out = []; for (let i = Math.min(a, total - 1); i <= b; i++) out.push(i);
  return out;
}

function createTranscriber({ store, tx, ffmpegPath, dataDir, appRoot, send, fetchImpl }) {
  const modelsDir = path.join(dataDir, 'models');
  const outDir = path.join(dataDir, 'transcripts');
  const tmpDir = path.join(os.tmpdir(), 'showtrove-stt');
  const exe = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
  const bin = () => [
    process.env.SHOWTROVE_WHISPER,
    process.resourcesPath && path.join(process.resourcesPath, 'whisper', exe),
    path.join(appRoot, 'vendor', 'whisper', exe)
  ].find(p => p && fs.existsSync(p)) || null;

  const quality = () => (store.settings.aiQuality === 'best' ? 'best' : 'fast');
  const modelFile = q => path.join(modelsDir, MODELS[q].file);
  const hasModel = q => { try { return fs.statSync(modelFile(q)).size > MODELS[q].size * 0.95; } catch { return false; } };
  const keyOf = f => crypto.createHash('sha1').update(f).digest('hex').slice(0, 20);
  const transcriptFile = f => path.join(outDir, keyOf(f) + '.json');

  /* ---------- model download (the only step that needs internet) ---------- */
  let downloading = null;
  async function downloadModel(q = quality()) {
    if (hasModel(q)) return true;
    if (downloading) return downloading;
    downloading = (async () => {
      await fsp.mkdir(modelsDir, { recursive: true });
      const m = MODELS[q], part = modelFile(q) + '.part';
      const r = await fetchImpl(m.url);
      if (!r.ok) throw new Error(`Couldn't download the AI model (${r.status}). Check your internet and try again.`);
      const total = +r.headers.get('content-length') || m.size;
      const out = fs.createWriteStream(part);
      let got = 0, last = 0;
      for await (const c of r.body) {
        got += c.length;
        if (!out.write(c)) await new Promise(res => out.once('drain', res));
        if (Date.now() - last > 400) { last = Date.now(); send('stt', { type: 'model', quality: q, got, total }); }
      }
      await new Promise((res, rej) => out.end(e => (e ? rej(e) : res())));
      await fsp.rename(part, modelFile(q));
      send('stt', { type: 'model', quality: q, got: total, total, done: true });
      return true;
    })().finally(() => { downloading = null; });
    return downloading;
  }

  /* ---------- the queue ---------- */
  const jobs = []; // { id, kind: 'video'|'book', files, range?: [start, end] seconds, translate, lang, startAt, status, done, total, error }
  let running = null, proc = null, cancelled = new Set();
  const state = () => ({
    available: !!bin(), quality: quality(),
    models: Object.fromEntries(Object.entries(MODELS).map(([k, m]) => [k, { label: m.label, size: m.size, ready: hasModel(k) }])),
    jobs: jobs.map(j => ({ id: j.id, kind: j.kind, title: j.title, status: j.status, pct: j.pct || 0, error: j.error || null, translate: !!j.translate }))
  });
  const emit = j => send('stt', { type: 'job', job: { id: j.id, kind: j.kind, title: j.title, status: j.status, pct: j.pct || 0, error: j.error || null, files: j.files }, state: state() });

  function enqueue(job) {
    const existing = jobs.find(j => j.id === job.id && (j.status === 'queued' || j.status === 'running'));
    if (existing) {
      if (job.startAt != null) existing.startAt = job.startAt;
      if (job.urgent && existing.status === 'queued') { jobs.splice(jobs.indexOf(existing), 1); jobs.unshift(existing); }
      return state();
    }
    for (let i = jobs.length - 1; i >= 0; i--) if (jobs[i].id === job.id) jobs.splice(i, 1);
    const j = { ...job, status: 'queued', pct: 0 };
    // what you're watching right now goes first
    if (job.urgent) jobs.unshift(j); else jobs.push(j);
    emit(j);
    pump();
    return state();
  }
  function cancel(id) {
    const j = jobs.find(x => x.id === id); if (!j) return state();
    cancelled.add(id);
    if (running === j && proc) { try { proc.kill(); } catch { /* gone */ } }
    j.status = 'cancelled'; emit(j);
    jobs.splice(jobs.indexOf(j), 1);
    return state();
  }

  async function pump() {
    if (running) return;
    const j = jobs.find(x => x.status === 'queued'); if (!j) return;
    running = j; j.status = 'running'; emit(j);
    try {
      if (!bin()) throw new Error('The offline AI isn\'t included in this version.');
      if (!hasModel(quality())) { j.status = 'downloading'; emit(j); await downloadModel(quality()); j.status = 'running'; emit(j); }
      await runJob(j);
      if (!cancelled.has(j.id)) { j.status = 'done'; j.pct = 100; emit(j); }
    } catch (e) {
      if (!cancelled.has(j.id)) { j.status = 'error'; j.error = e.message; emit(j); }
    } finally {
      cancelled.delete(j.id);
      running = null; proc = null;
      const i = jobs.indexOf(j); if (i >= 0 && j.status === 'done') setTimeout(() => { const k = jobs.indexOf(j); if (k >= 0) jobs.splice(k, 1); }, 60000);
      pump();
    }
  }

  async function runJob(j) {
    await fsp.mkdir(tmpDir, { recursive: true });
    await fsp.mkdir(outDir, { recursive: true });
    // plan every step across all files first, so progress is honest
    const plan = [];
    for (const f of j.files) {
      const dur = (await tx.probe(f).catch(() => null))?.duration || 0;
      const n = Math.max(1, Math.ceil(dur / CHUNK));
      let order = [...Array(n).keys()];
      if (j.range) order = chunksFor(j.range, dur); // one section of a book: only the steps that cover it
      else if (j.startAt && j.files.length === 1) { const s = Math.min(n - 1, Math.floor(j.startAt / CHUNK)); order = [...order.slice(s), ...order.slice(0, s)]; }
      for (const i of order) plan.push({ file: f, i, dur });
    }
    const results = new Map(); // file -> { segments: [], done: Set }
    for (const f of j.files) results.set(f, loadPartial(f, j));
    const todo = plan.filter(p => !results.get(p.file).done.has(p.i));
    let step = plan.length - todo.length;
    for (const p of todo) {
      if (cancelled.has(j.id)) return;
      const segs = await transcribeChunk(p.file, p.i * CHUNK, j, frac => { j.pct = Math.round(((step + frac) / plan.length) * 100); emitThrottled(j); });
      const r = results.get(p.file);
      r.segments = r.segments.filter(s => s.s < p.i * CHUNK || s.s >= (p.i + 1) * CHUNK).concat(segs).sort((a, b) => a.s - b.s);
      r.done.add(p.i);
      step++;
      j.pct = Math.round((step / plan.length) * 100);
      await save(p.file, j, r, Math.ceil(p.dur / CHUNK));
      emit(j);
    }
  }
  let lastEmit = 0;
  function emitThrottled(j) { if (Date.now() - lastEmit > 700) { lastEmit = Date.now(); emit(j); } }

  // Resume: chunks already finished in an earlier run aren't redone
  function loadPartial(f, j) {
    try {
      const d = JSON.parse(fs.readFileSync(transcriptFile(f), 'utf8'));
      if (d.translate === !!j.translate && d.model === quality()) return { segments: d.segments || [], done: new Set(d.chunks || []) };
    } catch { /* none yet */ }
    return { segments: [], done: new Set() };
  }
  async function save(f, j, r, totalChunks) {
    const complete = r.done.size >= totalChunks;
    const data = { file: f, translate: !!j.translate, model: quality(), lang: r.lang || null, chunks: [...r.done], complete, at: Date.now(), segments: r.segments };
    await fsp.writeFile(transcriptFile(f), JSON.stringify(data));
    if (j.kind === 'video') await writeSrt(f, j, r.segments);
  }
  async function writeSrt(f, j, segs) {
    const lang = j.translate ? 'en' : (j.lang && j.lang !== 'auto' ? j.lang : 'xx');
    const body = segs.map((s, i) => `${i + 1}\n${ts(s.s)} --> ${ts(Math.max(s.e, s.s + 0.6))}\n${s.t}\n`).join('\n');
    const next = path.join(path.dirname(f), `${path.parse(f).name}.${lang}.ai.srt`);
    try { await fsp.writeFile(next, body); store.data.aiSubs ||= {}; store.data.aiSubs[f] = next; }
    catch { // read-only folder: keep it in Showtrove's own folder
      const own = path.join(outDir, keyOf(f) + `.${lang}.ai.srt`);
      await fsp.writeFile(own, body); store.data.aiSubs ||= {}; store.data.aiSubs[f] = own;
    }
    store.save();
  }
  const ts = s => { const ms = Math.round(s * 1000); const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, x = Math.floor(ms / 1000) % 60; return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`; };

  function run(cmd, args, onErr) {
    return new Promise((res, rej) => {
      const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      proc = p;
      try { os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed: fine */ }
      let err = '';
      p.stderr.on('data', d => { err += d; if (err.length > 20000) err = err.slice(-10000); onErr?.(String(d)); });
      p.on('error', rej);
      p.on('close', code => (code === 0 ? res() : rej(new Error(err.split('\n').filter(Boolean).slice(-2).join(' ') || `exit ${code}`))));
    });
  }
  async function transcribeChunk(file, start, j, onFrac) {
    const base = path.join(tmpDir, `${keyOf(file)}_${start}`);
    const wav = base + '.wav';
    await run(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-ss', String(start), '-t', String(CHUNK), '-i', file, '-map', '0:a:0?', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav]);
    const st = await fsp.stat(wav).catch(() => null);
    if (!st || st.size < 2000) { await fsp.rm(wav, { force: true }); return []; }
    const threads = Math.max(1, Math.min(8, os.cpus().length - 1));
    const args = ['-m', modelFile(quality()), '-f', wav, '-oj', '-of', base, '-t', String(threads), '-pp', '-l', j.translate ? (j.lang || 'auto') : (j.lang || 'auto')];
    if (j.translate) args.push('-tr');
    await run(bin(), args, s => { const m = /progress\s*=\s*(\d+)%/.exec(s); if (m) onFrac(+m[1] / 100); });
    let segs = [];
    try {
      const d = JSON.parse(await fsp.readFile(base + '.json', 'utf8'));
      segs = (d.transcription || []).map(x => ({ s: start + x.offsets.from / 1000, e: start + x.offsets.to / 1000, t: String(x.text || '').trim() }))
        .filter(x => x.t && !/^\[(BLANK_AUDIO|MUSIC|SOUND|NOISE|Music|music)\]$|^\((music|silence)\)$/i.test(x.t));
    } catch { /* nothing heard */ }
    await fsp.rm(wav, { force: true }); await fsp.rm(base + '.json', { force: true });
    return segs;
  }

  function transcript(f) { try { return JSON.parse(fs.readFileSync(transcriptFile(f), 'utf8')); } catch { return null; } }
  function aiSubFor(f) { const p = store.data.aiSubs?.[f]; return p && fs.existsSync(p) ? p : null; }

  return { state, enqueue, cancel, downloadModel, transcript, aiSubFor, available: () => !!bin(), MODELS };
}

module.exports = { createTranscriber, chunksFor, CHUNK };
