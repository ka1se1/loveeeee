// ============================================================
//  メッセージ（旧: 交換日記）と返信
//
//  直したところ:
//   ・本文は textContent に入れる。<b>test</b> は文字のまま出る
//   ・返信は diaries の中の配列ではなく replies の行。同時に書いても消えない
//   ・削除は id
// ============================================================
import { userId, userName } from './supabase.js';
import { state, addDiary, removeDiary, addReply, removeReply, on, history, loadOlderMessages } from './data.js';
import {
  $, el, clear, emptyState, val, setVal, showToast, showError,
  confirmDialog, openModal, closeModal, withBusy
} from './util.js';
import { registerActions } from './actions.js';
import { notifyPartner } from './push.js';
import { mergeTimeline, pageSlice } from './timeline.js';
import { voiceBubble, ensureVoiceUrls } from './voice.js';
import { showTab } from './tabs.js';

/* ------------------------------------------------------------
   表示（会話として見せる）

   これまではふたりの発言が同じ見た目で、新しい順に並んでいました。
   自分と相手が区別できず、会話を下から上に読むことになっていました。
   ここでは古い順に積み、自分は右・相手は左に寄せます。
   ------------------------------------------------------------ */

/** 表示名で自分かどうかを見る。
 *  移行してきた古いメッセージは created_by が全部おなじ（移行した人）なので、
 *  created_by だけで判断すると全部が片側に寄ってしまいます。
 *  そのため author 名を先に見ます。 */
function norm(s) { return String(s || '').trim(); }

function isMine(row) {
  const me = norm(userName);
  const author = norm(row.author);
  if (me && author) return author === me;
  return row.created_by === userId;
}

