const $ = id => document.getElementById(id);
let file, videoURL, musicURL, speechSegments = [], captions = [], highlights = [], busy = false, transcriber, transcriberId = '', pipeline, env;
const MODELS = { tiny: 'onnx-community/whisper-tiny', base: 'onnx-community/whisper-base', small: 'onnx-community/whisper-small' };
const SUBTITLE_GROUP_SIZE = 5;
const once = (el, ev) => new Promise((resolve, reject) => {
  el.addEventListener(ev, resolve, { once: true });
  el.addEventListener('error', () => reject(new Error('Không thể đọc tệp media này.')), { once: true });
});
const mmss = t => String(Math.floor(Math.max(0, t) / 60)).padStart(2, '0') + ':' + String((Math.max(0, t) % 60) | 0).padStart(2, '0');
const hms = t => { const h = t / 3600 | 0, m = t / 60 % 60 | 0, s = t % 60 | 0; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); };
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const safe = s => (s || 'short').replace(/[^\p{L}\p{N}]+/gu, '_').slice(0, 50);
let tt; const toast = m => { const t = $('toast'); t.textContent = m; t.classList.add('on'); clearTimeout(tt); tt = setTimeout(() => t.classList.remove('on'), 2600); };

/* ---------- Chọn video và nhạc nền ---------- */
const drop = $('drop');
drop.onclick = () => $('file').click();
$('file').onchange = e => setFile(e.target.files[0]);
['dragover', 'dragenter'].forEach(n => drop.addEventListener(n, e => { e.preventDefault(); drop.classList.add('on'); }));
['dragleave', 'drop'].forEach(n => drop.addEventListener(n, e => { e.preventDefault(); drop.classList.remove('on'); }));
drop.addEventListener('drop', e => setFile(e.dataTransfer.files[0]));
async function setFile(f) {
  if (!f) return;
  const looksLikeVideo = f.type.startsWith('video/') || /\.(mp4|webm|mov|m4v|mkv|ogv|avi|mpeg|mpg|3gp)$/i.test(f.name);
  if (!looksLikeVideo) return toast('Hãy chọn tệp video như MP4, WebM hoặc MOV');
  file = f; if (videoURL) URL.revokeObjectURL(videoURL);
  videoURL = URL.createObjectURL(f);
  drop.classList.add('has'); $('dropTitle').textContent = '✅ ' + f.name;
  $('dropSub').textContent = (f.size / 1048576).toFixed(0) + ' MB · đã chọn, đang đọc thời lượng...';
  const ev = $('ev'); ev.src = videoURL;
  try {
    await once(ev, 'loadedmetadata');
    $('dropSub').textContent = `${(f.size / 1048576).toFixed(0)} MB · ${hms(ev.duration)} · bấm để đổi video khác`;
  } catch {
    $('dropSub').textContent = `${(f.size / 1048576).toFixed(0)} MB · đã chọn; định dạng có thể không được trình duyệt hỗ trợ`;
  }
}
$('musicFile').onchange = e => {
  const f = e.target.files[0]; if (!f) return;
  const looksLikeAudio = f.type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|opus|flac|webm)$/i.test(f.name);
  if (!looksLikeAudio) { e.target.value = ''; return toast('Hãy chọn tệp nhạc dạng âm thanh'); }
  if (musicURL) URL.revokeObjectURL(musicURL);
  musicURL = URL.createObjectURL(f); $('musicEl').src = musicURL;
  $('musicName').textContent = `Đã chọn: ${f.name}`;
};
$('musicVolume').oninput = e => { $('musicVolumeValue').textContent = e.target.value + '%'; };
$('captionEnable').onchange = () => {
  ['captionPosition', 'captionFont', 'captionSize'].forEach(id => $(id).disabled = !$('captionEnable').checked);
};
$('captionPosition').oninput = e => { $('captionPositionValue').textContent = e.target.value + '% từ trên'; };
$('captionSize').oninput = e => { $('captionSizeValue').textContent = e.target.value + ' px'; };

