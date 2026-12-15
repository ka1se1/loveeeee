// ============================================================
//  ボイスメッセージ
//
//  直したところ:
//   ・voices バケットを非公開にしました。URLを知っていても他人は聞けません。
//     聞くときだけ、その場で署名付きURLを発行します。
//   ・DBに持つのは URL ではなく Storage のパス
// ============================================================
import { db, userId, userName } from './supabase.js';
import { VOICE_BUCKET, VOICE_URL_TTL, VOICE_MAX_MS } from './config.js';
import { state, addVoice, removeVoice, emit } from './data.js';
import {
  $, el, showToast, showError, confirmDialog, formatDuration
} from './util.js';
import { registerActions } from './actions.js';
import { notifyPartner } from './push.js';

/* ------------------------------------------------------------
   署名付きURL（期限つき）
   ------------------------------------------------------------ */
// path -> { url, expires }。url が null なのは「作れなかった」印です。
// 作れなかったものも覚えておかないと、描き直すたびに永久に試し続けてしまいます。
const signed = new Map();
let fetching = false;

function entry(path) {
  const hit = signed.get(path);
  return hit && hit.expires > Date.now() ? hit : null;
}

/** 足りないぶんのURLをまとめて作る。1つでも新しく作れたら true */
async function signMissing(paths) {
  const need = [...new Set(paths.filter(p => p && !entry(p)))];
  if (!need.length || fetching) return false;
  fetching = true;

  const expires = Date.now() + Math.max(60, VOICE_URL_TTL - 60) * 1000;
  try {
    const { data, error } = await db.storage.from(VOICE_BUCKET)
      .createSignedUrls(need, VOICE_URL_TTL);
    if (error) throw error;

    let made = 0;
    const got = new Map((data || []).map(row => [row.path, row.signedUrl || null]));
    for (const path of need) {
      const url = got.get(path) || null;
      signed.set(path, { url, expires });
      if (url) made++;
    }
    return made > 0;
  } catch (e) {
    console.warn('ボイスのURLを作れませんでした', e);
    // しばらく間を置いてから再挑戦する
    const retryAt = Date.now() + 30 * 1000;
    need.forEach(path => signed.set(path, { url: null, expires: retryAt }));
    return false;
  } finally {
    fetching = false;
  }
}

/* ------------------------------------------------------------
   表示（統合タイムラインの吹き出し。diary.js が並べます）
   ------------------------------------------------------------ */

/** 足りない署名付きURLを作る。1つでも新しく作れたら true */
export function ensureVoiceUrls(voices) {
  const paths = (voices || []).map(v => v.path).filter(p => p && !/^https?:/.test(p));
  return signMissing(paths);
}

/** id から決まる波形風の棒（同じボイスはいつも同じ形） */
function waveformBars(id) {
  const seed = String(id || 'voice');
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const bars = [];
  for (let i = 0; i < 22; i++) {
    h = (h * 1103515245 + 12345) >>> 0;
    const height = 5 + (h % 15);           // 5〜19px
    bars.push(el('span', { class: 'voice-bar', style: { height: height + 'px' } }));
  }
  return bars;
}

let playingAudio = null;

function setPlayIcon(btn, playing) {
  btn.textContent = playing ? '❚❚' : '▶';
  btn.setAttribute('aria-label', playing ? '一時停止' : '再生');
  btn.classList.toggle('is-playing', playing);
}

/** 再生／一時停止。他のボイスが鳴っていたら止める */
function togglePlay(id, _event, btn) {
  const wrap = btn.closest('.voice-player');
  const audio = wrap && wrap.querySelector('audio');
  if (!audio) return;
  if (playingAudio && playingAudio !== audio) playingAudio.pause();
  if (audio.paused) {
    playingAudio = audio;
    audio.play().catch(e => showError('再生できませんでした', e));
  } else {
    audio.pause();
  }
}

/**
 * ボイス吹き出しの中身（再生ボタン＋波形風＋長さ）。
 * 削除チップは常時付けず、吹き出しタップで出る操作行に置きます（diary.js）。
 */
export function voiceBubble(voice) {
  const direct = /^https?:/.test(voice.path || '');
  const hit = direct ? null : entry(voice.path);
  const url = direct ? voice.path : (hit ? hit.url : null);
  const failed = !!hit && !hit.url;
  const duration = formatDuration(voice.duration_ms) || '0:00';

  const playBtn = el('button', {
    class: 'voice-play-btn', type: 'button', text: '▶',
    'aria-label': '再生',
    'data-action': 'voice:play', 'data-arg': voice.id,
    disabled: !url
  });
  const wave = el('span', { class: 'voice-wave', 'aria-hidden': 'true' }, waveformBars(voice.id));
  const label = el('span', {
    class: 'voice-duration',
    text: failed ? '再生できません' : url ? duration : '読み込み中…'
  });

  const children = [playBtn, wave, label];
  if (url) {
    const audio = el('audio', { class: 'voice-audio-hidden', preload: 'none', src: url });
    audio.addEventListener('play', () => setPlayIcon(playBtn, true));
    audio.addEventListener('pause', () => setPlayIcon(playBtn, false));
    audio.addEventListener('ended', () => {
      setPlayIcon(playBtn, false);
      wave.querySelectorAll('.voice-bar').forEach(b => b.classList.remove('played'));
      if (playingAudio === audio) playingAudio = null;
    });
    audio.addEventListener('timeupdate', () => {
      if (!audio.duration) return;
      const ratio = audio.currentTime / audio.duration;
      const bars = wave.querySelectorAll('.voice-bar');
      bars.forEach((b, i) => b.classList.toggle('played', (i + 1) / bars.length <= ratio));
    });
    children.push(audio);
  }
  return el('span', { class: 'voice-player' }, children);
}

