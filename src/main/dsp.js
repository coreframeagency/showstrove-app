// Music analysis on raw audio: tempo (BPM) + first beat, musical key (+ Camelot code),
// loudness/energy, and where the intro ends and the outro starts.
// Pure JS, no network. Input: mono Float32Array at SR Hz.

const SR = 11025;

/* ---------- FFT (radix-2, in place) ---------- */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}
const hann = n => Float32Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)));

/* ---------- onset strength (spectral flux) + bass + loudness per frame ---------- */
function frames(x) {
  const N = 1024, H = 128, w = hann(N), fps = SR / H;
  const nF = Math.max(0, Math.floor((x.length - N) / H));
  const onset = new Float32Array(nF), bass = new Float32Array(nF), rms = new Float32Array(nF), low = new Float32Array(nF);
  let prev = new Float32Array(N / 2);
  const re = new Float32Array(N), im = new Float32Array(N);
  const bassBin = Math.round(150 / (SR / N));
  for (let f = 0; f < nF; f++) {
    const o = f * H; let e = 0;
    for (let i = 0; i < N; i++) { const s = x[o + i]; re[i] = s * w[i]; im[i] = 0; if (i < H) e += s * s; }
    rms[f] = Math.sqrt(e / H);
    fft(re, im);
    let flux = 0, b = 0, lf = 0;
    const cur = new Float32Array(N / 2);
    for (let k = 1; k < N / 2; k++) {
      const m = Math.log1p(100 * Math.hypot(re[k], im[k]));
      cur[k] = m;
      const d = m - prev[k]; if (d > 0) { flux += k < bassBin ? d * 2 : d; if (k <= bassBin) lf += d; } // kicks count double
      if (k <= bassBin) b += m;
    }
    onset[f] = flux; bass[f] = b; low[f] = lf; prev = cur;
  }
  return { onset, bass, rms, low, fps, lag: 0.87 * N / SR }; // the analysis window sees a hit ~80 ms before it lands
}

/* ---------- tempo ---------- */
function tempo(onsetRaw, fps, lowRaw, lagSec) {
  // remove slow trends, keep the beats
  const n = onsetRaw.length, win = Math.round(fps * 0.5), o = new Float32Array(n);
  let acc = 0; const q = [];
  for (let i = 0; i < n; i++) {
    q.push(onsetRaw[i]); acc += onsetRaw[i]; if (q.length > win) acc -= q.shift();
    o[i] = Math.max(0, onsetRaw[i] - acc / q.length);
  }
  // use up to 3 minutes from the busiest middle part
  const L = Math.min(n, Math.round(fps * 180)), s0 = Math.max(0, Math.floor((n - L) / 2));
  const seg = o.subarray(s0, s0 + L);
  const maxLag = Math.ceil(fps * 60 / 60 * 4) + 2;
  const ac = new Float32Array(maxLag + 1);
  for (let lag = 1; lag <= maxLag; lag++) { let sum = 0; for (let i = 0; i + lag < seg.length; i++) sum += seg[i] * seg[i + lag]; ac[lag] = sum / (seg.length - lag); }
  const at = l => { const i = Math.floor(l), f = l - i; return i + 1 <= maxLag ? ac[i] * (1 - f) + ac[i + 1] * f : 0; };
  let best = 0, bestScore = -1, scores = [];
  for (let bpm = 70; bpm <= 180; bpm += 0.05) {
    const lag = fps * 60 / bpm;
    let s = 0; for (let k = 1; k <= 4; k++) s += at(lag * k) / k;
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 122) / 0.55) ** 2); // gentle pull toward common dance tempos
    s *= 0.7 + 0.3 * prior;
    scores.push(s);
    if (s > bestScore) { bestScore = s; best = bpm; }
  }
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
  const confidence = mean > 0 ? Math.min(1, (bestScore / mean - 1) / 2) : 0;
  // Whole numbers are almost always right for produced music; keep decimals only when clearly needed
  const r = Math.round(best);
  const bpm = Math.abs(best - r) < 0.35 ? r : Math.round(best * 10) / 10;
  // first beat: line up with the kick drum (low-end onsets), not hi-hats
  const lowSum = lowRaw.reduce((a, b) => a + b, 0);
  const src = lowSum > 0 ? lowRaw : o;
  const P = fps * 60 / bpm; let bestPh = 0, bestSum = -1;
  for (let ph = 0; ph < P; ph += 0.25) {
    let sum = 0; for (let t = ph; t < src.length; t += P) { const i = Math.floor(t), f = t - i; sum += (src[i] || 0) * (1 - f) + (src[i + 1] || 0) * f; }
    if (sum > bestSum) { bestSum = sum; bestPh = ph; }
  }
  const period = 60 / bpm;
  let beat0 = bestPh / fps + lagSec; // a frame's change shows up half a window late
  beat0 = ((beat0 % period) + period) % period;
  return { bpm, confidence: Math.round(confidence * 100) / 100, beat0: +beat0.toFixed(3) };
}

