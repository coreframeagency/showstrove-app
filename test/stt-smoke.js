// Runs on the Windows build machine: real whisper.cpp + real model + a real speech clip.
// Checks the whole offline AI path: model download, audio cutting, speech-to-text, subtitles file.
const fs = require('fs'), path = require('path'), os = require('os');
const tx = require('../src/main/transcode');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-'));
const clip = process.argv[2];
const video = path.join(dir, 'Speech.mkv');
fs.copyFileSync(clip, video);
const store = { data: { items: {} }, settings: { aiQuality: 'fast' }, save() {} };
const events = [];
const T = require('../src/main/transcribe').createTranscriber({
  store, tx, ffmpegPath: tx.ffmpegPath, dataDir: dir, appRoot: path.join(__dirname, '..'),
  send: (_c, d) => { if (d.type === 'job') events.push(d.job.status + ':' + d.job.pct); }, fetchImpl: fetch
});
if (!T.available()) { console.error('whisper-cli not found'); process.exit(1); }
T.enqueue({ id: 'v:t', kind: 'video', files: [video], title: 'Speech', translate: false, lang: 'en' });
const t0 = Date.now();
const iv = setInterval(() => {
  const st = T.state(); const j = st.jobs.find(x => x.id === 'v:t');
  if (j && (j.status === 'done' || j.status === 'error')) {
    clearInterval(iv);
    console.log('events', events.join(' '));
    if (j.status === 'error') { console.error('FAILED', j.error); process.exit(1); }
    const srt = fs.readFileSync(path.join(dir, 'Speech.en.ai.srt'), 'utf8');
    console.log(srt);
    console.log(`took ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (!/country/i.test(srt)) { console.error('Expected the words of the clip in the subtitles'); process.exit(1); }
    console.log('Offline AI OK');
    process.exit(0);
  }
  if (Date.now() - t0 > 600000) { console.error('timeout'); process.exit(1); }
}, 1000);