/** 旧入口の互換。描画は統合タイムライン（diary.js）が担当します */
export function renderVoices() {
  emit('voices');
}

/* ------------------------------------------------------------
   録音
   ------------------------------------------------------------ */
let recorder = null;
let chunks = [];
let startedAt = 0;
let stopTimer = null;
let tickTimer = null;

function setStatus(text) {
  const node = $('recordStatus');
  if (!node) return;
  node.textContent = text || '';
  node.hidden = !text;
}

function setRecordingUI(on) {
  const btn = $('recordBtn');
  if (btn) {
    btn.classList.toggle('recording', on);
    btn.setAttribute('aria-label', on ? '録音をとめる' : '録音する');
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}

function pickMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const type of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/aac']) {
    if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}

function extensionFor(mime) {
  if (mime.includes('mp4') || mime.includes('aac')) return 'm4a';
  return 'webm';
}

async function startRecording() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
    showToast('このブラウザでは録音できません');
    return;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    showError('マイクを使えませんでした。ブラウザの設定で許可してね', e);
    return;
  }

  const mime = pickMime();
  try {
    recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  } catch (e) {
    stream.getTracks().forEach(t => t.stop());
    showError('録音をはじめられませんでした', e);
    return;
  }

  chunks = [];
  startedAt = Date.now();

  recorder.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  recorder.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    clearInterval(tickTimer);
    clearTimeout(stopTimer);
    setRecordingUI(false);
    const duration = Date.now() - startedAt;
    const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
    recorder = null;
    chunks = [];
    if (duration < 700 || !blob.size) { setStatus('短すぎました。もう一度どうぞ'); return; }
    await upload(blob, duration);
  };

  recorder.start();
  setRecordingUI(true);

  tickTimer = setInterval(() => {
    const left = Math.max(0, Math.ceil((VOICE_MAX_MS - (Date.now() - startedAt)) / 1000));
    setStatus(`録音中… もう一度押すと終わります（あと${left}秒）`);
  }, 250);
  stopTimer = setTimeout(() => { if (recorder && recorder.state === 'recording') recorder.stop(); }, VOICE_MAX_MS);
}

async function upload(blob, duration) {
  const author = userName || 'わたし';   // ログインしているので聞く必要がない
  const ext = extensionFor(blob.type || '');
  const path = `${userId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;

  setStatus('送信中…');
  try {
    const { error } = await db.storage.from(VOICE_BUCKET)
      .upload(path, blob, { contentType: blob.type || 'audio/webm', upsert: false });
    if (error) throw error;

    const row = await addVoice({ author, path, duration_ms: duration, created_by: userId });
    if (!state.voices.some(v => v.id === row.id)) state.voices.unshift(row);
    emit('voices');
    setStatus('');
    showToast('ボイスメッセージを送りました🎤');
    notifyPartner('ボイスメッセージが届きました🎤', `${author}から ${formatDuration(duration)}`);
  } catch (e) {
    showError('ボイスメッセージを送れませんでした', e);
    setStatus('');
  }
}

function toggle() {
  if (recorder && recorder.state === 'recording') recorder.stop();
  else startRecording();
}

/* ------------------------------------------------------------
   削除
   ------------------------------------------------------------ */
async function remove(id) {
  const voice = state.voices.find(v => v.id === id);
  if (!voice) return;
  if (!await confirmDialog('このボイスメッセージを削除しますか？')) return;

  try { await removeVoice(id); }
  catch (e) { showError('削除できませんでした', e); return; }

  const i = state.voices.findIndex(v => v.id === id);
  if (i !== -1) state.voices.splice(i, 1);
  signed.delete(voice.path);

  if (voice.path && !/^https?:/.test(voice.path)) {
    db.storage.from(VOICE_BUCKET).remove([voice.path])
      .then(({ error }) => { if (error) console.warn('音声ファイルの削除に失敗', error); })
      .catch(e => console.warn('音声ファイルの削除に失敗', e));
  }

  emit('voices');
  showToast('削除しました🗑️');
}

/* ------------------------------------------------------------
   起動
   ------------------------------------------------------------ */
export function initVoice() {
  registerActions({
    'voice:toggle': toggle,
    'voice:delete': remove,
    'voice:play': togglePlay
  });
  // voices の描き直しは diary.js（統合タイムライン）が購読します

  // 録音したまま画面を離れても、マイクは止める
  window.addEventListener('pagehide', () => {
    if (recorder && recorder.state === 'recording') recorder.stop();
  });
}
