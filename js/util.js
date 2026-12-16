// ============================================================
//  小さな道具箱
//  ここに innerHTML は出てきません。要素を組み立てて textContent に
//  入れるので、メッセージに <b>test</b> と書いても太字になりません。
// ============================================================

/** getElementById の短縮 */
export function $(id) { return document.getElementById(id); }

/** 子要素を全部外す（innerHTML = '' より安全で速い） */
export function clear(node) {
  if (!node) return node;
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/**
 * 要素をつくる。
 *   el('p', { class: 'x', text: 'こんにちは' })
 *   el('div', { id: 'y' }, [childA, childB])
 *   el('button', { text: '押す', onclick: fn })
 * text は必ず textContent に入るので、文字列がHTMLとして解釈されることはありません。
 */
export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'text') node.textContent = value;
    else if (key === 'class') node.className = value;
    else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

/** 空っぽのときに出す案内 */
export function emptyState(text) {
  return el('div', { class: 'empty-state', text });
}

/** 送る・確定するための Enter か。
 *  日本語入力の変換を確定する Enter も keydown に来るので、それは除きます
 *  （以前は「あした」→「明日」の確定で、変換前の文字が送られていました） */
export function isEnter(e) {
  return e.key === 'Enter' && !e.isComposing && e.keyCode !== 229;
}

// ------------------------------------------------------------
//  トースト
// ------------------------------------------------------------
let toastTimer = null;

export function showToast(message, ms = 2600) {
  const box = $('toast');
  if (!box) { console.log(message); return; }
  box.textContent = message;
  box.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove('show'), ms);
}

/** 失敗を伝える。原因はコンソールに残し、画面には読める言葉だけ出す */
export function showError(message, error) {
  if (error) console.error(message, error);
  showToast(message, 4200);
}

// ------------------------------------------------------------
//  確認ダイアログ
//  confirm() はページ全体を止めるうえ、iOS の PWA で出ないことがあります。
// ------------------------------------------------------------
export function confirmDialog(message, options = {}) {
  const { okText = 'はい', cancelText = 'やめる', danger = true } = options;

  return new Promise(resolve => {
    const previous = document.activeElement;

    const finish = answer => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      if (previous && previous.focus) previous.focus();
      resolve(answer);
    };

    const okBtn = el('button', {
      class: 'dlg-btn ' + (danger ? 'danger' : 'primary'),
      text: okText,
      onclick: () => finish(true)
    });
    const cancelBtn = el('button', {
      class: 'dlg-btn', text: cancelText, onclick: () => finish(false)
    });

    const overlay = el('div', { class: 'dlg-overlay', role: 'dialog', 'aria-modal': 'true' }, [
      el('div', { class: 'dlg-card' }, [
        el('p', { class: 'dlg-msg', text: message }),
        el('div', { class: 'dlg-actions' }, [cancelBtn, okBtn])
      ])
    ]);
    overlay.addEventListener('click', e => { if (e.target === overlay) finish(false); });

    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      // フォーカスのあるボタンに従う。以前はどこにいても「はい」になり、
      // 「やめる」を選んで Enter を押しても削除されていました
      if (e.key === 'Enter') { e.preventDefault(); finish(document.activeElement !== cancelBtn); }
    };
    document.addEventListener('keydown', onKey, true);

    document.body.appendChild(overlay);
    okBtn.focus();
  });
}

// ------------------------------------------------------------
//  モーダル（index.html にある .modal-overlay）
// ------------------------------------------------------------
/* 開く前にフォーカスがあった場所。閉じたら戻す（キーボード操作用） */
let modalReturnFocus = null;

export function openModal(id) {
  const node = $(id);
  if (!node) return;
  if (!document.querySelector('.modal-overlay.active')) {
    modalReturnFocus = document.activeElement;
  }
  node.classList.add('active');
  document.body.classList.add('modal-open');
  const first = node.querySelector('input, textarea, select');
  if (first) setTimeout(() => first.focus(), 30);
}

export function closeModal(id) {
  const node = $(id);
  if (node) node.classList.remove('active');
  if (!document.querySelector('.modal-overlay.active')) {
    document.body.classList.remove('modal-open');
    if (modalReturnFocus && modalReturnFocus.focus) modalReturnFocus.focus();
    modalReturnFocus = null;
  }
}

/* Escape で閉じる・Tab をモーダルの中に閉じ込める。
   閉じる処理は各モーダルの「やめる」ボタンを押す形にして、
   状態の片づけ（編集中フラグ等）を通常の閉じ方と揃える。 */
document.addEventListener('keydown', e => {
  const modal = document.querySelector('.modal-overlay.active');
  if (!modal) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    const closer = modal.querySelector('[data-action*="close"]');
    if (closer) closer.click();
    else closeModal(modal.id);
    return;
  }
  if (e.key !== 'Tab') return;
  const focusables = [...modal.querySelectorAll(
    'button, input, textarea, select, a[href], [tabindex]:not([tabindex="-1"])'
  )].filter(node => !node.disabled && node.offsetParent !== null);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
});

// ------------------------------------------------------------
//  日付まわり
// ------------------------------------------------------------
const PAD = n => String(n).padStart(2, '0');

/** 2026/09/13 22:30 のような表示に直す */
export function formatDateTime(value) {
  const d = new Date(value);
  if (isNaN(d)) return '';
  return `${d.getFullYear()}/${PAD(d.getMonth() + 1)}/${PAD(d.getDate())} ${PAD(d.getHours())}:${PAD(d.getMinutes())}`;
}

export function formatDate(value) {
  const d = new Date(value);
  if (isNaN(d)) return '';
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 「たった今」「3分前」のような、近い時間だけやわらかく出す */
export function timeAgo(value) {
  const d = new Date(value);
  if (isNaN(d)) return '';
  const sec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (sec < 60) return 'たった今';
  if (sec < 3600) return Math.floor(sec / 60) + '分前';
  if (sec < 86400) return Math.floor(sec / 3600) + '時間前';
  if (sec < 86400 * 7) return Math.floor(sec / 86400) + '日前';
  return formatDateTime(value);
}

/** ミリ秒を 1:05 のような長さ表示に */
export function formatDuration(ms) {
  if (!ms || ms < 0) return '';
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${PAD(total % 60)}`;
}

// ------------------------------------------------------------
//  そのほか
// ------------------------------------------------------------

/** 保存ボタンなどを押している間、二度押しできないようにする */
export async function withBusy(button, label, work) {
  if (!button) return work();
  const original = button.textContent;
  button.disabled = true;
  if (label) button.textContent = label;
  try { return await work(); }
  finally { button.disabled = false; button.textContent = original; }
}

/** 入力欄の値を、前後の空白を落として取り出す */
export function val(id) {
  const node = $(id);
  return node ? String(node.value || '').trim() : '';
}

export function setVal(id, value) {
  const node = $(id);
  if (node) node.value = value === null || value === undefined ? '' : value;
}

/** 今日を YYYY-MM-DD で。ローカル時刻で出すので日付がずれません */
export function todayISO(date = new Date()) {
  return `${date.getFullYear()}-${PAD(date.getMonth() + 1)}-${PAD(date.getDate())}`;
}
