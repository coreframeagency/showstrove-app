// On-the-fly conversion for files the built-in player can't decode:
//  - "audio" mode: keep the picture as-is, convert AC3 / DTS / TrueHD sound to AAC (cheap)
//  - "full" mode: also convert the picture to H.264 (for HEVC 10-bit, MPEG-2, VC-1, old AVI codecs …)
// Output is fragmented MP4 streamed straight into the <video> element.

const { spawn, execFile } = require('child_process');
const { Readable } = require('stream');

let ffmpegPath = null;
try { ffmpegPath = require('ffmpeg-static'); } catch { /* not bundled */ }
if (ffmpegPath) ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');

const available = () => !!ffmpegPath;

// Codecs Chromium plays natively (HEVC only with hardware support, so it is tried first and checked)
const OK_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1', 'hevc']);
const OK_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm_s16le', 'pcm_f32le']);

const probeCache = new Map();
function probe(file) {
  if (!ffmpegPath) return Promise.resolve(null);
  if (probeCache.has(file)) return Promise.resolve(probeCache.get(file));
  return new Promise(resolve => {
    execFile(ffmpegPath, ['-hide_banner', '-i', file], { maxBuffer: 4 << 20, timeout: 20000, windowsHide: true }, (_err, _out, stderr = '') => {
      const dm = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      const duration = dm ? (+dm[1]) * 3600 + (+dm[2]) * 60 + (+dm[3]) : 0;
      const audio = [], subtitles = [];
      let video = null, n = 0, sn = 0;
      for (const line of stderr.split('\n')) {
        const sm = line.match(/Stream #\d+:\d+(?:\[\w+\])?(?:\((\w+)\))?: Subtitle: (\w+)/);
        if (sm) {
          const idx = stderr.split('\n').indexOf(line);
          let title = '';
          const rest = stderr.split('\n').slice(idx + 1, idx + 6);
          for (const r of rest) { if (/Stream #/.test(r)) break; const t = r.match(/^\s*title\s*:\s*(.+)$/); if (t) { title = t[1].trim(); break; } }
          const codec = sm[2];
          subtitles.push({ index: sn++, codec, lang: sm[1] || '', title, forced: /forced/i.test(line + ' ' + title), text: TEXT_SUBS.has(codec) });
          continue;
        }
        const m = line.match(/Stream #\d+:\d+(?:\[\w+\])?(?:\((\w+)\))?: (Video|Audio): (\w+)/);
        if (!m) continue;
        if (m[2] === 'Video' && !video && !/attached pic|mjpeg|png/i.test(line)) {
          video = { codec: m[3], tenBit: /p10|10le|yuv420p10/.test(line) };
        }
        if (m[2] === 'Audio') {
          const ch = (line.match(/(\d\.\d|stereo|mono)/) || [])[1] || '';
          audio.push({ index: n++, codec: m[3], lang: m[1] || '', channels: ch, label: [langName(m[1]), m[3].toUpperCase(), ch].filter(Boolean).join(' · ') });
        }
      }
      // Chapters ("Opening", "Intro", "Ending", "Credits" …) for Skip intro / Skip credits
      const chapters = [];
      const lines = stderr.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const c = lines[i].match(/Chapter #\d+:\d+: start (\d+(?:\.\d+)?), end (\d+(?:\.\d+)?)/);
        if (!c) continue;
        let title = '';
        for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) { const t = lines[j].match(/^\s*title\s*:\s*(.+)$/); if (t) { title = t[1].trim(); break; } }
        chapters.push({ start: +c[1], end: +c[2], title });
      }
      const info = {
        duration, video, audio, chapters, subtitles,
        audioOk: !audio.length || OK_AUDIO.has(audio[0].codec),
        videoOk: !video || (OK_VIDEO.has(video.codec) && !(video.codec === 'h264' && video.tenBit))
      };
      probeCache.set(file, info);
      resolve(info);
    });
  });
}

const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);

// Pull one built-in text subtitle track out as WebVTT (cached on disk, so it's instant next time)
const subCache = new Map();
function extractSub(file, index, cacheDir) {
  const key = file + '#' + index;
  if (subCache.has(key)) return subCache.get(key);
  const fs = require('fs'), path = require('path'), crypto = require('crypto');
  const cachePath = cacheDir && path.join(cacheDir, crypto.createHash('sha1').update(key).digest('hex').slice(0, 20) + '.vtt');
  const p = new Promise((resolve, reject) => {
    if (cachePath && fs.existsSync(cachePath)) return resolve(fs.readFileSync(cachePath, 'utf8'));
    if (!ffmpegPath) return reject(new Error('no converter'));
    execFile(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-map', `0:s:${index}`, '-f', 'webvtt', 'pipe:1'],
      { maxBuffer: 64 << 20, timeout: 120000, windowsHide: true }, (err, out) => {
        if (err || !out) return reject(err || new Error('empty'));
        try { if (cachePath) { fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(cachePath, out); } } catch { /* cache is optional */ }
        resolve(out);
      });
  });
  subCache.set(key, p);
  p.catch(() => subCache.delete(key));
  return p;
}

const LANGS = { eng: 'English', sin: 'Sinhala', tam: 'Tamil', hin: 'Hindi', jpn: 'Japanese', kor: 'Korean', chi: 'Chinese', zho: 'Chinese', spa: 'Spanish', fre: 'French', fra: 'French', ger: 'German', deu: 'German', ita: 'Italian', rus: 'Russian', por: 'Portuguese', ara: 'Arabic', tel: 'Telugu', mal: 'Malayalam', und: '' };
const langName = c => (c && LANGS[c] !== undefined ? LANGS[c] : c || '');

let current = null; // one conversion at a time per screen: a new seek replaces the old stream
const slots = {};
function stream(file, { ss = 0, audio = 0, mode = 'audio', slot = 'local', maxWidth = 1920 } = {}) {
  if (!ffmpegPath) throw new Error('Converter not available');
  if (slot === 'local' && current) { try { current.kill('SIGKILL'); } catch { /* gone */ } }
  if (slot !== 'local' && slots[slot]) { try { slots[slot].kill('SIGKILL'); } catch { /* gone */ } }
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (ss > 0) args.push('-ss', String(ss));
  args.push('-i', file, '-map', '0:v:0?', '-map', `0:a:${audio}?`, '-sn', '-dn');
  if (mode === 'full') args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-vf', `scale='min(${maxWidth},iw)':-2`, '-g', '96');
  else args.push('-c:v', 'copy');
  args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1');
  const proc = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stderr.on('data', d => console.log('[ffmpeg]', String(d).trim().slice(0, 300)));
  if (slot === 'local') current = proc; else slots[slot] = proc;
  proc.on('exit', () => { if (current === proc) current = null; if (slots[slot] === proc) delete slots[slot]; });
  return { node: proc.stdout, get body() { return Readable.toWeb(proc.stdout); }, kill: () => { try { proc.kill('SIGKILL'); } catch { /* gone */ } } };
}
function stopAll() { if (current) { try { current.kill('SIGKILL'); } catch { /* gone */ } current = null; } }

function stopSlot(slot) { if (slots[slot]) { try { slots[slot].kill('SIGKILL'); } catch { /* gone */ } delete slots[slot]; } }

module.exports = { available, probe, stream, stopAll, stopSlot, extractSub, langName, get ffmpegPath() { return ffmpegPath; } };