/* ---------- Tiến trình ---------- */
const STEPS = ['🎧 Đọc âm thanh', '🗣 Nhận dạng lời nói', '🪝 Tạo hook & chọn highlight', '🎉 Hoàn tất'];
function setStep(i, msg, pct) {
  $('steps').innerHTML = STEPS.map((s, k) => `<div class="step ${k < i ? 'done' : k === i ? 'on' : ''}">${k < i ? '✓ ' : ''}${s}</div>`).join('');
  $('msg').textContent = msg; $('pb').style.width = pct + '%';
}

/* ---------- Đọc âm thanh, nhận dạng và xếp hạng trên máy ---------- */
async function decodeAudioLocal(f) {
  const ctx = new AudioContext();
  try {
    const audio = await ctx.decodeAudioData(await f.arrayBuffer());
    const sourceRate = audio.sampleRate, targetRate = 16000;
    const length = Math.ceil(audio.length * targetRate / sourceRate), samples = new Float32Array(length);
    const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
    const ratio = sourceRate / targetRate;
    for (let i = 0; i < length; i++) {
      const pos = i * ratio, lo = Math.floor(pos), hi = Math.min(lo + 1, audio.length - 1), frac = pos - lo;
      let value = 0;
      for (const channel of channels) value += channel[lo] * (1 - frac) + channel[hi] * frac;
      samples[i] = value / channels.length;
      if (i && i % 500000 === 0) {
        setStep(0, `Đang chuẩn bị âm thanh cục bộ (${Math.round(i / length * 100)}%)...`, 8 + i / length * 12);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    const bucket = 0.5, perBucket = targetRate * bucket, levels = [];
    for (let start = 0; start < samples.length; start += perBucket) {
      const end = Math.min(samples.length, start + perBucket), stride = Math.max(1, Math.floor((end - start) / 3000));
      let sum = 0, n = 0;
      for (let i = start; i < end; i += stride) { sum += samples[i] * samples[i]; n++; }
      levels.push(Math.sqrt(sum / Math.max(1, n)));
      if (levels.length % 200 === 0) {
        setStep(0, `Đang chuẩn bị âm thanh cục bộ (${Math.round(start / samples.length * 100)}%)...`, 8 + start / samples.length * 12);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    return { samples, levels, bucket, duration: audio.duration };
  } finally { await ctx.close(); }
}
async function getTranscriber() {
  const modelId = MODELS[$('modelSize').value] || MODELS.base;
  if (transcriber && transcriberId === modelId) return transcriber;
  if (!pipeline || !env) {
    setStep(1, 'Đang nạp thư viện nhận dạng cục bộ...', 26);
    try {
      ({ pipeline, env } = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2'));
    } catch (err) {
      throw new Error('Không tải được thư viện nhận dạng. Hãy chạy node server.js và kết nối Internet ở lần đầu. ' + err.message);
    }
  }
  env.allowRemoteModels = true; env.useBrowserCache = true;
  setStep(1, 'Đang tải mô hình nhận dạng lần đầu; mô hình sẽ được lưu trong trình duyệt...', 28);
  try {
    const options = { dtype: 'q8' };
    if (navigator.gpu) options.device = 'webgpu';
    transcriber = await pipeline('automatic-speech-recognition', modelId, options);
  } catch (err) {
    if (!navigator.gpu) throw new Error('Không tải được mô hình Whisper cục bộ. Hãy kết nối Internet lần đầu rồi thử lại. ' + err.message);
    try { transcriber = await pipeline('automatic-speech-recognition', modelId, { dtype: 'q8' }); }
    catch (fallback) { throw new Error('Không khởi chạy được mô hình Whisper. Hãy kết nối Internet lần đầu rồi thử lại. ' + fallback.message); }
  }
  transcriberId = modelId;
  return transcriber;
}
async function transcribe(samples) {
  speechSegments = [];
  captions = [];
  const model = await getTranscriber();
  const language = $('lang').value;
  const names = { vi: 'vietnamese', en: 'english', ja: 'japanese', ko: 'korean', zh: 'chinese' };
  const options = { return_timestamps: true, task: 'transcribe' };
  if (names[language]) options.language = names[language];
  const sampleRate = 16000, duration = samples.length / sampleRate, chunkSeconds = 30, stepSeconds = 27;
  const overlapSeconds = chunkSeconds - stepSeconds;
  const starts = [];
  for (let start = 0; start < duration; start += stepSeconds) {
    starts.push(start);
    if (start + chunkSeconds >= duration) break;
  }
  const timestamped = [];
  for (let i = 0; i < starts.length; i++) {
    const offset = starts[i], end = Math.min(duration, offset + chunkSeconds);
    const clip = samples.subarray(Math.floor(offset * sampleRate), Math.min(samples.length, Math.ceil(end * sampleRate)));
    setStep(1, `Đang nhận dạng cục bộ (${i + 1}/${starts.length})...`, 46 + 34 * (i + 1) / starts.length);
    const result = await model(clip, options);
    const chunks = result.chunks?.length ? result.chunks : result.text ? [{ text: result.text, timestamp: [0, end - offset] }] : [];
    const ownedStart = offset + (i ? overlapSeconds : 0);
    for (const chunk of chunks) {
      const localStart = chunk.timestamp?.[0], localEnd = chunk.timestamp?.[1];
      if (!Number.isFinite(localStart) || !Number.isFinite(localEnd) || localEnd <= localStart) continue;
      const globalStart = offset + localStart, globalEnd = offset + localEnd;
      const midpoint = (globalStart + globalEnd) / 2;
      if (midpoint < ownedStart || midpoint >= end) continue;
      timestamped.push({ text: (chunk.text || '').trim(), start: globalStart, end: globalEnd });
    }
  }
  speechSegments = timestamped;
  if (!speechSegments.some(segment => segment.text)) {
    throw new Error('Không nhận dạng được lời nói trong video. Hãy thử chọn đúng ngôn ngữ hoặc kiểm tra âm thanh.');
  }
  captions = buildSubtitleCues(speechSegments, language);
}
function subtitleParts(text, language) {
  const compact = ['ja', 'zh'].includes(language) || /[\u3040-\u30ff\u3400-\u9fff\u0e00-\u0e7f]/u.test(text);
  if (compact && typeof Intl.Segmenter === 'function') {
    const locale = language || (/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(text) ? 'ja'
      : /\p{Script=Thai}/u.test(text) ? 'th' : /\p{Script=Han}/u.test(text) ? 'zh' : undefined);
    try {
      const parts = [...new Intl.Segmenter(locale, { granularity: 'word' }).segment(text)]
        .map(part => part.segment).filter(part => part.trim());
      if (parts.length) return { parts, compact: true };
    } catch {}
  }
  return { parts: text.trim().split(/\s+/).filter(Boolean), compact };
}
function buildSubtitleCues(segments, language) {
  const cues = [];
  for (const segment of segments) {
    const start = segment.start, end = segment.end;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const { parts, compact } = subtitleParts(segment.text || '', language);
    if (!parts.length) continue;
    const groupSize = compact ? 10 : SUBTITLE_GROUP_SIZE;
    const weights = parts.map(part => Math.max(1, Array.from(part).length));
    const total = weights.reduce((sum, weight) => sum + weight, 0), duration = end - start;
    let consumed = 0;
    for (let i = 0; i < parts.length; i += groupSize) {
      const group = parts.slice(i, i + groupSize), weight = weights.slice(i, i + groupSize).reduce((sum, n) => sum + n, 0);
      const cueStart = start + duration * consumed / total;
      consumed += weight;
      const cueEnd = i + groupSize >= parts.length ? end : start + duration * consumed / total;
      const text = group.join(compact ? '' : ' ').trim();
      if (text) cues.push({ start: cueStart, end: cueEnd, text });
    }
  }
  return cues.sort((a, b) => a.start - b.start);
}
function hookFromSpeech(start, end) {
  const parts = speechSegments.filter(segment => segment.end > start && segment.start < Math.min(end, start + 5))
    .map(segment => segment.text.trim()).filter(Boolean);
  if (!parts.length) return '';
  const combined = parts.join(''), compact = /[\u3040-\u30ff\u3400-\u9fff\u0e00-\u0e7f]/u.test(combined);
  const text = (compact ? combined : parts.join(' ')).replace(/\s+/g, ' ').trim();
  if (compact) return Array.from(text).slice(0, 22).join('') + (Array.from(text).length > 22 ? '…' : '');
  const words = text.split(/\s+/);
  const hook = words.slice(0, 9).join(' ');
  return hook.length > 52 ? hook.slice(0, 49).replace(/\s+\S*$/, '') + '…' : hook + (words.length > 9 ? '…' : '');
}
function pickLocalHighlights(audio) {
  const { levels, bucket, duration } = audio, maxRms = levels.reduce((max, value) => Math.max(max, value), 0);
  if (!maxRms || maxRms < 1e-6) throw new Error('Không phát hiện âm thanh trong video để tìm đoạn nổi bật.');
  const requested = +$('count').value, min = Math.max(1, +$('minLen').value || 20);
  const max = Math.max(min, Math.min(58, +$('maxLen').value || 55));
  const possible = duration < min ? 1 : Math.max(1, Math.floor(duration / min));
  const count = Math.min(requested, possible), target = Math.min(max, Math.max(Math.min(min, duration), Math.min(35, duration / count)));
  const span = Math.max(1, Math.ceil(target / bucket)), step = Math.max(1, Math.floor(2 / bucket)), candidates = [];
  for (let at = 0; at + span <= levels.length; at += step) {
    const normalized = levels.slice(at, at + span).map(value => Math.min(1, value / maxRms));
    const avg = normalized.reduce((sum, value) => sum + value, 0) / normalized.length;
    const active = normalized.filter(value => value > 0.08).length / normalized.length;
    const variance = Math.sqrt(normalized.reduce((sum, value) => sum + (value - avg) ** 2, 0) / normalized.length);
    candidates.push({ start: at * bucket, end: Math.min(duration, (at + span) * bucket),
      score: Math.round(100 * (0.48 * active + 0.34 * avg + 0.18 * Math.min(1, variance * 2))) });
  }
  candidates.sort((a, b) => b.score - a.score);
  const picked = [];
  for (const candidate of candidates) {
    if (picked.every(item => candidate.end <= item.start || candidate.start >= item.end)) picked.push(candidate);
    if (picked.length >= count) break;
  }
  return picked.sort((a, b) => a.start - b.start).map(clip => {
    const hook = hookFromSpeech(clip.start, clip.end);
    return { start: clip.start, end: clip.end, score: clip.score, hook,
      reason: `Đoạn được chọn theo mức và biến động âm thanh (${clip.score}/100). Hook lấy từ lời mở đầu và có thể chỉnh sửa.` };
  });
}

/* ---------- Hook & khung hình ---------- */
function wrapText(g, text, maxW) {
  const lines = []; let cur = '';
  const compact = !/\s/.test(text), joiner = compact ? '' : ' ';
  const pieces = compact ? Array.from(text) : text.split(/\s+/).filter(Boolean);
  for (const w of pieces) {
    const t = cur ? cur + joiner + w : w;
    if (g.measureText(t).width > maxW && cur) { lines.push(cur); cur = w; } else cur = t;
  }
  if (cur) lines.push(cur); return lines;
}
function subtitleAt(time) {
  let low = 0, high = captions.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1, cue = captions[mid];
    if (time < cue.start) high = mid - 1;
    else if (time > cue.end) low = mid + 1;
    else return cue;
  }
  return null;
}
function drawText(g, text, W, fs, yBottom, fill, fontFamily = 'sans-serif') {
  if (!text) return;
  g.font = `800 ${fs}px ${fontFamily}`; g.textAlign = 'center'; g.textBaseline = 'bottom';
  g.lineWidth = fs / 4; g.lineJoin = 'round';
  const lines = wrapText(g, text, W * 0.86);
  lines.forEach((l, i) => {
    const y = yBottom - (lines.length - 1 - i) * fs * 1.2;
    g.strokeStyle = '#000'; g.strokeText(l, W / 2, y); g.fillStyle = fill; g.fillText(l, W / 2, y);
  });
}
const bg = document.createElement('canvas'); bg.width = 72; bg.height = 128;
function drawFrame(g, v, W, H, mode) {
  const vw = v.videoWidth, vh = v.videoHeight;
  if (mode === 'crop') {
    const sc = Math.max(W / vw, H / vh), dw = vw * sc, dh = vh * sc;
    g.drawImage(v, (W - dw) / 2, (H - dh) / 2, dw, dh);
  } else {
    const b = bg.getContext('2d'), sc = Math.max(72 / vw, 128 / vh);
    b.drawImage(v, (72 - vw * sc) / 2, (128 - vh * sc) / 2, vw * sc, vh * sc);
    g.imageSmoothingEnabled = true; g.drawImage(bg, 0, 0, W, H);
    g.fillStyle = 'rgba(0,0,0,.4)'; g.fillRect(0, 0, W, H);
    const f = Math.min(W / vw, H / vh), dw = vw * f, dh = vh * f;
    g.drawImage(v, (W - dw) / 2, (H - dh) / 2, dw, dh);
  }
}
function drawClipFrame(g, v, W, H, h) {
  const t = v.currentTime;
  drawFrame(g, v, W, H, $('mode').value);
  if (h.hook && t - h.start < 3) drawText(g, h.hook, W, H / 24, H * 0.2, '#ffe14d');
  if ($('captionEnable').checked) {
    const cue = subtitleAt(t);
    if (cue) {
      const size = +$('captionSize').value * W / 720;
      drawText(g, cue.text, W, size, H * (+$('captionPosition').value / 100), '#fff', $('captionFont').value);
    }
  }
  return t;
}

/* ---------- Xem thử 9:16 (đúng như khi xuất) ---------- */
let pvToken = 0;
async function openPreview(h) {
  if (busy) return toast('Đang xuất video, hãy chờ xong rồi xem thử');
  const v = $('pvv'), g = $('pcv').getContext('2d'), tok = ++pvToken;
  $('modal').hidden = false;
  if (!v.src) { v.src = videoURL; await once(v, 'loadedmetadata'); }
  v.currentTime = h.start; await once(v, 'seeked'); v.play();
  const loop = () => {
    if (tok !== pvToken) return;
    const t = drawClipFrame(g, v, 360, 640, h);
    if (t >= h.end || v.ended) { v.pause(); return; }
    requestAnimationFrame(loop);
  };
  loop();
}
function closePreview() { pvToken++; $('pvv').pause(); $('modal').hidden = true; }
$('pclose').onclick = closePreview;
$('modal').onclick = e => { if (e.target.id === 'modal') closePreview(); };

/* ---------- Xuất Short 720x1280 ---------- */
let ac, adest, videoSource, musicSource, musicGain;
async function exportClip(h, btn) {
  const ev = $('ev'), cv = $('cv'), g = cv.getContext('2d'), W = 720, H = 1280;
  cv.width = W; cv.height = H;
  if (!ev.src) { ev.src = videoURL; await once(ev, 'loadedmetadata'); }
  if (!ac) { ac = new AudioContext(); adest = ac.createMediaStreamDestination(); }
  if (!videoSource) { videoSource = ac.createMediaElementSource(ev); videoSource.connect(adest); }
  if (musicURL && !musicSource) {
    musicSource = ac.createMediaElementSource($('musicEl')); musicGain = ac.createGain();
    musicSource.connect(musicGain); musicGain.connect(adest); $('musicEl').loop = true;
  }
  await ac.resume();
  if (musicSource) {
    musicGain.gain.setValueAtTime(Math.max(0, Math.min(1, +$('musicVolume').value / 100)), ac.currentTime);
    $('musicEl').currentTime = 0;
  }
  ev.currentTime = h.start; await once(ev, 'seeked');
  const stream = cv.captureStream(30);
  adest.stream.getAudioTracks().forEach(t => stream.addTrack(t));
  const mime = ['video/webm;codecs=vp9,opus', 'video/webm'].find(m => MediaRecorder.isTypeSupported(m));
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 5e6 });
  const parts = []; rec.ondataavailable = e => e.data.size && parts.push(e.data);
  const stopped = new Promise(r => rec.onstop = r);
  rec.start();
  try {
    if (musicURL) await Promise.all([ev.play(), $('musicEl').play()]);
    else await ev.play();
    await new Promise(res => {
      const draw = () => {
        const t = drawClipFrame(g, ev, W, H, h);
        btn.textContent = `Đang xuất ${Math.min(100, Math.round((t - h.start) / (h.end - h.start) * 100))}%`;
        if (t >= h.end || ev.ended) return res();
        requestAnimationFrame(draw);
      };
      draw();
    });
  } finally {
    ev.pause(); $('musicEl').pause();
    if (rec.state !== 'inactive') rec.stop();
    await stopped;
  }
  download(new Blob(parts, { type: 'video/webm' }), safe(h.hook || 'highlight') + '.webm');
}
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
async function run(h) {
  if (busy) return toast('Đang xuất một video khác, hãy chờ chút');
  busy = true; const b = h._btn; b.disabled = true;
  try { await exportClip(h, b); toast('✓ Đã tải xuống'); } catch (err) { toast('Lỗi: ' + err.message); }
  b.textContent = '⬇ Tải video'; b.disabled = false; busy = false;
}

/* ---------- Kết quả ---------- */
function render() {
  const el = $('list'); el.innerHTML = '';
  $('resTitle').textContent = `${highlights.length} highlight đã sẵn sàng`;
  highlights.forEach((h, i) => {
    const d = document.createElement('div'); d.className = 'clip';
    d.innerHTML = `<div class="meta"><span class="badge ${h.score >= 80 ? 'hi' : h.score >= 60 ? 'mid' : 'lo'}">🔥 ${esc(h.score ?? '–')}</span>
        <span>#${i + 1} · ${mmss(h.start)}–${mmss(h.end)} · ${Math.round(h.end - h.start)}s</span></div>
      <label>Hook mở đầu <span class="hint">(hiển thị 3 giây đầu)</span></label>
      <textarea class="hk" rows="2" placeholder="Nhập hook cho highlight này"></textarea>
      <div class="two field"><div><label>Bắt đầu (giây)</label><input type="number" step="0.1" class="s"></div>
        <div><label>Kết thúc (giây)</label><input type="number" step="0.1" class="e"></div></div>
      <p class="why">${esc(h.reason)}</p>
      <div class="acts"><button class="sec pv">▶ Xem thử</button><button class="ex">⬇ Tải clip</button></div>`;
    const q = c => d.querySelector(c);
    q('.hk').value = h.hook || ''; q('.hk').oninput = e => h.hook = e.target.value;
    q('.s').value = h.start.toFixed(1); q('.e').value = h.end.toFixed(1);
    q('.s').onchange = e => h.start = +e.target.value; q('.e').onchange = e => h.end = +e.target.value;
    q('.pv').onclick = () => openPreview(h);
    h._btn = q('.ex'); h._btn.onclick = () => run(h);
    el.appendChild(d);
  });
}
$('all').onclick = async () => { for (const h of highlights) await run(h); };
$('again').onclick = () => { $('results').hidden = true; $('setup').hidden = false; window.scrollTo(0, 0); };

/* ---------- Chạy ---------- */
$('go').onclick = async () => {
  if (!file) return toast('Hãy chọn video trước');
  $('setup').hidden = true; $('results').hidden = true; $('prog').hidden = false;
  try {
    setStep(0, 'Đang giải mã âm thanh trực tiếp trên máy...', 8);
    const audio = await decodeAudioLocal(file);
    await transcribe(audio.samples);
    setStep(2, 'Đang chọn highlight, tạo hook và phụ đề...', 82);
    highlights = pickLocalHighlights(audio); render();
    setStep(3, 'Xong!', 100);
    $('prog').hidden = true; $('results').hidden = false; window.scrollTo(0, 0);
  } catch (err) {
    $('prog').hidden = true; $('setup').hidden = false; alert(err.message);
  }
};
