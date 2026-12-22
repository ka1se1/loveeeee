// ============================================================
//  共有ギャラリー
//
//  直したところ:
//   ・写真は外部サービス（ImgBB）ではなく Supabase Storage に置く
//   ・上げる前に縮める。3MBの写真をそのまま送らない
//   ・サムネを別に作るので、一覧が軽い
//   ・削除は「何番目か」ではなく id。並びが変わっても違う写真は消えない
// ============================================================
import { db, userId, userName } from './supabase.js';
import { PHOTO_BUCKET, PHOTO_MAX_EDGE, THUMB_MAX_EDGE, PHOTO_QUALITY, GALLERY_PREVIEW } from './config.js';
import { state, addPhotos, removePhoto, on } from './data.js';
import { $, el, clear, emptyState, showToast, showError, confirmDialog, formatDate } from './util.js';
import { registerActions } from './actions.js';
import { notifyPartner } from './push.js';
import { photoSearchLabel } from './timeline.js';

/* ------------------------------------------------------------
   URL
   ------------------------------------------------------------ */
const urlCache = new Map();

/** Storage のパスから表示用のURLを作る。移行前の外部URLはそのまま通す */
export function photoUrl(path) {
  if (!path) return '';
  if (/^(https?:|data:|blob:)/.test(path)) return path;
  if (urlCache.has(path)) return urlCache.get(path);
  const { data } = db.storage.from(PHOTO_BUCKET).getPublicUrl(path);
  const url = data ? data.publicUrl : '';
  urlCache.set(path, url);
  return url;
}

const fullUrl = p => photoUrl(p.full_path || p.orig_url || '');
const thumbUrl = p => photoUrl(p.thumb_path || p.full_path || p.orig_url || '');

/* ------------------------------------------------------------
   縮小
   ------------------------------------------------------------ */
async function decode(file) {
  // createImageBitmap のほうが速いが、対応していない形式もあるので保険を持つ
  try { return await createImageBitmap(file); }
  catch (e) {
    return await new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像を読めませんでした')); };
      img.src = url;
    });
  }
}

function shrink(source, maxEdge) {
  const sw = source.width, sh = source.height;
  const scale = Math.min(1, maxEdge / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, w, h);

  return new Promise(resolve => {
    canvas.toBlob(blob => resolve({ blob, w, h }), 'image/jpeg', PHOTO_QUALITY);
  });
}