/* ---------- key ---------- */
const MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const CAM_MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1]; // by pitch class
function key(x) {
  const N = 4096, w = hann(N), chroma = new Float64Array(12);
  const re = new Float32Array(N), im = new Float32Array(N), binHz = SR / N;
  const lo = Math.ceil(65 / binHz), hi = Math.floor(2100 / binHz);
  const pcOf = new Int8Array(hi + 1);
  for (let k = lo; k <= hi; k++) pcOf[k] = ((Math.round(12 * Math.log2(k * binHz / 440)) + 69) % 12 + 12) % 12;
  for (let o = 0; o + N <= x.length; o += N) {
    for (let i = 0; i < N; i++) { re[i] = x[o + i] * w[i]; im[i] = 0; }
    fft(re, im);
    const c = new Float64Array(12); let tot = 0;
    for (let k = lo; k <= hi; k++) { const m = Math.sqrt(Math.hypot(re[k], im[k])); c[pcOf[k]] += m; tot += m; }
    if (tot > 0) for (let p = 0; p < 12; p++) chroma[p] += c[p] / tot;
  }
  const corr = (prof, r) => {
    const a = [...chroma], b = prof.map((_, i) => prof[(i - r + 12) % 12]);
    const ma = a.reduce((s, v) => s + v, 0) / 12, mb = b.reduce((s, v) => s + v, 0) / 12;
    let num = 0, da = 0, db = 0; for (let i = 0; i < 12; i++) { num += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
    return num / Math.sqrt(da * db || 1);
  };
  let best = { score: -2 };
  for (let r = 0; r < 12; r++) {
    const M = corr(MAJ, r), m = corr(MIN, r);
    if (M > best.score) best = { score: M, pc: r, minor: false };
    if (m > best.score) best = { score: m, pc: r, minor: true };
  }
  const camNum = best.minor ? CAM_MAJOR[(best.pc + 3) % 12] : CAM_MAJOR[best.pc];
  return { key: NAMES[best.pc] + (best.minor ? 'm' : ''), camelot: camNum + (best.minor ? 'A' : 'B'), keyConfidence: Math.round(best.score * 100) / 100 };
}

/* ---------- loudness, intro and outro ---------- */
function sections(fr, bpm, beat0, dur) {
  const perSec = Math.round(fr.fps), secs = Math.floor(fr.rms.length / perSec);
  const db = [], bass = [];
  for (let s = 0; s < secs; s++) {
    let e = 0, b = 0;
    for (let i = s * perSec; i < (s + 1) * perSec; i++) { e += fr.rms[i] * fr.rms[i]; b += fr.bass[i]; }
    db.push(10 * Math.log10(e / perSec + 1e-10)); bass.push(b / perSec);
  }
  const smooth = a => a.map((_, i) => { let s = 0, n = 0; for (let k = i - 1; k <= i + 1; k++) if (a[k] != null) { s += a[k]; n++; } return s / n; });
  const D = smooth(db), B = smooth(bass);
  const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor((s.length - 1) * p)] ?? 0; };
  const mainDb = pct(D, 0.7), mainBass = pct(B, 0.7);
  const full = D.map((v, i) => v >= mainDb - 6 && B[i] >= mainBass * 0.72);
  const run = 4;
  let introEnd = 0;
  for (let i = 0; i + run <= full.length; i++) if (full.slice(i, i + run).every(Boolean)) { introEnd = i; break; }
  let outroStart = secs;
  for (let i = full.length; i - run >= 0; i--) if (full.slice(i - run, i).every(Boolean)) { outroStart = i; break; }
  // line up with whole bars (4 beats)
  const bar = 240 / bpm;
  const snap = t => Math.max(0, beat0 + Math.round((t - beat0) / bar) * bar);
  introEnd = introEnd >= 6 ? snap(introEnd) : 0;
  outroStart = dur - outroStart >= 6 ? Math.min(dur, snap(outroStart)) : dur;
  if (outroStart <= introEnd) { introEnd = 0; outroStart = dur; }
  // energy ingredients (ranked against the whole library later)
  const loud = mainDb, density = fr.onset.reduce((a, b) => a + b, 0) / (fr.onset.length || 1);
  return { introEnd: +introEnd.toFixed(2), outroStart: +outroStart.toFixed(2), loud: +loud.toFixed(1), density: +density.toFixed(2) };
}

function analyze(x) {
  const dur = x.length / SR;
  if (dur < 20) return { dur, short: true };
  const fr = frames(x);
  const t = tempo(fr.onset, fr.fps, fr.low, fr.lag);
  const k = key(x);
  const sec = sections(fr, t.bpm, t.beat0, dur);
  return { v: 1, dur: +dur.toFixed(2), ...t, ...k, ...sec };
}

module.exports = { analyze, SR, _fft: fft };