function dayKey(value) {
  const d = new Date(value);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function dayLabel(value) {
  const d = new Date(value);
  const today = new Date();
  const same = (a, b) => a.toDateString() === b.toDateString();
  if (same(d, today)) return '今日';
  const yesterday = new Date(today.getTime() - 86400000);
  if (same(d, yesterday)) return '昨日';
  const wd = ['日', '月', '火', '水', '木', '金', '土'][d.getDay()];
  const year = d.getFullYear() === today.getFullYear() ? '' : `${d.getFullYear()}年`;
  return `${year}${d.getMonth() + 1}月${d.getDate()}日（${wd}）`;
}

function clockLabel(value) {
  const d = new Date(value);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** メッセージ・返信・ボイスを表示だけ時系列マージする（DBはそのまま） */
function timeline() {
  return mergeTimeline(state.diaries, state.replies, state.voices);
}

/** 吹き出し1つ。押すと操作が出る（削除は常時出さず、ここに格下げ） */
function lineNode(item) {
  const { kind, row, parent } = item;
  const bubble = el('div', {
    class: 'chat-bubble' + (kind === 'voice' ? ' voice-bubble' : ''),
    role: 'button',
    tabindex: '0',
    'data-action': 'chat:toggle'
  });

  if (kind === 'voice') {
    bubble.appendChild(voiceBubble(row));
  } else {
    if (kind === 'reply' && parent) {
      bubble.appendChild(el('div', {
        class: 'chat-quote',
        text: `${parent.author || '?'}：${(parent.content || '').replace(/\s+/g, ' ')}`
      }));
    }
    bubble.appendChild(document.createTextNode(row.content || ''));
  }

  const tools = [];
  // 返信は diary のみ（ボイスへの返信は作らない割り切り）
  if (kind !== 'voice') {
    tools.push(el('button', {
      class: 'btn-chip', text: '返信',
      'data-action': 'reply:open',
      'data-arg': kind === 'reply' ? row.diary_id : row.id
    }));
  }
  tools.push(el('button', {
    class: 'btn-chip danger', text: '削除',
    'data-action': kind === 'voice' ? 'voice:delete'
      : kind === 'reply' ? 'reply:delete' : 'diary:delete',
    'data-arg': row.id
  }));
  const toolRow = el('div', { class: 'chat-tools' }, tools);

  return el('div', { class: 'chat-line-wrap' }, [
    el('div', { class: 'chat-line' }, [
      bubble,
      el('time', { class: 'chat-time', datetime: row.created_at, text: clockLabel(row.created_at) })
    ]),
    toolRow
  ]);
}

/** 吹き出しの並びを、指定の入れ物に組み立てる */
function buildInto(box, items, { days }) {
  let lastDay = null, group = null, lastSide = null, lastAuthor = null;

  for (const item of items) {
    if (days) {
      const day = dayKey(item.at);
      if (day !== lastDay) {
        box.appendChild(el('div', { class: 'chat-day', text: dayLabel(item.at) }));
        lastDay = day;
        group = null;
      }
    }

    const mine = isMine(item.row);
    const side = mine ? 'me' : 'them';
    const author = norm(item.row.author);

    // 同じ人が続けて話しているあいだは、名前を出さずにまとめる
    if (!group || side !== lastSide || author !== lastAuthor) {
      group = el('div', { class: 'chat-group ' + side });
      if (!mine) group.appendChild(el('div', { class: 'chat-name', text: author || '?' }));
      box.appendChild(group);
      lastSide = side;
      lastAuthor = author;
    }
    group.appendChild(lineNode(item));
  }
}

/** 統合タイムラインを描き直す入口（diaries / replies / voices 共通） */
export function renderDiaries() {
  renderChat({ keepScroll: true });
  // ボイスの署名付きURLが足りなければ作り、できたら描き直す
  ensureVoiceUrls(state.voices).then(updated => {
    if (updated) renderChat({ keepScroll: true });
  });
}

/* ------------------------------------------------------------
   メッセージタブ内の統合タイムライン
   既存 chatScreen（chatScroll / chatList / chatInput / chatSend）を
   タブ内に埋め込んで使います。全画面オーバーレイとページ固定は
   廃止し、タブ表示そのものが「開く」操作になります。
   ------------------------------------------------------------ */
const PAGE = 30;          // 遡るときの1回ぶん（マージ後件数で数える）
let showing = PAGE;

function renderChat({ keepScroll } = {}) {
  const list = $('chatList');
  const scroller = $('chatScroll');
  if (!list || !scroller) return;

  const before = scroller.scrollHeight;
  const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;

  clear(list);
  const all = timeline();

  const count = $('chatHeadCount');
  if (count) count.textContent = all.length ? `${all.length}${history.hasMore ? '+' : ''}件` : '';

  // ヘッダーには相手の名前を出す（最新の相手の発言から）
  const title = $('chatHeadTitle');
  if (title) {
    const partner = [...all].reverse().find(item => !isMine(item.row) && norm(item.row.author));
    title.textContent = partner ? `${norm(partner.row.author)}とのメッセージ` : 'ふたりのメッセージ';
  }

  // ホームの「最新のメッセージ」プレビュー
  const latest = all[all.length - 1];
  const homeMain = $('homeLatestMessage');
  const homeSub = $('homeLatestMessageSub');
  if (homeMain && homeSub) {
    if (!latest) {
      homeMain.textContent = 'まだメッセージがありません';
      homeSub.textContent = 'タップして書く';
    } else {
      homeMain.textContent = latest.kind === 'voice'
        ? 'ボイスメッセージ'
        : String(latest.row.content || '').replace(/\s+/g, ' ');
      homeSub.textContent = `${norm(latest.row.author) || ''} ・ ${dayLabel(latest.at)} ${clockLabel(latest.at)}`;
    }
  }

  if (!all.length) {
    list.appendChild(emptyState('まだメッセージがありません。\n下の欄に書くか、マイクで録音してみてください'));
    return;
  }

  const { shown, hidden } = pageSlice(all, showing);

  if (hidden > 0) {
    list.appendChild(el('button', {
      class: 'chat-more',
      text: `以前のメッセージを見る（残り${hidden}件）`,
      onclick: () => {
        // 遡ったとき、いま読んでいた位置がずれないようにする
        const keep = scroller.scrollHeight - scroller.scrollTop;
        showing += PAGE;
        renderChat({ keepScroll: true });
        scroller.scrollTop = scroller.scrollHeight - keep;
      }
    }));
  } else if (history.hasMore) {
    // 手元ぶんは全部出した。続きはサーバーから取る
    list.appendChild(el('button', {
      class: 'chat-more',
      text: history.loading ? '読み込み中…' : '以前のメッセージを読み込む',
      onclick: async () => {
        const keep = scroller.scrollHeight - scroller.scrollTop;
        try {
          if (await loadOlderMessages()) showing += PAGE;
        } catch (e) {
          showError('以前のメッセージを読み込めませんでした', e);
        }
        renderChat({ keepScroll: true });
        scroller.scrollTop = scroller.scrollHeight - keep;
      }
    }));
  }

  buildInto(list, shown, { days: true });

  // 開いたとき・新しい発言が来たときは、いちばん下を見せる
  if (!keepScroll || atBottom) scroller.scrollTop = scroller.scrollHeight;
  else scroller.scrollTop += scroller.scrollHeight - before;
}

/** 旧 chat:open 互換。いまはメッセージタブへ移るだけ */
function openChat() {
  showing = PAGE;
  showTab('messages');
  growInput();
  renderChat();
  for (const id of ['diaryNewBadge', 'voiceNewBadge']) {
    const badge = $(id);
    if (badge) badge.hidden = true;
  }
}

/** 旧 chat:close 互換。ホームへ戻る */
function closeChat() {
  showTab('home');
}

/** キーボードが出たら、見えている範囲に合わせて入力欄を逃がす。
 *  埋め込み表示では画面全体を覆わないので、body に印を付けて
 *  CSS 側でシェルの高さを visualViewport に寄せます。 */
function fitKeyboard() {
  const vv = window.visualViewport;
  if (!vv) return;
  const keyboardUp = vv.height < window.innerHeight - 80;
  document.body.classList.toggle('keyboard-up', keyboardUp);
  document.documentElement.style.setProperty('--vvh', vv.height + 'px');
  if (keyboardUp && document.body.dataset.tab === 'messages') {
    const scroller = $('chatScroll');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }
}

/** 入力欄の高さを中身に合わせる */
function growInput() {
  const input = $('chatInput');
  if (!input) return;
  const scroller = $('chatScroll');
  // 入力欄が伸びるとスクロール領域が縮み、見ていた最新の発言が隠れてしまう。
  // 下を見ていたなら、伸ばしたあとも下に留める。
  const atBottom = scroller &&
    scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;

  input.style.height = 'auto';

  // 会話画面が閉じているあいだは高さを測れず 0 が返ります。
  // そこで 0 を書き込むと、開いたときに文字が下で切れてしまいます。
  if (input.scrollHeight > 0) {
    // scrollHeight は余白を含みますが枠線は含まないので、そのぶんを足す
    const border = input.offsetHeight - input.clientHeight;
    input.style.height = Math.min(input.scrollHeight + border, 120) + 'px';
  }

  const send = $('chatSend');
  if (send) send.disabled = !input.value.trim();
  if (atBottom) scroller.scrollTop = scroller.scrollHeight;
}

async function sendFromChat() {
  const input = $('chatInput');
  if (!input) return;
  const content = input.value.trim();
  if (!content) return;

  const author = userName || 'わたし';
  const send = $('chatSend');
  if (send) send.disabled = true;

  let row;
  try {
    row = await addDiary({ author, content, created_by: userId });
  } catch (e) {
    showError('メッセージを送れませんでした', e);
    if (send) send.disabled = false;
    return;
  }

  if (!state.diaries.some(d => d.id === row.id)) state.diaries.unshift(row);
  input.value = '';
  growInput();
  renderDiaries();
  renderChat();
  notifyPartner('メッセージが届きました💌', `${author}: ${content.slice(0, 60)}`);
}

async function deleteDiary(id) {
  if (!await confirmDialog('このメッセージを削除しますか？\n返信もいっしょに消えます。')) return;
  try { await removeDiary(id); }
  catch (e) { showError('削除できませんでした', e); return; }

  const i = state.diaries.findIndex(d => d.id === id);
  if (i !== -1) state.diaries.splice(i, 1);
  // 返信は DB 側で連鎖削除されるので、手元も揃えておく
  for (let k = state.replies.length - 1; k >= 0; k--) {
    if (state.replies[k].diary_id === id) state.replies.splice(k, 1);
  }
  renderDiaries();
  showToast('削除しました🗑️');
}

/* ------------------------------------------------------------
   返信
   ------------------------------------------------------------ */
let replyTo = null;

function openReply(diaryId) {
  const diary = state.diaries.find(d => d.id === diaryId);
  if (!diary) return;
  replyTo = diaryId;
  const title = $('replyModalTitle');
  if (title) title.textContent = `${diary.author || '?'} への返信`;
  setVal('replyContentInput', '');
  openModal('replyModal');
}

function closeReply() {
  replyTo = null;
  closeModal('replyModal');
}

async function saveReply(_arg, _event, button) {
  if (!replyTo) return;
  const author = userName || 'わたし';
  const content = val('replyContentInput');
  if (!content) { showToast('内容を書いてね'); return; }

  const diaryId = replyTo;
  await withBusy(button, '送信中…', async () => {
    let row;
    try {
      row = await addReply({ diary_id: diaryId, author, content, created_by: userId });
    } catch (e) {
      showError('返信を送れませんでした', e);
      return;
    }
    if (!state.replies.some(r => r.id === row.id)) state.replies.push(row);
    closeReply();
    renderDiaries();
    showToast('返信しました💬');
    notifyPartner('返信が届きました💬', `${author}: ${content.slice(0, 60)}`);
  });
}

async function deleteReply(id) {
  if (!await confirmDialog('この返信を削除しますか？')) return;
  try { await removeReply(id); }
  catch (e) { showError('削除できませんでした', e); return; }
  const i = state.replies.findIndex(r => r.id === id);
  if (i !== -1) state.replies.splice(i, 1);
  renderDiaries();
}

/* ------------------------------------------------------------
   起動
   ------------------------------------------------------------ */
export function initDiary() {
  registerActions({
    'chat:open': openChat,
    'chat:close': closeChat,
    'chat:send': sendFromChat,
    'diary:delete': deleteDiary,
    'reply:open': openReply,
    'reply:close': closeReply,
    'reply:save': saveReply,
    'reply:delete': deleteReply,
    // 吹き出しを押したときだけ「返信 / 削除」を出す。
    // 常に ✕ を並べておくと、消す操作が一番目立ってしまうため。
    'chat:toggle': (_arg, _event, node) => {
      const wrap = node.closest('.chat-line-wrap');
      if (!wrap) return;
      const open = wrap.classList.contains('open');
      document.querySelectorAll('.chat-line-wrap.open').forEach(n => n.classList.remove('open'));
      if (!open) wrap.classList.add('open');
    }
  });

  const input = $('chatInput');
  if (input) {
    input.addEventListener('input', growInput);
    // iOS は2回目以降のキーボード表示で resize を出さないことがあるので、
    // 触られたタイミングでも合わせ直す（少し遅らせるのは、キーボードが
    // 出きってからでないと高さが取れないため）
    input.addEventListener('focus', () => {
      fitKeyboard();
      setTimeout(fitKeyboard, 120);
      setTimeout(fitKeyboard, 400);
    });
    input.addEventListener('blur', () => setTimeout(fitKeyboard, 120));
    // スマホでは Enter は改行。送信は右のボタンか Ctrl/⌘+Enter で。
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendFromChat(); }
    });
    growInput();
  }

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', fitKeyboard);
    window.visualViewport.addEventListener('scroll', fitKeyboard);
  }



  on('diaries', renderDiaries);
  on('voices', renderDiaries);
}