function newPath(suffix) {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${userId}/${Date.now()}-${rand}${suffix}.jpg`;
}

async function put(path, blob) {
  const { error } = await db.storage.from(PHOTO_BUCKET)
    .upload(path, blob, { contentType: blob.type || 'image/jpeg', upsert: false });
  if (error) throw error;
  return path;
}

/**
 * 1枚を上げて、DBに入れる直前の形で返す。
 * カレンダー（予定の思い出写真）からも呼ばれます。
 */
export async function uploadOnePhoto(file) {
  let full, thumb;
  try {
    const image = await decode(file);
    full = await shrink(image, PHOTO_MAX_EDGE);
    thumb = await shrink(image, THUMB_MAX_EDGE);
    if (image.close) image.close();
  } catch (e) {
    // 読めない形式（HEIC など）は、縮めずにそのまま上げる
    console.warn('縮小できなかったので元のまま上げます', e);
    full = { blob: file, w: null, h: null };
    thumb = null;
  }

  const fullPath = await put(newPath(''), full.blob);
  let thumbPath = null;
  if (thumb) {
    try { thumbPath = await put(newPath('-t'), thumb.blob); }
    catch (e) { console.warn('サムネの保存に失敗（本体はあります）', e); }
  }

  return {
    full_path: fullPath,
    thumb_path: thumbPath,
    w: full.w, h: full.h,
    author_name: userName || null,
    created_by: userId
  };
}

/* ------------------------------------------------------------
   アップロード（ギャラリーの＋ボタン）
   ------------------------------------------------------------ */
let uploading = false;

function setUploading(text) {
  const box = $('uploadLoading');
  if (!box) return;
  if (text) { box.textContent = text; box.style.display = 'flex'; }
  else box.style.display = 'none';
}

async function onPick(_arg, _event, input) {
  if (uploading) return;
  const files = Array.from(input.files || []);
  input.value = '';
  if (!files.length) return;

  uploading = true;
  const rows = [];
  const failed = [];

  try {
    for (let i = 0; i < files.length; i++) {
      setUploading(`アップロード中… (${i + 1}/${files.length})`);
      try { rows.push(await uploadOnePhoto(files[i])); }
      catch (e) { console.error('写真を上げられませんでした', files[i].name, e); failed.push(files[i].name); }
    }

    if (rows.length) {
      const saved = await addPhotos(rows);
      // リアルタイムの通知より先に自分の画面へ映す
      for (const row of saved) {
        if (!state.photos.some(p => p.id === row.id)) state.photos.unshift(row);
      }
      renderGallery();
      showToast(`${saved.length}枚を追加しました📷`);
      notifyPartner('写真が増えました📷', `${userName || 'パートナー'}が${saved.length}枚追加しました`);
    }
    if (failed.length) showToast(`${failed.length}枚は追加できませんでした🥲`, 4000);
  } catch (e) {
    showError('写真を保存できませんでした', e);
  } finally {
    uploading = false;
    setUploading(null);
  }
}

/* ------------------------------------------------------------
   表示（日付グループのタイムライン＋検索＋段階表示）

   ・写真は新しい順（state.photos の並びのまま）を日付で束ねます
   ・検索は日付の書き方いろいろ（2025年3月 / 2025/03 / 3月5日）と
     投稿者名、将来 caption 等が増えたときの本文を対象にします
   ・一度に出すのは GALLERY_PREVIEW 枚まで。「もっと見る」で足します。
     画像自体は loading=lazy / decoding=async なので、
     画面外の写真は読みにいきません
   ------------------------------------------------------------ */
let visibleCount = GALLERY_PREVIEW;
let searchQuery = '';

function makeImg(photo, className) {
  const props = {
    class: className,
    src: thumbUrl(photo),
    alt: photo.author_name ? `${photo.author_name}の写真` : '思い出の写真',
    loading: 'lazy',
    decoding: 'async',
    'data-action': 'photo:open',
    'data-arg': photo.id
  };
  // 実寸が分かっている写真は場所を先に確保して、読み込み時のガタつきを減らす
  if (photo.w && photo.h) { props.width = photo.w; props.height = photo.h; }
  return el('img', props);
}

const PAD2 = n => String(n).padStart(2, '0');
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

function photoDate(photo) {
  const d = new Date(photo.created_at);
  return isNaN(d) ? null : d;
}

function dayKeyOf(d) {
  return `${d.getFullYear()}-${PAD2(d.getMonth() + 1)}-${PAD2(d.getDate())}`;
}

/** 検索対象の文字列。日付は人が書きそうな形を全部入れておく */
function searchHaystack(photo) {
  const parts = [photo.author_name, photo.caption, photo.title, photo.note, photo.name];
  const d = photoDate(photo);
  if (d) {
    const y = d.getFullYear(), m = d.getMonth() + 1, day = d.getDate();
    parts.push(
      `${y}年${m}月${day}日`, `${y}年${m}月`, `${m}月${day}日`,
      `${y}/${PAD2(m)}/${PAD2(day)}`, `${y}-${PAD2(m)}-${PAD2(day)}`,
      `${y}/${m}/${day}`, `${y}.${PAD2(m)}.${PAD2(day)}`,
      `${y}`, `${WEEKDAYS[d.getDay()]}曜日`
    );
  }
  return parts.filter(Boolean).join(' ').toLowerCase();
}

function filteredPhotos() {
  const tokens = searchQuery.toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return state.photos;
  return state.photos.filter(photo => {
    const hay = searchHaystack(photo);
    return tokens.every(token => hay.includes(token));
  });
}

export function renderGallery() {
  renderTodayPhoto();

  const grid = $('galleryGrid');
  if (!grid) return;
  clear(grid);

  const photos = state.photos;
  const filtered = filteredPhotos();

  const count = $('photoSearchCount');
  if (count) count.textContent = photoSearchLabel(searchQuery, filtered.length, photos.length);
  syncSearchClear();

  if (!photos.length) {
    grid.appendChild(emptyState('まだ写真がありません。\n右上の＋から追加してみてください'));
    return;
  }
  if (!filtered.length) {
    grid.appendChild(emptyState('見つかりませんでした。\n日付や名前を変えて探してみてください'));
    return;
  }

  const shown = filtered.slice(0, visibleCount);

  // 日ごとの総数（段階表示で途中までしか出ていない日も、総数を出す）
  const dayTotals = new Map();
  for (const photo of filtered) {
    const d = photoDate(photo);
    const key = d ? dayKeyOf(d) : 'unknown';
    dayTotals.set(key, (dayTotals.get(key) || 0) + 1);
  }

  // 日付ごとに束ねる（並びは新しい順のまま）
  let group = null;
  let groupGrid = null;
  let groupKey = null;
  let groupCount = null;
  let inGroup = 0;

  for (const photo of shown) {
    const d = photoDate(photo);
    const key = d ? dayKeyOf(d) : 'unknown';
    if (key !== groupKey) {
      groupKey = key;
      inGroup = 0;
      groupCount = el('span', { class: 'gallery-day-count' });
      const label = d
        ? `${formatDate(photo.created_at)}（${WEEKDAYS[d.getDay()]}）`
        : '日付不明';
      groupGrid = el('div', { class: 'gallery-grid' });
      group = el('section', { class: 'gallery-day' }, [
        el('h3', { class: 'gallery-day-head' }, [
          el('span', { text: label }),
          groupCount
        ]),
        groupGrid
      ]);
      grid.appendChild(group);
    }
    inGroup++;
    groupCount.textContent = `${dayTotals.get(key)}枚`;
    groupGrid.appendChild(makeImg(photo, ''));
  }

  const remaining = filtered.length - shown.length;
  if (remaining > 0 || visibleCount > GALLERY_PREVIEW) {
    const buttons = [];
    if (remaining > 0) {
      buttons.push(el('button', {
        class: 'gallery-main-btn',
        text: `もっと見る（残り${remaining}枚）`,
        onclick: () => { visibleCount += GALLERY_PREVIEW; renderGallery(); }
      }));
    }
    if (visibleCount > GALLERY_PREVIEW) {
      buttons.push(el('button', {
        class: 'gallery-sub-btn',
        text: '折りたたむ',
        onclick: () => { visibleCount = GALLERY_PREVIEW; renderGallery(); }
      }));
    }
    grid.appendChild(el('div', { class: 'gallery-foot' }, buttons));
  }
}

/* クリア（×）は入力があるときだけ出す */
function syncSearchClear() {
  const btn = $('photoSearchClearBtn');
  const input = $('photoSearchInput');
  if (btn) btn.hidden = !(input && input.value);
}

/* ------------------------------------------------------------
   今日の1枚（ホーム上部）

   「○年前の今日」を最優先し、無ければ今日の写真、
   それも無ければ日付で決まる1枚（同じ日は同じ写真）を出します。
   DB の追加項目は要りません。写真が無ければカードごと出しません。
   ------------------------------------------------------------ */
export function pickTodayPhoto(photos, now = new Date()) {
  const valid = (photos || [])
    .map(photo => ({ photo, date: photoDate(photo) }))
    .filter(x => x.date);
  if (!valid.length) return null;

  const sameDay = valid.filter(x =>
    x.date.getMonth() === now.getMonth() && x.date.getDate() === now.getDate());

  const pastYears = sameDay
    .filter(x => x.date.getFullYear() < now.getFullYear())
    .sort((a, b) => b.date - a.date);
  if (pastYears.length) {
    const picked = pastYears[0];
    return { photo: picked.photo, label: `${now.getFullYear() - picked.date.getFullYear()}年前の今日` };
  }

  const today = sameDay
    .filter(x => x.date.getFullYear() === now.getFullYear())
    .sort((a, b) => b.date - a.date);
  if (today.length) return { photo: today[0].photo, label: '今日の1枚' };

  // 日付を種にした決定的な選び方。描き直すたびに変わらない
  const seedText = dayKeyOf(now);
  let seed = 0;
  for (const ch of seedText) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const sorted = [...valid].sort((a, b) => b.date - a.date);
  return { photo: sorted[seed % sorted.length].photo, label: '思い出の1枚' };
}

export function renderTodayPhoto() {
  const card = $('todayCard');
  const box = $('todayPhotoContainer');
  if (!card || !box) return;

  const picked = pickTodayPhoto(state.photos);
  clear(box);
  if (!picked) { card.hidden = true; return; }
  card.hidden = false;

  const { photo, label } = picked;
  const img = el('img', {
    class: 'today-photo-img',
    src: thumbUrl(photo),
    alt: photo.author_name ? `${photo.author_name}の写真` : '思い出の写真',
    loading: 'eager',
    decoding: 'async',
    'data-action': 'photo:open',
    'data-arg': photo.id
  });
  // 大きく出すので、端末の解像度に合わせて大きいほうも選べるようにする
  const full = fullUrl(photo);
  if (full && full !== thumbUrl(photo)) {
    img.setAttribute('srcset', `${thumbUrl(photo)} 480w, ${full} 1600w`);
    img.setAttribute('sizes', '(max-width: 640px) 92vw, 560px');
  }

  const meta = [formatDate(photo.created_at), photo.author_name].filter(Boolean).join(' ・ ');
  box.appendChild(el('figure', { class: 'today-photo' }, [
    img,
    el('figcaption', { class: 'today-photo-caption' }, [
      el('span', { class: 'today-photo-label', text: label }),
      el('span', { class: 'today-photo-meta', text: meta })
    ])
  ]));
  box.appendChild(el('button', {
    class: 'today-photo-link',
    text: '写真タブで見る ›',
    'data-action': 'tab:show',
    'data-arg': 'photos'
  }));
}

/* ------------------------------------------------------------
   ビューア
   ------------------------------------------------------------ */
let viewerId = null;

function viewerIndex() {
  return state.photos.findIndex(p => p.id === viewerId);
}

function openViewer(id) {
  const photo = state.photos.find(p => p.id === id);
  if (!photo) return;
  viewerId = id;
  const img = $('viewerImg');
  if (img) {
    img.src = fullUrl(photo);
    img.alt = photo.author_name
      ? `${photo.author_name}が${formatDate(photo.created_at)}に追加した写真`
      : '思い出の写真';
  }
  const viewer = $('photoViewer');
  if (viewer) viewer.style.display = 'flex';
  document.body.classList.add('modal-open');
}

function closeViewer() {
  const viewer = $('photoViewer');
  if (viewer) viewer.style.display = 'none';
  const img = $('viewerImg');
  if (img) img.src = '';
  viewerId = null;
  document.body.classList.remove('modal-open');
}

function step(by) {
  const photos = state.photos;
  if (!photos.length) { closeViewer(); return; }
  const i = viewerIndex();
  if (i === -1) { closeViewer(); return; }
  openViewer(photos[(i + by + photos.length) % photos.length].id);
}

/* ギャラリー以外（予定の思い出写真）が、同じファイルを使っているか。
   予定から写真を足すと、同じファイルがギャラリーにも入ります。
   以前はギャラリーで消すとファイルごと消え、予定の写真が見えなく
   なっていました。予定のことはカレンダーが知っているので、教えてもらいます。
   教えてもらうまでは分からないので、使っているものとしてファイルを残します */
let usedElsewhere = () => true;
export function setPhotoUsageCheck(fn) { usedElsewhere = fn; }

async function deleteCurrent() {
  const photo = state.photos.find(p => p.id === viewerId);
  if (!photo) return;
  if (!await confirmDialog('この写真を削除しますか？\nふたりの画面から消えます。')) return;

  const id = photo.id;
  const i = viewerIndex();
  try {
    await removePhoto(id);
  } catch (e) {
    showError('写真を削除できませんでした', e);
    return;
  }

  const at = state.photos.findIndex(p => p.id === id);
  if (at !== -1) state.photos.splice(at, 1);

  // ファイルも片づける。失敗しても行は消えているので、続けます。
  const names = [photo.full_path, photo.thumb_path]
    .filter(x => x && !/^https?:/.test(x));
  if (names.length && !usedElsewhere(photo)) {
    db.storage.from(PHOTO_BUCKET).remove(names)
      .then(({ error }) => { if (error) console.warn('ファイルの削除に失敗', error); })
      .catch(e => console.warn('ファイルの削除に失敗', e));
  }

  renderGallery();
  if (state.photos.length) openViewer(state.photos[Math.min(i, state.photos.length - 1)].id);
  else closeViewer();
  showToast('写真を削除しました🗑️');
}

/* ------------------------------------------------------------
   起動
   ------------------------------------------------------------ */
export function initPhotos() {
  registerActions({
    'photo:pick': () => { const input = $('photoUpload'); if (input) input.click(); },
    'photo:upload': onPick,
    'photo:open': arg => openViewer(arg),
    'photo:close': closeViewer,
    'photo:prev': () => step(-1),
    'photo:next': () => step(1),
    'photo:delete': deleteCurrent,
    'photo:searchClear': () => {
      const input = $('photoSearchInput');
      if (input) { input.value = ''; input.focus(); }
      searchQuery = '';
      visibleCount = GALLERY_PREVIEW;
      renderGallery();
    }
  });

  // 検索は入力のたびに（少し待ってから）絞り込む
  const searchInput = $('photoSearchInput');
  if (searchInput) {
    let searchTimer = null;
    searchInput.addEventListener('input', () => {
      syncSearchClear();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchQuery = searchInput.value.trim();
        visibleCount = GALLERY_PREVIEW;
        renderGallery();
      }, 120);
    });
  }

  // 相手が追加・削除したときに描き直す
  on('photos', () => {
    renderGallery();
    if (viewerId && viewerIndex() === -1) closeViewer();
  });

  document.addEventListener('keydown', e => {
    if (!viewerId) return;
    if (e.key === 'Escape') closeViewer();
    if (e.key === 'ArrowLeft') step(-1);
    if (e.key === 'ArrowRight') step(1);
  });
}
