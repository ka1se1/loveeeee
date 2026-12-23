// ============================================================
//  カレンダー
//  元のコードは品質が高かったので、ロジックはほぼそのまま残し、
//  次の3点だけ作り替えています。
//   1. 保存先が「全データ1行の上書き」→「予定1件ずつの行」
//   2. 生成HTML内の onclick を data-act へ（モジュール化と安全性のため）
//   3. confirm / alert を自前のダイアログとトーストへ
// ============================================================
import { userName } from './supabase.js';
import { state, upsertEvent, deleteEventRow, loadEvents, saveSetting, addPhotos } from './data.js';
import { uploadOnePhoto, photoUrl, renderGallery, setPhotoUsageCheck } from './photos.js';
import { showToast, showError, confirmDialog, isEnter } from './util.js';
import { registerActions } from './actions.js';
import { danceMainTime, danceNextDate } from './dance.js';
import { suggestTitles, titleKey } from './title-suggest.js';
import {
  WEEK_START as CAL_WEEK_START,
  DOW_ORDER as CAL_DOW_ORDER,
  colOf as calCol,
  weekStart as calWeekStart,
  ymd as calYmd,
  parseYmd as calParse,
  addDays as calAdd,
  diffDays as calDiff,
  todayYmd as calToday,
  minutesOf as calMin,
  nthIndex as calNthIndex,
  nthWeekday as calNthWeekday,
  expandOccurrences,
  sortOccurrences as calOccSort,
  REMINDER_KEEP_MS,
  keepReminder,
  stableJson,
  mergeEvent,
  reconcileEvents
} from './calendar-core.js';

/* 予定の写真は新旧どちらの形でも開けるようにしておく */
function calPhotoFull(p) {
  if (!p) return '';
  if (typeof p === 'string') return p;
  return photoUrl(p.full_path || p.full || '');
}
function calPhotoThumb(p) {
  if (!p) return '';
  if (typeof p === 'string') return p;
  return photoUrl(p.thumb_path || p.thumb || p.full_path || p.full || '');
}

/* 予定から外した写真のファイル片づけ（ギャラリー側と同じ置き場） */
async function calRemovePhotoFiles(p) {
  if (!p || typeof p === 'string') return;
  const path = p.full_path || p.thumb_path;
  if (!path || /^https?:\/\//.test(path)) return;
  const { db } = await import('./supabase.js');
  const { PHOTO_BUCKET } = await import('./config.js');
  const names = [p.full_path, p.thumb_path].filter(x => x && !/^https?:\/\//.test(x));
  const { error } = await db.storage.from(PHOTO_BUCKET).remove([...new Set(names)]);
  if (error) console.warn('写真ファイルの削除に失敗', error);
}

/** その写真を使っている予定があるか。
 *  手元で外しただけで、まだDBに送れていない予定も「使っている」に数える */
function calPhotoInUse(key) {
  const has = ev => (ev.photos || []).some(q => calPhotoFull(q) === key);
  return events.some(has) || [...calSnapshot.values()].some(json => has(JSON.parse(json)));
}

/** ギャラリーにも予定にも残っていない写真のファイルを片づける。
 *  DBの更新が成功してから呼ぶこと */
async function calCleanPhotoFiles(photos) {
  if (!calEventsReady) return;   // 予定が読めていないと、使っているか分からない
  for (const p of photos) {
    const key = calPhotoFull(p);
    if (state.photos.some(q => calPhotoFull(q) === key) || calPhotoInUse(key)) continue;
    await calRemovePhotoFiles(p);
  }
}

/* 予定の一覧。ここが唯一の持ち主で、DBとは1件ずつやりとりする */
let events = [];

// ラベルは名前も色も編集できる（キーは予定と結び付いているので変えない）
const CAL_DEFAULT_LABELS = [
    { key: 'rose', name: 'ふたり', color: '#ff6b8a' },
    { key: 'coral', name: 'デート', color: '#ff9248' },
    { key: 'amber', name: '大事', color: '#f6b93b' },
    { key: 'mint', name: '学校', color: '#26c281' },
    { key: 'sky', name: '旅行', color: '#3aa3f5' },
    { key: 'indigo', name: '仕事', color: '#7c83fd' },
    { key: 'violet', name: '趣味', color: '#c471ed' },
    { key: 'slate', name: 'その他', color: '#8d99ae' }
];
const CAL_LABEL_MAX = 14;
const CAL_PALETTE = ['#ff6b8a', '#ff4d6d', '#ff9248', '#f6b93b', '#ffd43b', '#a3cb38',
    '#26c281', '#00b8a9', '#3aa3f5', '#4d7cfe', '#7c83fd', '#c471ed',
    '#e056a0', '#b08968', '#8d99ae', '#5a6472'];
let calLabels = CAL_DEFAULT_LABELS.map(l => ({ key: l.key, name: l.name, color: l.color }));

/* スプレッドシートから読んだダンスの練習。
   読むだけの予定なので events とは別に持ち、展開のときだけ混ぜます。
   events に入れないので、保存（calPersist）されることはありません。
   ラベルも編集できるラベルとは別にしておきます（消されたり、
   名前を変えられたりしても練習の色が変わらないように）。 */
const CAL_DANCE_LABEL = { key: 'dance', name: 'eagle', color: '#00b8a9' };
let calExternal = [];

function calLabel(key) {
    if (key === CAL_DANCE_LABEL.key) return CAL_DANCE_LABEL;
    return calLabels.find(l => l.key === key) || calLabels[0] ||
        { key: 'rose', name: 'ラベル', color: '#ff6b8a' };
}
function calSetLabels(list) {
    if (Array.isArray(list) && list.length) {
        calLabels = list.filter(l => l && l.key).map(l => ({
            key: String(l.key),
            name: String(l.name || 'ラベル').slice(0, 12),
            color: /^#[0-9a-fA-F]{6}$/.test(l.color || '') ? l.color : '#ff6b8a'
        }));
    }
    if (!calLabels.length) calLabels = CAL_DEFAULT_LABELS.map(l => Object.assign({}, l));
}
// labels 列がまだ無い環境でも動くように、端末側にも控えを置く
function calLoadLocalLabels() {
    try {
        const raw = localStorage.getItem('cal_labels');
        if (raw) calSetLabels(JSON.parse(raw));
    } catch (e) { }
}
function calSaveLocalLabels() {
    try { localStorage.setItem('cal_labels', JSON.stringify(calLabels)); } catch (e) { }
}
/* ---------- メンバー（誰の予定か） ---------- */
const CAL_MEMBER_EMOJI = ['💗', '💙', '🐻', '🐰', '🐣', '🌟', '🍀', '🐼', '🦊', '🐧'];
const CAL_MEMBER_MAX = 8;
let calMembers = [];

function calMember(id) { return calMembers.find(m => m.id === id) || null; }
function calEnsureMembers() {
    if (!Array.isArray(calMembers) || !calMembers.length) {
        calMembers = [
            { id: 'mine', name: calMe(), color: '#ff6b8a', emoji: '💗' },
            { id: 'yours', name: 'パートナー', color: '#4dabf7', emoji: '💙' }
        ];
    }
}
function calSetMembers(list) {
    if (Array.isArray(list) && list.length) {
        calMembers = list.filter(m => m && m.id).map(m => ({
            id: String(m.id),
            name: String(m.name || 'メンバー').slice(0, 12),
            color: /^#[0-9a-fA-F]{6}$/.test(m.color || '') ? m.color : '#ff6b8a',
            emoji: String(m.emoji || '💗').slice(0, 4)
        }));
    }
    calEnsureMembers();
}
function calLoadLocalMembers() {
    try {
        const raw = localStorage.getItem('cal_members');
        if (raw) calSetMembers(JSON.parse(raw));
    } catch (e) { }
    calEnsureMembers();
}
function calSaveLocalMembers() {
    try { localStorage.setItem('cal_members', JSON.stringify(calMembers)); } catch (e) { }
}
// 「自分」がどのメンバーかは端末ごとに覚える
function calMyMemberId() {
    calEnsureMembers();
    try {
        const saved = localStorage.getItem('my_member_id');
        if (saved && calMember(saved)) return saved;
    } catch (e) { }
    const byName = calMembers.find(m => m.name === calMe());
    return byName ? byName.id : calMembers[0].id;
}
function calSetMyMember(id) {
    try { localStorage.setItem('my_member_id', id); } catch (e) { }
}
// 予定に割り当てられたメンバーのアイコン
function calMemberAvatars(ev, cls) {
    return (ev.members || []).map(id => {
        const m = calMember(id);
        if (!m) return '';
        return '<span class="cal-av ' + (cls || '') + '" style="background:' + m.color + '" title="' +
            esc(m.name) + '">' + esc(m.emoji) + '</span>';
    }).join('');
}
function calMemberNames(ev) {
    return (ev.members || []).map(id => { const m = calMember(id); return m ? m.name : null; })
        .filter(Boolean).join('・');
}

const CAL_REPEATS = {
    none: 'くり返さない', daily: '毎日', weekly: '毎週',
    biweekly: '隔週', monthly: '毎月', yearly: '毎年'
};
const CAL_REMINDERS = {
    0: 'なし', 10: '10分前', 30: '30分前', 60: '1時間前',
    180: '3時間前', 1440: '1日前', 2880: '2日前', 10080: '1週間前'
};
const CAL_DOW = ['日', '月', '火', '水', '木', '金', '土']; // getDay() の番号順
// 週のはじまり・日付計算・くり返し展開は calendar-core.js（テスト対象）

let calView = 'month';
let calCursor = new Date();
let selectedDate = null;
let calSearch = '';
let calSearchOpen = false;
let calLabelFilter = [];
let calMemberFilter = [];
let calFilterOpen = false;   // スマホの「絞り込み」パネルを開いているか
let editingEventId = null;
let editingEventIndex = null; // 旧コード互換
let calSheetEvId = null;
let calSheetOcc = null;
let calSheetMode = 'event'; // 'event' = 予定の詳細 / 'day' = その日の一覧
let calSheetDate = null;
let calSheetFrom = null;    // 日別シートから開いたときの戻り先

/* ---------- 小道具 ---------- */
const calPad = n => String(n).padStart(2, '0');
function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function calMe() { return userName || 'わたし'; }
function calColor(ev) { return calLabel(ev.label).color; }

/** ラベル色を白で薄める。
 *  ラベルの色はふたりが自由に決められるので、そのまま背景にして
 *  文字を載せると読めない色が出ます（#7c83fd は白3.22／黒4.26で
 *  どちらも不足）。薄く敷いて、文字は常に濃い色にします。 */
function calTint(hex, ratio) {
    const m = /^#?([0-9a-fA-F]{6})$/.exec(String(hex || ''));
    if (!m) return '#f2ede8';
    const n = parseInt(m[1], 16);
    const mix = v => Math.round(v * ratio + 255 * (1 - ratio));
    const r = mix((n >> 16) & 255), g = mix((n >> 8) & 255), b = mix(n & 255);
    return '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('');
}

/** ラベル・メンバーの色の上に載せる文字色。
 *  自由な色では白に近い色も選べるので、そのときだけ濃い文字にします */
function calInkOn(hex) {
    const n = parseInt(String(hex).slice(1), 16);
    const light = (((n >> 16) & 255) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000;
    return light > 210 ? '#4a3b40' : '#fff';
}

/* ---------- 自由な色（ラベル編集・メンバー編集で共通） ---------- */
function calInPalette(c) {
    return CAL_PALETTE.some(p => p.toLowerCase() === c.toLowerCase());
}
/** パレットの下に置く「自由な色」。透明な input を全面に重ねて、
 *  行のどこをタップしても端末のカラーピッカーが開くようにします */
function calFreeColorHtml(act, i, color) {
    return '<label class="cal-color-free' + (calInPalette(color) ? '' : ' on') + '">' +
        '<span class="now" style="background:' + color + '"></span>' +
        '<span class="tx">自由な色</span>' +
        '<span class="code">' + color.toUpperCase() + '</span>' +
        '<input type="color" value="' + color.toLowerCase() + '" aria-label="自由な色を選ぶ" ' +
        'data-act-input="' + act + '" data-arg="' + i + '"></label>';
}
/** 選んでいる途中も input が続けて届く。描き直すと開いているピッカーが
 *  閉じてしまうので、その行の見た目だけを書きかえます */
function calPickFreeColor(draft, i, input) {
    const c = input.value;
    if (!draft[i] || !/^#[0-9a-fA-F]{6}$/.test(c)) return;
    draft[i].color = c;
    const row = input.closest('.cal-lbl-row');
    const btn = row.querySelector('.cal-lbl-color');
    btn.style.background = c;
    btn.style.color = calInkOn(c);
    row.querySelectorAll('.cal-lbl-palette .sw').forEach(sw =>
        sw.classList.toggle('on', sw.dataset.arg2.toLowerCase() === c.toLowerCase()));
    const free = input.closest('.cal-color-free');
    free.classList.toggle('on', !calInPalette(c));
    free.querySelector('.now').style.background = c;
    free.querySelector('.code').textContent = c.toUpperCase();
}

/* ---------- 日本の祝日 ---------- */
const calHolidayCache = {};
function calNthMonday(y, m, n) {
    const first = new Date(y, m - 1, 1);
    const off = (8 - first.getDay()) % 7;
    return new Date(y, m - 1, 1 + off + (n - 1) * 7);
}
function calHolidays(year) {
    if (calHolidayCache[year]) return calHolidayCache[year];
    const h = {};
    const set = (d, name) => { h[calYmd(d)] = name; };
    set(new Date(year, 0, 1), '元日');
    set(calNthMonday(year, 1, 2), '成人の日');
    set(new Date(year, 1, 11), '建国記念の日');
    set(new Date(year, 1, 23), '天皇誕生日');
    const shun = Math.floor(20.8431 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
    set(new Date(year, 2, shun), '春分の日');
    set(new Date(year, 3, 29), '昭和の日');
    set(new Date(year, 4, 3), '憲法記念日');
    set(new Date(year, 4, 4), 'みどりの日');
    set(new Date(year, 4, 5), 'こどもの日');
    set(calNthMonday(year, 7, 3), '海の日');
    set(new Date(year, 7, 11), '山の日');
    const keiro = calNthMonday(year, 9, 3);
    set(keiro, '敬老の日');
    const shuu = Math.floor(23.2488 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
    const shuubun = new Date(year, 8, shuu);
    set(shuubun, '秋分の日');
    if (calDiff(calYmd(keiro), calYmd(shuubun)) === 2) set(calAdd(keiro, 1), '国民の休日');
    set(calNthMonday(year, 10, 2), 'スポーツの日');
    set(new Date(year, 10, 3), '文化の日');
    set(new Date(year, 10, 23), '勤労感謝の日');
    // 振替休日
    Object.keys(h).slice().forEach(k => {
        const d = calParse(k);
        if (d.getDay() === 0) {
            let n = calAdd(d, 1);
            while (h[calYmd(n)]) n = calAdd(n, 1);
            h[calYmd(n)] = '振替休日';
        }
    });
    calHolidayCache[year] = h;
    return h;
}
function calHolidayName(dateStr) {
    const y = +dateStr.slice(0, 4);
    return calHolidays(y)[dateStr] || null;
}

/* ---------- データ正規化 ---------- */
function calNormalize(ev) {
    if (!ev.id) ev.id = 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    if (typeof ev.title !== 'string') ev.title = String(ev.title == null ? '' : ev.title);
    if (typeof ev.note !== 'string') ev.note = String(ev.note == null ? '' : ev.note);
    if (!ev.date) ev.date = calToday();
    if (!ev.endDate || ev.endDate < ev.date) ev.endDate = ev.date;
    if (ev.allDay === undefined) ev.allDay = !ev.start;
    // 手元に無いラベルでも書きかえない。相手が作ったばかりのラベルを
    // こちらがまだ受け取っていないだけのことがあり、書きかえたまま保存すると
    // 相手の付けたラベルが消えてしまいます（表示は calLabel が先頭で代用します）
    if (!ev.label) ev.label = calLabels[0].key;
    if (!CAL_REPEATS[ev.repeat]) ev.repeat = 'none';
    if (!Array.isArray(ev.repeatDows)) ev.repeatDows = [];
    ev.repeatDows = ev.repeatDows.filter(d => d >= 0 && d <= 6);
    if (ev.monthlyMode !== 'nth') ev.monthlyMode = 'date';
    if (typeof ev.repeatUntil !== 'string') ev.repeatUntil = '';
    // 知らないIDでも消さない（相手の端末が先にメンバーを増やしている場合があるため）
    if (!Array.isArray(ev.members)) ev.members = [];
    ev.members = ev.members.filter(id => typeof id === 'string');
    if (!Array.isArray(ev.photos)) ev.photos = [];
    if (!Array.isArray(ev.comments)) ev.comments = [];
    if (!Array.isArray(ev.exdates)) ev.exdates = [];
    if (typeof ev.reminder !== 'number') ev.reminder = 0;
    if (typeof ev.location !== 'string') ev.location = ev.location || '';
    return ev;
}
function calNormalizeAll() {
    calEnsureMembers();
    if (!Array.isArray(events)) events = [];
    events = events.map(calNormalize);
}

function calRepeatText(ev) {
    if (ev.repeat === 'none') return '';
    if (ev.repeat === 'weekly' || ev.repeat === 'biweekly') {
        const base = calParse(ev.date);
        const dows = ev.repeatDows && ev.repeatDows.length ? ev.repeatDows : [base.getDay()];
        return (ev.repeat === 'weekly' ? '毎週' : '隔週') + ' ' +
            dows.slice().sort((a, b) => CAL_DOW_ORDER.indexOf(a) - CAL_DOW_ORDER.indexOf(b))
                .map(d => CAL_DOW[d]).join('・');
    }
    if (ev.repeat === 'monthly' && ev.monthlyMode === 'nth') {
        const base = calParse(ev.date);
        const nth = calNthIndex(base);
        return '毎月 ' + (nth < 0 ? '最終' : '第' + nth) + CAL_DOW[base.getDay()] + '曜';
    }
    return CAL_REPEATS[ev.repeat];
}

/* ---------- 予定の展開（くり返し対応） ---------- */
function calMatches(ev) {
    if (calLabelFilter.length && calLabelFilter.indexOf(ev.label) === -1) return false;
    // メンバー未指定の予定は誰の絞り込みでも表示する
    if (calMemberFilter.length && (ev.members || []).length &&
        !ev.members.some(id => calMemberFilter.indexOf(id) !== -1)) return false;
    if (calSearch) {
        const q = calSearch.toLowerCase();
        const hay = (ev.title + ' ' + (ev.note || '') + ' ' + (ev.location || '') + ' ' +
            (ev.author || '') + ' ' + calMemberNames(ev) + ' ' +
            // 練習は、ジャンルや場所でも探せるように
            (ev.dance || []).map(g => g.genre + ' ' + g.place).join(' ')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
    }
    return true;
}
function calOccurrences(fromStr, toStr, ignoreFilter) {
    calNormalizeAll();
    const list = events.concat(calExternal)
        .filter(ev => ignoreFilter || calMatches(ev));
    return expandOccurrences(list, fromStr, toStr, CAL_WEEK_START);
}
function calTimeText(ev) {
    if (ev.allDay) return '終日';
    return (ev.start || '') + (ev.end ? '<br>' + ev.end : '');
}

/* ---------- 描画：シェル ---------- */
function calMonthTitle() {
    if (calView === 'list') return { main: '予定リスト', sub: 'UPCOMING' };
    if (calView === 'week') {
        const ws = calWeekStart(calCursor);
        const we = calAdd(ws, 6);
        return {
            main: (ws.getMonth() + 1) + '/' + ws.getDate() + ' - ' + (we.getMonth() + 1) + '/' + we.getDate(),
            sub: ws.getFullYear() + ''
        };
    }
    return { main: calCursor.getFullYear() + '年' + (calCursor.getMonth() + 1) + '月', sub: '' };
}
function calRenderShell() {
    const t = calMonthTitle();
    let h = '';
    h += '<div class="cal-toolbar">';
    h += '<div class="cal-nav">';
    h += '<button data-act="prev">‹</button>';
    h += '<div class="cal-title" data-act="today">' + (t.sub ? '<small>' + esc(t.sub) + '</small>' : '') + esc(t.main) + '</div>';
    h += '<button data-act="next">›</button>';
    h += '</div>';
    h += '<div class="cal-seg">';
    ['month', 'week', 'list'].forEach(v => {
        const nm = { month: '月', week: '週', list: 'リスト' }[v];
        h += '<button class="' + (calView === v ? 'on' : '') + '" data-act="view" data-arg="' + v + '">' + nm + '</button>';
    });
    h += '</div>';
    // スマホだけに出す入口。768px以上では下のチップを直接並べます（CSS で切りかえ）
    const filters = calLabelFilter.length + calMemberFilter.length;
    h += '<button type="button" class="cal-filter-btn' + (filters ? ' on' : '') + '" id="calFilterBtn" data-act="filters" ' +
        'aria-expanded="' + calFilterOpen + '" aria-controls="calFilters" ' +
        'aria-label="絞り込み' + (filters ? '（' + filters + '件選択中）' : '') + '">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M7 12h10M10 17h4"/></svg>' +
        '<span class="tx">絞り込み</span>' + (filters ? '<span class="n">' + filters + '</span>' : '') + '</button>';
    h += '<button class="cal-today-btn" data-act="today">今日</button>';
    h += '</div>';

    if (calSearchOpen) {
        h += '<div class="cal-searchbar"><span>🔍</span>' +
            '<input id="calSearchInput" type="search" placeholder="予定を検索..." value="' + esc(calSearch) + '" data-act-input="search">' +
            '<span data-act="closesearch" style="cursor:pointer;color:#6b5d61;">✕</span></div>';
    }

    h += '<div class="cal-filters' + (calFilterOpen ? ' open' : '') + '" id="calFilters">';
    h += '<div class="cal-filters-head">ラベル</div>';
    h += '<div class="cal-chips">';
    h += '<div class="cal-chip ' + (calLabelFilter.length === 0 ? 'on' : '') + '" data-act="label" data-arg="__all">すべて</div>';
    calLabels.forEach(l => {
        const on = calLabelFilter.indexOf(l.key) !== -1;
        h += '<div class="cal-chip ' + (on ? 'on' : '') + '" data-act="label" data-arg="' + esc(l.key) + '">' +
            '<span class="dot" style="background:' + l.color + '"></span>' + esc(l.name) + '</div>';
    });
    h += '<div class="cal-chip cal-chip-edit" data-act="editlabels">⚙️ ラベル編集</div>';
    h += '</div>';

    // 誰の予定かで絞り込む
    h += '<div class="cal-filters-head">だれの予定</div>';
    h += '<div class="cal-chips cal-chips-member">';
    h += '<div class="cal-chip ' + (calMemberFilter.length === 0 ? 'on' : '') + '" data-act="member" data-arg="__all">👥 みんな</div>';
    calMembers.forEach(m => {
        const on = calMemberFilter.indexOf(m.id) !== -1;
        h += '<div class="cal-chip ' + (on ? 'on' : '') + '" data-act="member" data-arg="' + esc(m.id) + '">' +
            '<span class="cal-av" style="background:' + m.color + '">' + esc(m.emoji) + '</span>' + esc(m.name) + '</div>';
    });
    h += '<div class="cal-chip cal-chip-edit" data-act="editmembers">⚙️ メンバー</div>';
    h += '</div>';
    h += '<button type="button" class="cal-filters-close" data-act="filters">閉じる</button>';
    h += '</div>';

    h += calRenderNextBanner();
    h += '<div id="calBody"></div>';
    return h;
}
function calNextOccurrence() {
    const today = calToday();
    return calOccurrences(today, calYmd(calAdd(new Date(), 400)), true)
        .filter(o => o.eYmd >= today)
        .sort((a, b) => a.sYmd < b.sYmd ? -1 : a.sYmd > b.sYmd ? 1 : calMin(a.ev.start) - calMin(b.ev.start))[0];
}

/* ホームの「次の予定」プレビュー */
function renderHomeNext() {
    const main = document.getElementById('homeNextEvent');
    const sub = document.getElementById('homeNextEventSub');
    if (!main || !sub) return;
    const occ = calNextOccurrence();
    if (!occ) {
        main.textContent = '予定はまだありません';
        sub.textContent = 'タップして追加';
        return;
    }
    const today = calToday();
    const d = Math.max(0, calDiff(today, occ.sYmd));
    const dt = calParse(occ.sYmd);
    const when = (d === 0 ? '今日' : d === 1 ? '明日' : `あと${d}日`) +
        ` ・ ${dt.getMonth() + 1}/${dt.getDate()}(${CAL_DOW[dt.getDay()]})` +
        (occ.ev.allDay ? ' 終日' : occ.ev.start ? ' ' + occ.ev.start : '');
    main.textContent = occ.ev.title;
    sub.textContent = when + (occ.ev.location ? ' ・ ' + occ.ev.location : '');
}

function calRenderNextBanner() {
    if (calSearch) return '';
    const today = calToday();
    // すぐ上の「次の練習」の帯と同じ予定なら出さない。
    // 今日のもう終わった練習は、帯と同じく「次」に数えません
    const nextDance = danceNextDate();
    const occ = calOccurrences(today, calYmd(calAdd(new Date(), 400)))
        .filter(o => o.eYmd >= today && !(o.ev.dance && (!nextDance || o.sYmd < nextDance)))
        .sort((a, b) => a.sYmd < b.sYmd ? -1 : a.sYmd > b.sYmd ? 1 : calMin(a.ev.start) - calMin(b.ev.start))[0];
    if (!occ || occ.ev.dance) return '';
    const d = Math.max(0, calDiff(today, occ.sYmd));
    const cd = d === 0 ? 'TODAY' : d === 1 ? '明日' : d;
    const sub = d === 0 || d === 1 ? '' : '日後';
    const dt = calParse(occ.sYmd);
    const when = (dt.getMonth() + 1) + '/' + dt.getDate() + '(' + CAL_DOW[dt.getDay()] + ')' +
        (occ.ev.allDay ? ' 終日' : ' ' + (occ.ev.start || ''));
    return '<div class="cal-next" data-act="ev" data-arg="' + occ.ev.id + '" data-arg2="' + occ.sYmd + '">' +
        '<div class="cd"><b>' + cd + '</b><span>' + sub + '</span></div>' +
        '<div class="tx"><b>' + esc(occ.ev.title) + '</b><span>' + when +
        (occ.ev.location ? ' · 📍' + esc(occ.ev.location) : '') + '</span></div>' +
        '<div style="flex:0 0 auto;color:#6b5d61;">›</div></div>';
}

/* ---------- 描画：メイン ---------- */
function renderCalendar() {
    const container = document.getElementById('calendarContainer');
    if (!container) return;
    calNormalizeAll();
    document.body.dataset.calView = calView;   // ＋ボタンの出し分け（CSS）に使う
    container.innerHTML = calRenderShell();
    calRenderBody();
    calBindContainer(container);
    calScheduleReminders();
    renderHomeNext();
}
function calRenderBody() {
    const body = document.getElementById('calBody');
    if (!body) return;
    if (calView === 'month') body.innerHTML = calRenderMonth() + calRenderDayPanel();
    else if (calView === 'week') body.innerHTML = calRenderWeek();
    else body.innerHTML = calRenderList();
    if (calView === 'week') calScrollWeek();
}

/* ---------- 月ビュー ---------- */
const CAL_PHONE = window.matchMedia('(max-width: 767px)');
/** スマホで、最初の画面に5週ぶん入る段数を選ぶ（4段→最少2段）。
 *  入りきらない予定は「+n」になり、日付を押すと下の一覧で全部見られます。
 *  予定タブが隠れている間にも描くので、カレンダー自体の位置は測らず、
 *  いつも出ているヘッダーと下部タブの高さから見積もります。
 *  weekLanes は各週に必要な段数。数字は styles.css のスマホ用の値と揃えること */
function calFitLanes(weekLanes, LH) {
    if (!CAL_PHONE.matches) return 4;
    const size = sel => { const el = document.querySelector(sel); return el ? el.offsetHeight : 60; };
    const TOP = 168;    // 練習の帯・操作列2段・曜日の行
    const NEXT = document.querySelector('#calendarContainer .cal-next') ? 42 : 0;
    const WEEK = 33;    // 日付の数字と余白（予定の段を除いた1週の高さ）
    const room = window.innerHeight - size('body > header') - size('.tab-bar') - TOP - NEXT;
    for (let n = 4; n > 2; n--) {
        const need = weekLanes.slice(0, 5).reduce((sum, used) =>
            sum + WEEK + (used ? Math.min(used, n) * LH + (used > n ? 16 : 0) : 18), 0);
        if (need <= room) return n;
    }
    return 2;
}
function calLayoutLanes(items, weekStartYmd) {
    const lanes = [];
    const res = [];
    items.slice().sort(calOccSort).forEach(o => {
        const col = Math.max(0, calDiff(weekStartYmd, o.sYmd));
        const endCol = Math.min(6, calDiff(weekStartYmd, o.eYmd));
        if (endCol < 0 || col > 6) return;
        let lane = 0;
        while (lane < 40) {
            if (!lanes[lane]) lanes[lane] = [];
            const clash = lanes[lane].some(r => !(endCol < r[0] || col > r[1]));
            if (!clash) { lanes[lane].push([col, endCol]); break; }
            lane++;
        }
        res.push({ o: o, col: col, endCol: endCol, span: endCol - col + 1, lane: lane });
    });
    return res;
}
function calRenderMonth() {
    const y = calCursor.getFullYear(), m = calCursor.getMonth();
    const first = new Date(y, m, 1);
    const gridStart = calWeekStart(first);
    const last = new Date(y, m + 1, 0);
    const gridEnd = calAdd(last, 6 - calCol(last));
    const weeks = (calDiff(calYmd(gridStart), calYmd(gridEnd)) + 1) / 7;
    const occs = calOccurrences(calYmd(gridStart), calYmd(gridEnd));
    // 予定1件の高さ。以前は 17px（1行）で、マスの幅（約50px）から絵文字と
    // 色の点を引くと、名前が1〜2文字しか見えませんでした。2行まで折り返します
    const LH = 30;
    const today = calToday();

    // 1周目：各週のレーンを計算して、段数と行の高さを決める
    const laid = [];
    for (let w = 0; w < weeks; w++) {
        const ws = calAdd(gridStart, w * 7);
        const wsY = calYmd(ws);
        const weY = calYmd(calAdd(ws, 6));
        laid.push({ ws, wsY, placed: calLayoutLanes(occs.filter(o => !(o.eYmd < wsY || o.sYmd > weY)), wsY) });
    }
    const maxLanes = calFitLanes(
        laid.map(l => l.placed.reduce((a, p) => Math.max(a, p.lane + 1), 0)), LH);
    const rows = [];
    for (let w = 0; w < weeks; w++) {
        const { ws, wsY, placed } = laid[w];
        const overflowCount = [0, 0, 0, 0, 0, 0, 0];
        placed.filter(p => p.lane >= maxLanes).forEach(p => {
            for (let c = p.col; c <= p.endCol; c++) overflowCount[c]++;
        });
        const hasOverflow = overflowCount.some(n => n > 0);
        const usedLanes = Math.min(maxLanes, placed.reduce((a, p) => Math.max(a, p.lane + 1), 0));
        rows.push({ ws, wsY, placed, overflowCount, hasOverflow, usedLanes });
        // 以前はここで全週の最大をとり、それを全部の週に当てていました。
        // 1週でも予定が重なると、空の週まで同じ高さになります。
        // 週ごとに必要なぶんだけにします。
        // 予定が無い週も、指で押せるだけの高さは残します
        rows[rows.length - 1].h = usedLanes
            ? usedLanes * LH + (hasOverflow ? 16 : 0)
            : 18;
    }

    let h = '<div class="cal-dow">';
    CAL_DOW_ORDER.forEach(dw => {
        h += '<div class="' + (dw === 0 ? 'sun' : dw === 6 ? 'sat' : '') + '">' + CAL_DOW[dw] + '</div>';
    });
    // cal-month-2l は「予定を2行・28px間隔で並べた」目印。CSS はこれがあるときだけ
    // 2行にします（JS と CSS のどちらかが古いまま残っても、重ならないように）
    h += '</div><div class="cal-month cal-month-2l" id="calMonthGrid">';

    for (let w = 0; w < weeks; w++) {
        const r = rows[w];
        const ws = r.ws;
        const placed = r.placed;

        h += '<div class="cal-week"><div class="cal-week-nums">';
        for (let i = 0; i < 7; i++) {
            const d = calAdd(ws, i);
            const ds = calYmd(d);
            const hol = calHolidayName(ds);
            const cls = ['cal-daycell'];
            if (d.getDay() === 0) cls.push('sun');
            if (d.getDay() === 6) cls.push('sat');
            if (hol) cls.push('hol');
            if (d.getMonth() !== m) cls.push('out');
            if (ds === today) cls.push('today');
            if (ds === selectedDate) cls.push('sel');
            h += '<div class="' + cls.join(' ') + '" data-act="day" data-arg="' + ds + '">' +
                '<div class="cal-daynum">' + d.getDate() + '</div>' +
                (hol ? '<div class="cal-holname">' + esc(hol) + '</div>' : '') +
                '</div>';
        }
        h += '</div>';

        const vis = placed.filter(p => p.lane < maxLanes);
        const overflowCount = r.overflowCount;
        const usedLanes = r.usedLanes;

        h += '<div class="cal-lanes" style="height:' + r.h + 'px">';

        // 日付の数字の行しか押せないと、マスの下半分を触っても反応せず
        // 押しづらい。チップの後ろに、日付を選ぶための受け皿を敷きます。
        // チップはこの後に置くので、チップの上をタップしたときは
        // そちらが優先されます。
        h += '<div class="cal-taps">';
        for (let i = 0; i < 7; i++) {
            const td = calYmd(calAdd(ws, i));
            h += '<div class="cal-tap' + (td === selectedDate ? ' sel' : '') +
                '" data-act="day" data-arg="' + td + '"></div>';
        }
        h += '</div>';
        vis.forEach(p => {
            const ev = p.o.ev;
            const c = calColor(ev);
            const multi = p.o.sYmd !== p.o.eYmd;
            const timedStyle = (!ev.allDay && !multi);
            const left = (p.col / 7 * 100).toFixed(4);
            const width = (p.span / 7 * 100).toFixed(4);
            // 誰の予定かを絵文字で先頭に出す
            const who = (ev.members || []).map(id => {
                const mb = calMember(id); return mb ? mb.emoji : '';
            }).join('').slice(0, 4);
            // 色の点は、左の縁と同じ色なので出しません（そのぶん名前に回す）
            // 誰の予定かは名前の後ろに。先に置くと、絵文字だけで幅が埋まって
            // 名前が読めませんでした。2行に収まらないときは名前を優先します
            const label = esc(ev.title) + (who ? '<span class="cal-chip-who">' + who + '</span>' : '');
            h += '<div class="cal-chipev ' + (timedStyle ? 'timed' : '') +
                '" style="left:calc(' + left + '% + 1px);width:calc(' + width + '% - 2px);top:' + (p.lane * LH) + 'px;background:' + calTint(c, .22) + ';border-left:3px solid ' + c + '"' +
                '>' + label + '</div>';
        });
        if (r.hasOverflow) {
            for (let c = 0; c < 7; c++) {
                if (!overflowCount[c]) continue;
                h += '<div class="cal-more" style="left:' + (c / 7 * 100).toFixed(4) + '%;width:' + (100 / 7).toFixed(4) + '%;top:' + (usedLanes * LH) + 'px"' +
                    ' data-act="day" data-arg="' + calYmd(calAdd(ws, c)) + '">+' + overflowCount[c] + '</div>';
            }
        }
        h += '</div></div>';
    }
    h += '</div>';
    return h;
}

/* ---------- 選択日パネル ---------- */
function calRenderDayPanel() {
    const ds = selectedDate || calToday();
    const occs = calOccurrences(ds, ds).sort(calOccSort);
    const d = calParse(ds);
    const hol = calHolidayName(ds);
    const diff = calDiff(calToday(), ds);
    const cdText = diff === 0 ? '今日' : diff > 0 ? 'あと' + diff + '日' : Math.abs(diff) + '日前';

    let h = '<div class="cal-daypanel"><div class="cal-daypanel-head">';
    h += '<b>' + (d.getMonth() + 1) + '月' + d.getDate() + '日 (' + CAL_DOW[d.getDay()] + ')' +
        (hol ? ' · ' + esc(hol) : '') + '</b>';
    h += '<span>' + cdText + ' · ' + occs.length + '件</span>';
    h += '</div>';
    if (!occs.length) {
        h += '<div class="cal-empty">予定はまだないよ 🌸<br>' +
            '<button class="cal-quick-add" data-act="add" data-arg="' + ds + '" ' +
            'style="margin-top:10px;border:none;background:#c2185b;color:#fff;font-weight:700;font-size:12px;padding:8px 18px;border-radius:999px;cursor:pointer;">＋ 予定を追加</button></div>';
    } else {
        occs.forEach(o => { h += calEventRow(o); });
        h += '<button data-act="add" data-arg="' + ds + '" style="width:100%;border:1px dashed #ffc9d4;background:#fff;color:#d81b60;font-weight:700;font-size:12px;padding:10px;border-radius:14px;cursor:pointer;">＋ この日に追加</button>';
    }
    h += '</div>';
    return h;
}
function calEventRow(o) {
    const ev = o.ev;
    const multi = o.sYmd !== o.eYmd;
    let time;
    if (multi) {
        const s = calParse(o.sYmd), e = calParse(o.eYmd);
        time = (s.getMonth() + 1) + '/' + s.getDate() + '<br>↓<br>' + (e.getMonth() + 1) + '/' + e.getDate();
    } else time = calTimeText(ev);
    const meta = [];
    if (ev.location) meta.push('📍' + esc(ev.location));
    if (ev.repeat !== 'none') meta.push('🔁' + esc(calRepeatText(ev)));
    if (ev.photos && ev.photos.length) meta.push('📷' + ev.photos.length);
    if (ev.comments.length) meta.push('💬' + ev.comments.length);
    if (ev.reminder) meta.push('🔔' + CAL_REMINDERS[ev.reminder]);
    if (ev.dance) meta.push('💃' + ev.dance.length + 'ジャンル');
    const avatars = calMemberAvatars(ev);
    const strip = (ev.photos && ev.photos.length)
        ? '<div class="cal-ev-photos">' + ev.photos.slice(0, 4).map(p =>
            '<img loading="lazy" decoding="async" src="' + esc(calPhotoThumb(p)) + '" alt="">').join('') + '</div>'
        : '';
    return '<div class="cal-ev" data-act="ev" data-arg="' + ev.id + '" data-arg2="' + o.sYmd + '">' +
        '<div class="bar" style="background:' + calColor(ev) + '"></div>' +
        '<div class="time">' + time + '</div>' +
        '<div class="body"><b>' + esc(ev.title) +
        (avatars ? '<span class="cal-avs">' + avatars + '</span>' : '') + '</b>' + strip +
        (ev.note ? '<div style="font-size:11px;color:#6b5d61;margin-top:2px;white-space:pre-wrap;">' + esc(ev.note.slice(0, 60)) + (ev.note.length > 60 ? '…' : '') + '</div>' : '') +
        (meta.length ? '<div class="meta"><span>' + meta.join('</span><span>') + '</span></div>' : '') +
        '</div></div>';
}

/* ---------- 週ビュー ---------- */
function calRenderWeek() {
    const ws = calWeekStart(calCursor);
    const wsY = calYmd(ws), weY = calYmd(calAdd(ws, 6));
    const today = calToday();
    const occs = calOccurrences(wsY, weY);
    const HH = 44;

    let h = '<div class="cal-wk-head"><div></div>';
    for (let i = 0; i < 7; i++) {
        const d = calAdd(ws, i), ds = calYmd(d);
        const cls = ['h'];
        if (d.getDay() === 0) cls.push('sun');
        if (d.getDay() === 6) cls.push('sat');
        if (calHolidayName(ds)) cls.push('hol');
        if (ds === today) cls.push('today');
        h += '<div class="' + cls.join(' ') + '" data-act="dayjump" data-arg="' + ds + '">' +
            '<small>' + CAL_DOW[d.getDay()] + '</small><b>' + d.getDate() + '</b></div>';
    }
    h += '</div>';

    // 終日 / 複数日
    const allday = occs.filter(o => o.ev.allDay || o.sYmd !== o.eYmd);
    const placed = calLayoutLanes(allday, wsY);
    const lanes = placed.reduce((a, p) => Math.max(a, p.lane + 1), 0);
    h += '<div class="cal-wk-allday"><div class="lbl">終日</div>' +
        '<div class="cal-lanes" style="height:' + Math.max(16, lanes * 17 + 3) + 'px">';
    placed.forEach(p => {
        const ev = p.o.ev;
        h += '<div class="cal-chipev" style="left:calc(' +
            (p.col / 7 * 100).toFixed(4) + '% + 1px);width:calc(' + (p.span / 7 * 100).toFixed(4) + '% - 2px);top:' +
            (p.lane * 17 + 2) + 'px;background:' + calTint(calColor(ev), .22) + ';border-left:3px solid ' + calColor(ev) + '" data-act="ev" data-arg="' + ev.id +
            '" data-arg2="' + p.o.sYmd + '">' + esc(ev.title) + '</div>';
    });
    h += '</div></div>';

    // 時間グリッド
    h += '<div class="cal-wk-scroll" id="calWkScroll"><div class="cal-wk-hours">';
    for (let hr = 0; hr < 24; hr++) h += '<div class="hr">' + hr + ':00</div>';
    h += '</div><div class="cal-wk-cols" style="height:' + (24 * HH) + 'px">';

    for (let i = 0; i < 7; i++) {
        const ds = calYmd(calAdd(ws, i));
        const timed = occs.filter(o => !o.ev.allDay && o.sYmd === o.eYmd && o.sYmd === ds)
            .sort((a, b) => calMin(a.ev.start) - calMin(b.ev.start));
        // 重なりを列分割
        const clusters = [];
        timed.forEach(o => {
            const s = calMin(o.ev.start);
            const rawE = o.ev.end ? calMin(o.ev.end) : s + 60;
            const e = Math.max(s + 30, rawE);
            const last = clusters[clusters.length - 1];
            if (last && last.end > s) { last.items.push({ o, s, e }); last.end = Math.max(last.end, e); }
            else clusters.push({ end: e, items: [{ o, s, e }] });
        });
        h += '<div class="cal-wk-col" data-act="dayjump" data-arg="' + ds + '">';
        clusters.forEach(cl => {
            const n = cl.items.length;
            cl.items.forEach((it, idx) => {
                const top = it.s / 60 * HH;
                const height = Math.max(16, (it.e - it.s) / 60 * HH - 2);
                const w = 100 / n;
                h += '<div class="cal-wk-ev" style="top:' + top.toFixed(1) +
                    'px;height:' + height.toFixed(1) + 'px;left:calc(' + (idx * w).toFixed(2) + '% + 1px);width:calc(' + w.toFixed(2) +
                    '% - 2px);background:' + calTint(calColor(it.o.ev), .22) + ';border-left:3px solid ' + calColor(it.o.ev) + '" data-act="ev" data-arg="' + it.o.ev.id + '" data-arg2="' + ds + '">' +
                    '<b>' + esc(it.o.ev.start) + '</b>' + esc(it.o.ev.title) + '</div>';
            });
        });
        if (ds === today) {
            const now = new Date();
            const top = (now.getHours() * 60 + now.getMinutes()) / 60 * HH;
            h += '<div class="cal-now-line" style="top:' + top.toFixed(1) + 'px"></div>';
        }
        h += '</div>';
    }
    h += '</div></div>';
    return h;
}
function calScrollWeek() {
    const el = document.getElementById('calWkScroll');
    if (!el) return;
    const now = new Date();
    const target = calView === 'week' ? Math.max(0, (now.getHours() - 2) * 44) : 7 * 44;
    el.scrollTop = target;
}

/* ---------- リストビュー ---------- */
/* ---------- リストビュー ----------
   以前は1年先まで（検索時は前後1年）を一度に展開していました。
   週3回のくり返しが1件あるだけで156件になり、予定4件のときに
   高さ 20,538px・DOM 3,059要素・描画 514ms でした。
   ここでは3か月ぶんだけ出し、「もっと見る」で延ばします。
   ---------------------------------------------------------- */
// 日数だけで区切ると、くり返しの多さ次第で件数が読めません。
// 展開する範囲（日数）と、実際に出す件数の両方で抑えます。
const CAL_LIST_STEP_DAYS = 90;
const CAL_LIST_STEP_ROWS = 50;
let calListDays = CAL_LIST_STEP_DAYS;
let calListRows = CAL_LIST_STEP_ROWS;

function calResetList() {
    calListDays = CAL_LIST_STEP_DAYS;
    calListRows = CAL_LIST_STEP_ROWS;
}

function calRenderList() {
    const from = calSearch ? calYmd(calAdd(new Date(), -365)) : calToday();
    const to = calYmd(calAdd(new Date(), calListDays));
    const all = calOccurrences(from, to).sort((a, b) =>
        a.sYmd < b.sYmd ? -1 : a.sYmd > b.sYmd ? 1 : calMin(a.ev.start) - calMin(b.ev.start));

    if (!all.length) {
        // まだ先に予定があるかもしれないので、そのときは延ばせるようにする
        const more = calListDays < 365
            ? '<button class="cal-list-more" data-act="listmore">もっと先まで見る</button>'
            : '';
        return '<div class="cal-empty">' +
            (calSearch ? '見つからなかったよ 🔍' : 'これからの予定はまだないよ 🌸') + '</div>' + more;
    }

    const occs = all.slice(0, calListRows);
    const byDate = {};
    occs.forEach(o => { (byDate[o.sYmd] = byDate[o.sYmd] || []).push(o); });
    const today = calToday();
    let h = '', lastMonth = '';

    Object.keys(byDate).sort().forEach(ds => {
        const mon = ds.slice(0, 7);
        if (mon !== lastMonth) {
            lastMonth = mon;
            h += '<div class="cal-mon-sep">' + ds.slice(0, 4) + '年 ' + (+ds.slice(5, 7)) + '月</div>';
        }
        const d = calParse(ds);
        const cls = ['cal-list-date'];
        if (d.getDay() === 0) cls.push('sun');
        if (d.getDay() === 6) cls.push('sat');
        if (calHolidayName(ds)) cls.push('hol');
        if (ds === today) cls.push('today');
        h += '<div class="cal-list-day"><div class="' + cls.join(' ') + '">' +
            '<b>' + d.getDate() + '</b><small>' + CAL_DOW[d.getDay()] + '</small></div>' +
            '<div class="cal-list-items">';
        byDate[ds].sort(calOccSort).forEach(o => { h += calEventRow(o); });
        h += '</div></div>';
    });

    // まだ先があるか、件数で打ち切ったなら、続きを見られるようにする
    const more = all.length > occs.length || calListDays < 365;
    if (more) {
        h += '<button class="cal-list-more" data-act="listmore">' +
            'もっと見る（いま' + occs.length + '件）</button>';
    } else {
        h += '<div class="cal-list-note">これで全部です（' + occs.length + '件）</div>';
    }
    return h;
}

/* ---------- 操作 ---------- */
function calHandleAct(t) {
    const act = t.dataset.act, arg = t.dataset.arg, arg2 = t.dataset.arg2;
    if (act === 'prev') calStep(-1);
    else if (act === 'next') calStep(1);
    else if (act === 'today') calGoToday();
    else if (act === 'listmore') calListMore();
    else if (act === 'view') calSetView(arg);
    else if (act === 'label') calToggleLabel(arg);
    else if (act === 'filters') calToggleFilters();
    else if (act === 'closesearch') { calSearchOpen = false; calSearch = ''; renderCalendar(); }
    else if (act === 'editlabels') openLabelModal();
    else if (act === 'editmembers') openMemberModal();
    else if (act === 'member') calToggleMemberFilter(arg);
    // 日付をタップしたら、下の予定一覧を切りかえるだけにします。
    // 毎回シートがせり上がると、見たいだけのときに邪魔になるためです。
    // （週ビューの dayjump は下にパネルが無いので、そちらはシートのまま）
    else if (act === 'day') { selectedDate = arg; renderCalendar(); }
    else if (act === 'dayjump') { calCursor = calParse(arg); renderCalendar(); openDaySheet(arg); }
    else if (act === 'add') openEventModal(arg);
    else if (act === 'ev') openEventDetail(arg, arg2);
    else if (act === 'picklabel') { calFormLabelByHand = true; calPickLabel(arg); }
    else if (act === 'picktitle') calPickTitle(Number(arg));
    else if (act === 'formmember') calToggleFormMember(arg);
    else if (act === 'formdow') calToggleFormDow(Number(arg));
    else if (act === 'backtoday') calBackToDay();
    else if (act === 'editev') editEvent(arg);
    else if (act === 'delev') deleteEvent(arg, arg2);
    else if (act === 'evphoto') calOpenEventPhoto(Number(arg));
    else if (act === 'addcomment') calAddComment();
    else if (act === 'daystep') calDayStep(Number(arg));
    else if (act === 'addon') { closeCalSheet(); openEventModal(arg); }
    else if (act === 'mpalette') calToggleMemberPalette(Number(arg));
    else if (act === 'setme') { calSetMyMember(arg); calRenderMemberEditor(); }
    else if (act === 'delmember') calDeleteMember(Number(arg));
    else if (act === 'mcolor') calPickMemberColor(Number(arg), arg2);
    else if (act === 'memoji') calPickMemberEmoji(Number(arg), arg2);
    else if (act === 'lpalette') calToggleLabelPalette(Number(arg));
    else if (act === 'dellabel') calDeleteLabel(Number(arg));
    else if (act === 'lcolor') calPickLabelColor(Number(arg), arg2);
}
// ボトムシート内の予定もタップできるようにする
function calBindSheet() {
    const sheet = document.getElementById('calSheetBody');
    if (!sheet || sheet._calBound) return;
    sheet._calBound = true;
}
function calBindContainer(container) {
    if (container._calBound) return;
    container._calBound = true;
    // スワイプで月/週めくり。
    // カレンダーの升目の上で始めたときだけ効かせる。
    // ラベルやメンバーの行は横スクロールしたいので、めくりの対象にしない。
    const SWIPE_ZONE = '.cal-month, .cal-wk-head, .cal-wk-allday, .cal-wk-cols';
    let sx = 0, sy = 0, swiping = false;
    container.addEventListener('touchstart', e => {
        swiping = calView !== 'list' &&
            e.touches.length === 1 &&
            !!e.target.closest(SWIPE_ZONE);
        if (!swiping) return;
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
    }, { passive: true });
    container.addEventListener('touchmove', e => {
        // 2本指になったらピンチなので、めくりは取り消す
        if (e.touches.length > 1) swiping = false;
    }, { passive: true });
    container.addEventListener('touchend', e => {
        if (!swiping) return;
        swiping = false;
        const dx = e.changedTouches[0].clientX - sx;
        const dy = e.changedTouches[0].clientY - sy;
        if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.8) calStep(dx < 0 ? 1 : -1);
    }, { passive: true });
}
function calStep(n) {
    if (calView === 'week') calCursor = calAdd(calCursor, 7 * n);
    else if (calView === 'list') calCursor = calAdd(calCursor, 30 * n);
    else calCursor = new Date(calCursor.getFullYear(), calCursor.getMonth() + n, 1);
    renderCalendar();
}
function calGoToday() {
    calCursor = new Date();
    selectedDate = calToday();
    renderCalendar();
}
function calSetView(v) { calResetList(); calView = v; renderCalendar(); }
function calListMore() {
    calListRows += CAL_LIST_STEP_ROWS;
    calListDays = Math.min(365, calListDays + CAL_LIST_STEP_DAYS);
    renderCalendar();
}
/** 絞り込みパネルの開け閉め。中身は変わらないので描き直さず、
 *  フォーカスはボタンに残します */
function calToggleFilters() {
    calFilterOpen = !calFilterOpen;
    const panel = document.getElementById('calFilters');
    const btn = document.getElementById('calFilterBtn');
    if (panel) panel.classList.toggle('open', calFilterOpen);
    if (!btn) return;
    btn.setAttribute('aria-expanded', String(calFilterOpen));
    if (!calFilterOpen) btn.focus({ preventScroll: true });
}
function calToggleMemberFilter(id) {
    if (id === '__all') calMemberFilter = [];
    else {
        const i = calMemberFilter.indexOf(id);
        if (i === -1) calMemberFilter.push(id); else calMemberFilter.splice(i, 1);
    }
    renderCalendar();
}
function calToggleLabel(k) {
    if (k === '__all') calLabelFilter = [];
    else {
        const i = calLabelFilter.indexOf(k);
        if (i === -1) calLabelFilter.push(k); else calLabelFilter.splice(i, 1);
    }
    renderCalendar();
}
let calSearchTimer = null;
function calOnSearch(v) {
    calResetList();
    calSearch = v;
    clearTimeout(calSearchTimer);
    calSearchTimer = setTimeout(calRenderBody, 180);
}
function toggleCalSearch() {
    calSearchOpen = !calSearchOpen;
    if (!calSearchOpen) calSearch = '';
    renderCalendar();
    if (calSearchOpen) {
        const i = document.getElementById('calSearchInput');
        if (i) i.focus();
    }
}
// 旧API互換
function prevMonth() { calStep(-1); }
function nextMonth() { calStep(1); }
function onDateClick(ds) { selectedDate = ds; renderCalendar(); }

/* ---------- 予定フォーム ---------- */
let calFormLabel = 'rose';
let calFormLabelByHand = false;   // ラベルを手で選んだか（選んだあとは候補で変えない）
function calFillLabelSwatches() {
    const box = document.getElementById('eventLabelBox');
    if (!box) return;
    if (!calLabels.some(l => l.key === calFormLabel)) {
        calFormLabel = calLabels[0].key;
        calFormLabelByHand = false;   // 選んだラベルが消されたので、選び直し
    }
    box.innerHTML = calLabels.map(l =>
        '<div class="sw ' + (l.key === calFormLabel ? 'on' : '') + '" title="' + esc(l.name) +
        '" style="background:' + l.color + '" data-act="picklabel" data-arg="' + esc(l.key) + '"></div>'
    ).join('') +
        '<div class="sw sw-edit" title="ラベルを編集" data-act="editlabels">⚙️</div>';
    const nm = document.getElementById('eventLabelName');
    if (nm) nm.textContent = calLabel(calFormLabel).name;
}
function calPickLabel(k) { calFormLabel = k; calFillLabelSwatches(); }

/* 予定名の候補（新しく追加するときだけ出す） */
let calSuggestList = [];
let calSuggestHtml = '';
let calSuggestPlace = '';   // 候補から自動で入れた場所
function calFillTitleSuggest() {
    const box = document.getElementById('eventTitleSuggest');
    if (!box) return;
    const typed = document.getElementById('eventTitleInput').value;
    calSuggestList = editingEventId ? [] : suggestTitles(events, typed);
    const h = calSuggestList.map((s, i) =>
        '<button type="button" class="cal-suggest-chip" data-act="picktitle" data-arg="' + i + '">' +
        '<span class="dot" style="background:' + calLabel(s.last.label).color + '"></span>' +
        '<span class="tx">' + esc(s.title) + '</span></button>').join('');
    // 中身が同じなら作り直さない（日本語入力の確定がタップと重なっても、押したチップが消えないように）
    if (h !== calSuggestHtml) {
        calSuggestHtml = h;
        box.innerHTML = h;
        box.scrollLeft = 0;
    }
    box.hidden = !calSuggestList.length;
    calMarkTitleSuggest();
}
/** いま入っている予定名のチップに印を付ける */
function calMarkTitleSuggest() {
    const key = titleKey(document.getElementById('eventTitleInput').value);
    document.querySelectorAll('#eventTitleSuggest .cal-suggest-chip').forEach((el, i) => {
        const on = !!calSuggestList[i] && titleKey(calSuggestList[i].title) === key;
        el.classList.toggle('on', on);
        el.setAttribute('aria-pressed', String(on));
    });
}
function calPickTitle(i) {
    const s = calSuggestList[i];
    if (!s) return;
    const input = document.getElementById('eventTitleInput');
    input.blur();   // 変換中の文字を確定させ、キーボードも閉じる
    input.value = s.title;
    // 手で選んだラベルは変えない。消されたラベルのときも、いまの選択のままにする
    if (!calFormLabelByHand && calLabels.some(l => l.key === s.last.label)) calPickLabel(s.last.label);
    // 場所は空のときだけ。前の候補が入れたままの場所は、選び直しなら入れかえる
    const place = document.getElementById('eventLocationInput');
    if (!place.value.trim() || place.value === calSuggestPlace) {
        calSuggestPlace = String(s.last.location || '');
        place.value = calSuggestPlace;
    }
    // 候補の並びはそのまま残す（押しまちがえても、すぐ隣を選び直せるように）
    calMarkTitleSuggest();
}

/* 誰の予定か（複数選べる） */
let calFormMembers = [];
function calFillMemberPicker() {
    const box = document.getElementById('eventMemberBox');
    if (!box) return;
    calEnsureMembers();
    box.innerHTML = calMembers.map(m => {
        const on = calFormMembers.indexOf(m.id) !== -1;
        return '<div class="cal-mpick' + (on ? ' on' : '') + '" style="' +
            (on ? 'background:' + m.color + ';border-color:' + m.color + ';color:' + calInkOn(m.color) : 'border-color:' + m.color + '55') +
            '" data-act="formmember" data-arg="' + esc(m.id) + '">' +
            '<span class="cal-av" style="background:' + m.color + '">' + esc(m.emoji) + '</span>' +
            esc(m.name) + '</div>';
    }).join('') +
        '<div class="cal-mpick edit" data-act="editmembers">⚙️ 編集</div>';
}
function calToggleFormMember(id) {
    const i = calFormMembers.indexOf(id);
    if (i === -1) calFormMembers.push(id); else calFormMembers.splice(i, 1);
    calFillMemberPicker();
}

/* くり返しの詳細（曜日えらび・毎月のしかた・終了日） */
let calFormDows = [];
function calFillRepeatOptions() {
    const rep = document.getElementById('eventRepeat').value;
    const wrap = document.getElementById('eventRepeatDetail');
    const dowBox = document.getElementById('eventDowBox');
    const monthlyBox = document.getElementById('eventMonthlyBox');
    const untilBox = document.getElementById('eventUntilBox');
    if (!wrap) return;

    wrap.style.display = rep === 'none' ? 'none' : 'block';
    dowBox.style.display = (rep === 'weekly' || rep === 'biweekly') ? 'block' : 'none';
    monthlyBox.style.display = rep === 'monthly' ? 'block' : 'none';
    untilBox.style.display = rep === 'none' ? 'none' : 'block';

    if (rep === 'weekly' || rep === 'biweekly') {
        if (!calFormDows.length) {
            const d = document.getElementById('eventDateInput').value;
            if (d) calFormDows = [calParse(d).getDay()];
        }
        document.getElementById('eventDows').innerHTML = CAL_DOW_ORDER.map(dw =>
            '<div class="cal-dowpick' + (calFormDows.indexOf(dw) !== -1 ? ' on' : '') +
            (dw === 0 ? ' sun' : dw === 6 ? ' sat' : '') +
            '" data-act="formdow" data-arg="' + dw + '">' + CAL_DOW[dw] + '</div>').join('');
    }
    if (rep === 'monthly') {
        const d = document.getElementById('eventDateInput').value;
        const base = calParse(d || calToday());
        const nth = calNthIndex(base);
        document.getElementById('eventMonthlyNthLabel').textContent =
            (nth < 0 ? '最終' : '第' + nth) + CAL_DOW[base.getDay()] + '曜日';
        document.getElementById('eventMonthlyDateLabel').textContent = base.getDate() + '日';
    }
}
function calToggleFormDow(i) {
    const k = calFormDows.indexOf(i);
    if (k === -1) calFormDows.push(i);
    else if (calFormDows.length > 1) calFormDows.splice(k, 1);
    calFillRepeatOptions();
}
function calToggleAllDay() {
    const on = document.getElementById('eventAllDay').checked;
    document.getElementById('eventTimeRow').style.display = on ? 'none' : 'flex';
}
function calQuickDate(kind) {
    const el = document.getElementById('eventDateInput');
    const base = new Date();
    let d = base;
    if (kind === 'tomorrow') d = calAdd(base, 1);
    if (kind === 'weekend') { const off = (6 - base.getDay() + 7) % 7 || 7; d = calAdd(base, off); }
    if (kind === 'nextweek') d = calAdd(base, 7);
    el.value = calYmd(d);
    const e2 = document.getElementById('eventEndDateInput');
    if (!e2.value || e2.value < el.value) e2.value = el.value;
}
function openEventModal(dateStr) {
    editingEventId = null;
    editingEventIndex = null;
    const d = dateStr || selectedDate || calToday();
    document.getElementById('eventModalTitle').textContent = '予定を追加';
    document.getElementById('eventDateInput').value = d;
    document.getElementById('eventEndDateInput').value = d;
    document.getElementById('eventTitleInput').value = '';
    document.getElementById('eventNoteInput').value = '';
    document.getElementById('eventLocationInput').value = '';
    document.getElementById('eventAllDay').checked = true;
    document.getElementById('eventStartTime').value = '19:00';
    document.getElementById('eventEndTime').value = '21:00';
    document.getElementById('eventRepeat').value = 'none';
    document.getElementById('eventReminder').value = '0';
    document.getElementById('eventUntil').value = '';
    document.getElementById('eventMonthlyMode').value = 'date';
    calFormLabel = calLabels[0].key;
    calFormLabelByHand = false;
    calFormMembers = [calMyMemberId()];   // 自分を初期選択
    calFormDows = [calParse(d).getDay()];
    calSuggestPlace = '';
    calFillTitleSuggest();
    calFillLabelSwatches();
    calFillMemberPicker();
    calFillRepeatOptions();
    calToggleAllDay();
    document.getElementById('eventDeleteBtn').style.display = 'none';
    document.getElementById('eventModal').classList.add('active');
}
function editEvent(idOrIdx) {
    const ev = typeof idOrIdx === 'number' ? events[idOrIdx] : events.find(x => x.id === idOrIdx);
    if (!ev) return;
    calNormalize(ev);
    editingEventId = ev.id;
    document.getElementById('eventModalTitle').textContent = '予定を編集 ✏️';
    document.getElementById('eventDateInput').value = ev.date;
    document.getElementById('eventEndDateInput').value = ev.endDate;
    document.getElementById('eventTitleInput').value = ev.title || '';
    document.getElementById('eventNoteInput').value = ev.note || '';
    document.getElementById('eventLocationInput').value = ev.location || '';
    document.getElementById('eventAllDay').checked = !!ev.allDay;
    document.getElementById('eventStartTime').value = ev.start || '19:00';
    document.getElementById('eventEndTime').value = ev.end || '21:00';
    document.getElementById('eventRepeat').value = ev.repeat;
    document.getElementById('eventReminder').value = String(ev.reminder || 0);
    document.getElementById('eventUntil').value = ev.repeatUntil || '';
    document.getElementById('eventMonthlyMode').value = ev.monthlyMode || 'date';
    calFormLabel = ev.label;
    calFormMembers = (ev.members || []).slice();
    calFormDows = (ev.repeatDows && ev.repeatDows.length)
        ? ev.repeatDows.slice() : [calParse(ev.date).getDay()];
    calFillTitleSuggest();   // 編集のときは隠れる
    calFillLabelSwatches();
    calFillMemberPicker();
    calFillRepeatOptions();
    calToggleAllDay();
    document.getElementById('eventDeleteBtn').style.display = 'block';
    closeCalSheet();
    document.getElementById('eventModal').classList.add('active');
}
function closeEventModal() {
    document.getElementById('eventModal').classList.remove('active');
    editingEventId = null;
    editingEventIndex = null;
}
async function saveEvent() {
    const date = document.getElementById('eventDateInput').value;
    let endDate = document.getElementById('eventEndDateInput').value || date;
    const title = document.getElementById('eventTitleInput').value.trim();
    const note = document.getElementById('eventNoteInput').value;
    const location = document.getElementById('eventLocationInput').value.trim();
    const allDay = document.getElementById('eventAllDay').checked;
    const start = document.getElementById('eventStartTime').value;
    const end = document.getElementById('eventEndTime').value;
    const repeat = document.getElementById('eventRepeat').value;
    const reminder = parseInt(document.getElementById('eventReminder').value, 10) || 0;
    const repeatUntil = document.getElementById('eventUntil').value || '';
    const monthlyMode = document.getElementById('eventMonthlyMode').value === 'nth' ? 'nth' : 'date';
    const repeatDows = (repeat === 'weekly' || repeat === 'biweekly')
        ? calFormDows.slice().sort((a, b) => a - b) : [];
    const members = calFormMembers.slice();

    if (!date || !title) { showToast('日付とタイトルを入れてね'); return; }
    if (endDate < date) endDate = date;
    // 時刻だけで比べるのは同じ日のときだけ（22:00〜翌02:00 を保存できるように）
    if (!allDay && end && start && endDate === date && end < start) { showToast('終了時刻が開始より前になっています'); return; }

    const saveBtn = document.querySelector('#eventModal .btn-save');
    saveBtn.textContent = '保存中…';
    saveBtn.disabled = true;
    try {
        if (editingEventId) {
            const ev = events.find(x => x.id === editingEventId);
            if (!ev) {
                // 開いているあいだに相手が消していた。入力は残し、新しい予定として保存できるようにする
                editingEventId = null;
                document.getElementById('eventModalTitle').textContent = '予定を追加';
                document.getElementById('eventDeleteBtn').style.display = 'none';
                showToast('この予定は削除されていました。残したいときは、もう一度「保存」を押すと新しい予定として保存します', 7000);
                return;
            }
            Object.assign(ev, {
                date, endDate, title, note, location, allDay,
                start: allDay ? '' : start, end: allDay ? '' : end,
                repeat, reminder, label: calFormLabel,
                repeatDows, monthlyMode, repeatUntil, members,
                updatedBy: calMe(), updatedAt: new Date().toISOString()
            });
        } else {
            const ev = calNormalize({
                date, endDate, title, note, location, allDay,
                start: allDay ? '' : start, end: allDay ? '' : end,
                repeat, reminder, label: calFormLabel,
                repeatDows, monthlyMode, repeatUntil, members,
                author: calMe(), createdAt: new Date().toISOString(),
                photos: [], comments: [], exdates: []
            });
            events.push(ev);
            // 失敗してもう一度「保存」を押したとき、二重に増やさない
            editingEventId = ev.id;
        }
        const id = editingEventId;
        selectedDate = date;
        calCursor = calParse(date);
        const ok = await calPersist(id);
        renderCalendar();
        if (!ok) {
            showToast('まだ保存できていません。もう一度「保存」を押してね（閉じても、つながったときに送り直します）', 6000);
            return;
        }
        // 待っている間に別の予定を開いていたら、そちらは閉じない
        if (editingEventId === id) closeEventModal();
        if (reminder) calAskNotifyPermission();
    } finally {
        saveBtn.innerText = '保存';
        saveBtn.disabled = false;
    }
}
async function deleteEvent(idOrIdx, dateStr) {
    const first = typeof idOrIdx === 'number' ? events[idOrIdx] : events.find(x => x.id === idOrIdx);
    if (!first) return;
    // 確認を待っている間に、相手の更新が届くと events の中身が新しい
    // オブジェクトに入れかわります。古いほうを触ると削除が保存されないので、
    // 待ったあとは id で取り直します
    const id = first.id;
    const gone = () => { closeCalSheet(); closeEventModal(); renderCalendar(); };
    if (first.repeat !== 'none' && dateStr) {
        const onlyThis = await confirmDialog('くり返しの予定です。この日だけ削除しますか？', { okText: 'この日だけ', cancelText: 'すべて対象', danger: false });
        if (onlyThis) {
            const cur = events.find(x => x.id === id);
            if (!cur) return gone();   // その間に消されていた
            if (cur.exdates.indexOf(dateStr) === -1) cur.exdates.push(dateStr);
            await calPersist();
            closeCalSheet();
            renderCalendar();
            return;
        }
        if (!await confirmDialog('すべてのくり返しを削除しますか？')) return;
    } else if (!await confirmDialog('この予定を削除しますか？')) return;
    const ev = events.find(x => x.id === id);
    if (!ev) return gone();
    events.splice(events.indexOf(ev), 1);
    const ok = await calPersist(id);
    closeCalSheet();
    closeEventModal();
    renderCalendar();
    if (!ok) {
        showToast('削除をまだ送れていません。つながったときに送り直します', 5000);
        return;
    }
    // ギャラリーにも他の予定にも無い写真は、ファイルごと片づける
    await calCleanPhotoFiles(ev.photos || []);
}
function deleteEventFromForm() {
    if (editingEventId) deleteEvent(editingEventId, null);
}

/* ---------- ボトムシート（日別 / 予定詳細） ---------- */
function calOpenSheet() {
    calRenderSheet();
    calBindSheet();
    document.getElementById('calSheet').classList.add('active');
    document.getElementById('calSheet').querySelector('.cal-sheet-panel').scrollTop = 0;
    document.body.classList.add('cal-locked');
}
// 日付タップ → その日の予定をぜんぶ表示
function openDaySheet(dateStr) {
    calSheetMode = 'day';
    calSheetDate = dateStr;
    calSheetEvId = null;
    calSheetFrom = null;
    selectedDate = dateStr;
    calOpenSheet();
}
function calDayStep(n) {
    openDaySheet(calYmd(calAdd(calParse(calSheetDate), n)));
    calCursor = calParse(calSheetDate);
    renderCalendar();
}
/** 予定を id で探す。スプレッドシートの練習も含めて */
function calFindEvent(id) {
    return events.find(x => x.id === id) || calExternal.find(x => x.id === id) || null;
}
function openEventDetail(id, dateStr) {
    const ev = calFindEvent(id);
    if (!ev) return;
    calSheetFrom = calSheetMode === 'day' ? calSheetDate : null;
    calSheetMode = 'event';
    calSheetEvId = id;
    calSheetOcc = dateStr || ev.date;
    calOpenSheet();
}
function calBackToDay() {
    if (calSheetFrom) openDaySheet(calSheetFrom);
    else closeCalSheet();
}
function closeCalSheet() {
    const s = document.getElementById('calSheet');
    if (s) s.classList.remove('active');
    document.body.classList.remove('cal-locked');
    calSheetEvId = null;
    calSheetMode = 'event';
    calSheetFrom = null;
}
/** 詳細の「👥 誰の予定か」の行 */
function calWhoRow(ev) {
    if (!(ev.members || []).length) return '';
    return '<div class="cal-row"><span class="ic">👥</span><div class="cal-who">' +
        (ev.members || []).map(id => {
            const m = calMember(id);
            return m ? '<span class="cal-who-tag" style="background:' + m.color + '22;color:' + (calInkOn(m.color) === '#fff' ? m.color : calInkOn(m.color)) + '">' +
                '<span class="cal-av" style="background:' + m.color + '">' + esc(m.emoji) + '</span>' +
                esc(m.name) + '</span>' : '';
        }).join('') + '</div></div>';
}
function calRenderSheet() {
    if (calSheetMode === 'day') return calRenderDaySheet();
    const ev = calFindEvent(calSheetEvId);
    const box = document.getElementById('calSheetBody');
    if (!ev || !box) return;
    if (ev.dance) return calRenderDanceSheet(ev, box);
    const ds = calSheetOcc;
    const span = calDiff(ev.date, ev.endDate);
    const sD = calParse(ds), eD = calAdd(sD, span);
    const diff = calDiff(calToday(), ds);
    const cd = diff === 0 ? '今日！' : diff === 1 ? '明日！' : diff > 0 ? 'あと' + diff + '日' : Math.abs(diff) + '日前';
    const fmt = d => (d.getMonth() + 1) + '月' + d.getDate() + '日(' + CAL_DOW[d.getDay()] + ')';
    let when = fmt(sD);
    if (span > 0) when += ' 〜 ' + fmt(eD);
    if (!ev.allDay) when += '　' + (ev.start || '') + (ev.end ? ' 〜 ' + ev.end : '');
    else when += '　終日';

    let h = '';
    if (calSheetFrom) {
        const bd = calParse(calSheetFrom);
        h += '<div class="cal-sheet-back" data-act="backtoday">‹ ' +
            (bd.getMonth() + 1) + '月' + bd.getDate() + '日の予定にもどる</div>';
    }
    h += '<div class="cal-detail-label" style="background:' + calTint(calColor(ev), .22) + ';border-left:3px solid ' + calColor(ev) + '">● ' + esc(calLabel(ev.label).name) + '</div>';
    h += '<div class="cal-detail-title">' + esc(ev.title) +
        '<span class="cal-cd-badge">' + cd + '</span></div>';
    h += '<div style="height:10px"></div>';
    h += '<div class="cal-row"><span class="ic">🕒</span><div>' + esc(when) + '</div></div>';
    h += calWhoRow(ev);
    if (ev.repeat !== 'none') {
        h += '<div class="cal-row"><span class="ic">🔁</span><div>' + esc(calRepeatText(ev)) +
            (ev.repeatUntil ? '（' + esc(ev.repeatUntil) + 'まで）' : '') + '</div></div>';
    }
    if (ev.location) {
        h += '<div class="cal-row"><span class="ic">📍</span><div>' + esc(ev.location) +
            ' <a href="https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(ev.location) +
            '" target="_blank" rel="noopener">地図で見る ›</a></div></div>';
    }
    if (ev.reminder) h += '<div class="cal-row"><span class="ic">🔔</span><div>' + CAL_REMINDERS[ev.reminder] + 'に通知</div></div>';
    if (ev.note) h += '<div class="cal-row"><span class="ic">📝</span><div style="white-space:pre-wrap;">' + esc(ev.note) + '</div></div>';
    if (ev.author) h += '<div class="cal-row"><span class="ic">👤</span><div>' + esc(ev.author) + ' が作成</div></div>';

    h += '<div class="cal-sheet-actions">';
    h += '<button class="cal-btn-main" data-act="editev" data-arg="' + ev.id + '">✏️ 編集</button>';
    h += '</div>';
    h += '<div class="cal-sheet-actions"><button class="cal-btn-danger" data-act="delev" data-arg="' + ev.id + '" data-arg2="' + ds + '">🗑️ 削除</button></div>';

    // 思い出の写真
    h += '<div class="cal-sec-head">📷 思い出の写真 (' + ev.photos.length + ')</div>';
    if (ev.photos.length) {
        h += '<div class="cal-ev-gallery">' + ev.photos.map((p, i) =>
            '<img loading="lazy" decoding="async" src="' + esc(calPhotoThumb(p)) + '" alt="" ' +
            'data-act="evphoto" data-arg="' + i + '">').join('') + '</div>';
    } else {
        h += '<div class="cal-photo-empty">この日の写真をここに残しておけるよ 📸</div>';
    }
    h += '<div class="cal-photo-tools">' +
        '<label class="cal-photo-add" id="calEvPhotoAdd">＋ 写真を追加' +
        '<input type="file" accept="image/*" multiple hidden data-act-change="evphotos"></label>' +
        '<label class="cal-photo-share"><input type="checkbox" id="calPhotoToGallery" ' +
        (calPhotoShareDefault ? 'checked' : '') + ' data-act-change="shareflag">' +
        'ギャラリーにも追加</label></div>';

    h += '<div class="cal-sec-head">💬 コメント (' + ev.comments.length + ')</div>';
    h += '<div style="margin-top:10px;">';
    if (!ev.comments.length) h += '<div style="font-size:11.5px;color:#6b5d61;margin-bottom:8px;">まだコメントはないよ。ひとこと残してみよう！</div>';
    ev.comments.forEach(c => {
        h += '<div class="cal-cmt"><div class="av">' + esc((c.author || '?').slice(0, 1)) + '</div>' +
            '<div><div class="who">' + esc(c.author || '') + ' · ' + calAgo(c.at) + '</div>' +
            '<div class="bub">' + esc(c.text) + '</div></div></div>';
    });
    h += '</div>';
    h += '<div class="cal-cmt-input"><input id="calCmtInput" type="text" placeholder="コメントを書く..." ' +
        '><button data-act="addcomment">送信</button></div>';
    box.innerHTML = h;
}
/* ---------- 練習の詳細 ----------
   スプレッドシートから読んだものなので、編集・削除・写真・コメントは
   出しません（ここで変えても、次に読み直すと元に戻ってしまうため）。 */
function calRenderDanceSheet(ev, box) {
    const ds = ev.date;
    const d = calParse(ds);
    const diff = calDiff(calToday(), ds);
    const cd = diff === 0 ? '今日！' : diff === 1 ? '明日！' : diff > 0 ? 'あと' + diff + '日' : Math.abs(diff) + '日前';
    let when = (d.getMonth() + 1) + '月' + d.getDate() + '日(' + CAL_DOW[d.getDay()] + ')';
    if (!ev.allDay) when += '　' + ev.start + ' 〜 ' + ev.end;
    const main = ev.allDay ? '' : ev.start + '〜' + ev.end;

    let h = '';
    if (calSheetFrom) {
        const bd = calParse(calSheetFrom);
        h += '<div class="cal-sheet-back" data-act="backtoday">‹ ' +
            (bd.getMonth() + 1) + '月' + bd.getDate() + '日の予定にもどる</div>';
    }
    h += '<div class="cal-detail-label" style="background:' + calTint(calColor(ev), .22) + ';border-left:3px solid ' + calColor(ev) + '">● ' + esc(CAL_DANCE_LABEL.name) + '</div>';
    h += '<div class="cal-detail-title">' + esc(ev.title) + '<span class="cal-cd-badge">' + cd + '</span></div>';
    h += '<div style="height:10px"></div>';
    h += '<div class="cal-row"><span class="ic">🕒</span><div>' + esc(when) + '</div></div>';
    h += calWhoRow(ev);

    h += '<div class="cal-dance-list">';
    ev.dance.forEach(g => {
        const own = g.start ? g.start + '〜' + g.end : g.time;
        const differs = own && own !== main;
        h += '<div class="dance-row"><span class="dance-genre">' + esc(g.genre) + '</span>' +
            (g.place
                ? '<a class="dance-place" href="https://www.google.com/maps/search/?api=1&query=' +
                  encodeURIComponent(g.place) + '" target="_blank" rel="noopener">' + esc(g.place) + '</a>'
                : '<span class="dance-place is-empty">場所未定</span>') +
            (differs ? '<span class="dance-own">' + esc(own) + '</span>' : '') + '</div>';
    });
    h += '</div>';

    h += '<p class="dance-note">スプレッドシートから自動で出しています。場所や時間が変わったら、スプレッドシートのほうが直ると、ここも変わります。</p>';
    // 月ごとに別のスプレッドシートなので、その日を読んだシートを開く
    if (ev.sheetUrl) {
        h += '<div class="cal-sheet-actions"><a class="cal-btn-main" href="' + esc(ev.sheetUrl) +
            '" target="_blank" rel="noopener">📄 スプレッドシートを開く</a></div>';
    }
    box.innerHTML = h;
}

/** スプレッドシートの練習を、読むだけの予定にして混ぜる */
export function calSetDance(data) {
    calExternal = ((data && data.days) || []).map(day => {
        const t = danceMainTime(day);
        return {
            id: 'dance:' + day.date,
            dance: day.genres,
            sheetUrl: day.sheetUrl || (data && data.sheetUrl) || '',
            title: 'eagle',
            date: day.date, endDate: day.date,
            allDay: !t, start: t ? t.start : '', end: t ? t.end : '',
            label: CAL_DANCE_LABEL.key,
            repeat: 'none', repeatDows: [], repeatUntil: '', monthlyMode: 'date', exdates: [],
            // ふたりの予定。メンバーは名前や絵文字を変えることがあるので、
            // 決め打ちにせず、そのときのメンバー全員を返します
            get members() { return calMembers.map(m => m.id); },
            photos: [], comments: [], reminder: 0,
            location: '', note: '', author: ''
        };
    });
    if (document.getElementById('calendarContainer')) renderCalendar();
    if (calSheetEvId && String(calSheetEvId).startsWith('dance:')) calRenderSheet();
    calScheduleReminders();   // ウィジェット用の一覧にも入れる
}

/* ---------- 日別シート（その日の予定をぜんぶ） ---------- */
function calRenderDaySheet() {
    const box = document.getElementById('calSheetBody');
    if (!box) return;
    const ds = calSheetDate;
    const d = calParse(ds);
    const hol = calHolidayName(ds);
    const diff = calDiff(calToday(), ds);
    const cd = diff === 0 ? '今日' : diff === 1 ? '明日' : diff > 0 ? 'あと' + diff + '日' : Math.abs(diff) + '日前';
    // 日別シートでは絞り込みを無視して「ぜんぶ」出す
    const keep = calLabelFilter, keepM = calMemberFilter, keepQ = calSearch;
    calLabelFilter = []; calMemberFilter = []; calSearch = '';
    const occs = calOccurrences(ds, ds).sort(calOccSort);
    calLabelFilter = keep; calMemberFilter = keepM; calSearch = keepQ;

    const dowCls = d.getDay() === 0 || hol ? 'sun' : d.getDay() === 6 ? 'sat' : '';
    let h = '';
    h += '<div class="cal-daysheet-head">' +
        '<button class="nav" data-act="daystep" data-arg="-1">‹</button>' +
        '<div class="ttl"><b class="' + dowCls + '">' + (d.getMonth() + 1) + '月' + d.getDate() + '日 (' + CAL_DOW[d.getDay()] + ')</b>' +
        '<small>' + (hol ? esc(hol) + ' · ' : '') + cd + ' · ' + occs.length + '件</small></div>' +
        '<button class="nav" data-act="daystep" data-arg="1">›</button>' +
        '</div>';

    if (!occs.length) {
        h += '<div class="cal-empty" style="padding:34px 0;">この日はまだ予定なし 🌸</div>';
    } else {
        const hidden = occs.filter(o => {
            if (keep.length && keep.indexOf(o.ev.label) === -1) return true;
            if (keepM.length && (o.ev.members || []).length &&
                !o.ev.members.some(id => keepM.indexOf(id) !== -1)) return true;
            return false;
        }).length;
        if (hidden) h += '<div class="cal-daysheet-note">絞り込み中の ' + hidden + '件 もふくめて表示しています</div>';
        occs.forEach(o => { h += calEventRow(o); });
    }
    h += '<button class="cal-daysheet-add" data-act="addon" data-arg="' + ds + '">＋ この日に予定を追加</button>';
    box.innerHTML = h;
}

/* ---------- 予定の思い出写真 ---------- */
let calPhotoShareDefault = true;
let calEvPhotoIndex = null;

async function calAddEventPhotos(input) {
    const ev = events.find(x => x.id === calSheetEvId);
    if (!ev || !input.files || !input.files.length) return;
    const files = Array.from(input.files);
    const toGallery = (document.getElementById('calPhotoToGallery') || {}).checked;
    const btn = document.getElementById('calEvPhotoAdd');
    const label = btn ? btn.firstChild : null;
    input.disabled = true;
    let okCount = 0;
    const galleryRows = [];
    for (let i = 0; i < files.length; i++) {
        if (label) label.nodeValue = '追加中... (' + (i + 1) + '/' + files.length + ')';
        try {
            const rec = await uploadOnePhoto(files[i], files[i].name);
            rec.eventId = ev.id;
            // 待っている間に相手の更新で events が入れ替わっているかもしれない
            const cur = events.find(x => x.id === rec.eventId);
            if (!cur) throw new Error('予定が見つからなくなりました');
            if (!Array.isArray(cur.photos)) cur.photos = [];
            cur.photos.push(rec);
            if (toGallery) galleryRows.push({
                full_path: rec.full_path, thumb_path: rec.thumb_path,
                w: rec.w, h: rec.h, author_name: rec.author_name, created_by: rec.created_by
            });
            okCount++;
        } catch (e) { console.error('写真の追加に失敗', e); }
    }
    input.value = '';
    input.disabled = false;
    if (okCount) {
        if (galleryRows.length) {
            try { await addPhotos(galleryRows); }
            catch (e) { showError('ギャラリーへの追加に失敗しました', e); }
        }
        const ok = await calPersist(ev.id);
        calRenderSheet();
        renderCalendar();
        if (toGallery) renderGallery();
        if (ok) showToast(okCount + '枚を予定に追加しました📷');
        else showToast('写真をまだ予定に保存できていません。つながったときに送り直します', 5000);
    } else {
        calRenderSheet();
        showToast('追加できませんでした🥲');
    }
}

function calOpenEventPhoto(i) {
    const ev = events.find(x => x.id === calSheetEvId);
    if (!ev || !ev.photos[i]) return;
    calEvPhotoIndex = i;
    document.getElementById('calPhotoViewerImg').src = calPhotoFull(ev.photos[i]);
    document.getElementById('calPhotoViewerCount').textContent = (i + 1) + ' / ' + ev.photos.length;
    document.getElementById('calPhotoViewer').style.display = 'flex';
}
function calCloseEventPhoto() {
    document.getElementById('calPhotoViewer').style.display = 'none';
    calEvPhotoIndex = null;
}
function calStepEventPhoto(n) {
    const ev = events.find(x => x.id === calSheetEvId);
    if (!ev || calEvPhotoIndex === null || !ev.photos.length) return;
    calOpenEventPhoto((calEvPhotoIndex + n + ev.photos.length) % ev.photos.length);
}
async function calDeleteEventPhoto() {
    const first = events.find(x => x.id === calSheetEvId);
    if (!first || calEvPhotoIndex === null) return;
    const p = first.photos[calEvPhotoIndex];
    if (!p) return;
    const id = first.id, key = calPhotoFull(p);
    const inGallery = state.photos.some(q => calPhotoFull(q) === key);
    if (!await confirmDialog('この写真を予定から外しますか？' + (inGallery ? '（ギャラリーの分は残ります）' : ''))) return;
    // 待っている間に予定が入れかわっていることがあるので、id と写真で取り直す
    const ev = events.find(x => x.id === id);
    const at = ev ? ev.photos.findIndex(q => calPhotoFull(q) === key) : -1;
    if (at === -1) { calCloseEventPhoto(); calRenderSheet(); return; }
    ev.photos.splice(at, 1);
    calCloseEventPhoto();
    const ok = await calPersist(id);
    calRenderSheet();
    renderCalendar();
    if (!ok) {
        showToast('写真を外したことをまだ保存できていません。つながったときに送り直します', 5000);
        return;
    }
    showToast('写真を外しました🗑️');
    // ギャラリーにも、ほかの予定にも残っていなければ、ファイルも消す
    await calCleanPhotoFiles([p]);
}

/* ---------- メンバーの編集 ---------- */
let calMemberDraft = [];
function openMemberModal() {
    calEnsureMembers();
    calMemberDraft = calMembers.map(m => ({ id: m.id, name: m.name, color: m.color, emoji: m.emoji }));
    calMemberPaletteOpen = -1;
    calRenderMemberEditor();
    document.getElementById('memberModal').classList.add('active');
}
function closeMemberModal() {
    document.getElementById('memberModal').classList.remove('active');
}
let calMemberPaletteOpen = -1;
function calToggleMemberPalette(i) {
    calMemberPaletteOpen = calMemberPaletteOpen === i ? -1 : i;
    calRenderMemberEditor();
}
function calPickMemberColor(i, c) {
    calMemberDraft[i].color = c;
    calRenderMemberEditor();
}
function calPickMemberEmoji(i, e) {
    calMemberDraft[i].emoji = e;
    calMemberPaletteOpen = -1;
    calRenderMemberEditor();
}
function calRenderMemberEditor() {
    const box = document.getElementById('memberEditList');
    if (!box) return;
    const me = calMyMemberId();
    const used = {};
    events.forEach(e => (e.members || []).forEach(id => { used[id] = (used[id] || 0) + 1; }));
    box.innerHTML = calMemberDraft.map((m, i) =>
        '<div class="cal-lbl-row">' +
        '<button class="cal-lbl-color" style="background:' + m.color + '" ' +
        'data-act="mpalette" data-arg="' + i + '">' + esc(m.emoji) + '</button>' +
        '<input class="cal-lbl-name" type="text" maxlength="12" value="' + esc(m.name) +
        '" placeholder="なまえ" data-act-input="mname" data-arg="' + i + '">' +
        '<button class="cal-me-btn' + (m.id === me ? ' on' : '') + '" ' +
        'data-act="setme" data-arg="' + esc(m.id) + '">' +
        (m.id === me ? '自分' : 'これが自分') + '</button>' +
        '<button class="cal-lbl-del" data-act="delmember" data-arg="' + i + '" ' +
        (calMemberDraft.length <= 1 ? 'disabled' : '') + '>🗑</button>' +
        '<span class="cal-lbl-count">' + (used[m.id] ? used[m.id] + '件' : '') + '</span>' +
        (calMemberPaletteOpen === i
            ? '<div class="cal-lbl-palette">' + CAL_PALETTE.map(c =>
                '<div class="sw' + (c.toLowerCase() === m.color.toLowerCase() ? ' on' : '') +
                '" style="background:' + c + '" data-act="mcolor" data-arg="' + i + '" data-arg2="' + c + '"></div>').join('') +
                calFreeColorHtml('mcolorfree', i, m.color) +
            '</div><div class="cal-emoji-palette">' + CAL_MEMBER_EMOJI.map(e =>
                '<div class="em' + (e === m.emoji ? ' on' : '') + '" data-act="memoji" data-arg="' + i + '" data-arg2="' + e + '">' +
                e + '</div>').join('') + '</div>'
            : '') +
        '</div>').join('');
    const add = document.getElementById('memberAddBtn');
    if (add) add.style.display = calMemberDraft.length >= CAL_MEMBER_MAX ? 'none' : 'block';
}
function calAddMember() {
    if (calMemberDraft.length >= CAL_MEMBER_MAX) return;
    const id = 'mb' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    calMemberDraft.push({
        id: id, name: 'メンバー',
        color: CAL_PALETTE[(calMemberDraft.length * 3) % CAL_PALETTE.length],
        emoji: CAL_MEMBER_EMOJI[calMemberDraft.length % CAL_MEMBER_EMOJI.length]
    });
    calMemberPaletteOpen = -1;
    calRenderMemberEditor();
}
async function calDeleteMember(i) {
    if (calMemberDraft.length <= 1) return;
    const m = calMemberDraft[i];
    const n = events.filter(e => (e.members || []).indexOf(m.id) !== -1).length;
    if (n && !await confirmDialog('「' + m.name + '」の予定が' + n + '件あります。予定は残して、割り当てだけ外しますか？', { okText: '外す', danger: false })) return;
    calMemberDraft.splice(i, 1);
    calMemberPaletteOpen = -1;
    calRenderMemberEditor();
}
async function saveMembers() {
    const btn = document.getElementById('memberSaveBtn');
    btn.textContent = '保存中…';
    btn.disabled = true;
    try {
        const gone = calMembers.filter(m => !calMemberDraft.some(d => d.id === m.id)).map(m => m.id);
        calSetMembers(calMemberDraft.map(m => ({
            id: m.id, name: (m.name || '').trim() || 'メンバー', color: m.color, emoji: m.emoji
        })));
        if (gone.length) {
            events.forEach(e => {
                e.members = (e.members || []).filter(id => gone.indexOf(id) === -1);
            });
        }
        calMemberFilter = calMemberFilter.filter(id => calMember(id));
        calSaveLocalMembers();
        await saveSetting('members', calMembers);
        await calPersist();
        closeMemberModal();
        calFillMemberPicker();
        renderCalendar();
    } finally {
        btn.innerText = '保存';
        btn.disabled = false;
    }
}

/* ---------- ラベルの編集 ---------- */
let calLabelDraft = [];
function openLabelModal() {
    calLabelDraft = calLabels.map(l => ({ key: l.key, name: l.name, color: l.color }));
    calRenderLabelEditor();
    document.getElementById('labelModal').classList.add('active');
}
function closeLabelModal() {
    document.getElementById('labelModal').classList.remove('active');
}
function calRenderLabelEditor() {
    const box = document.getElementById('labelEditList');
    if (!box) return;
    const used = {};
    events.forEach(e => { used[e.label] = (used[e.label] || 0) + 1; });
    box.innerHTML = calLabelDraft.map((l, i) => {
        const n = used[l.key] || 0;
        return '<div class="cal-lbl-row">' +
            '<button class="cal-lbl-color" style="background:' + l.color + ';color:' + calInkOn(l.color) + '" data-act="lpalette" data-arg="' + i + '">' +
            (calLabelPaletteOpen === i ? '×' : '') + '</button>' +
            '<input class="cal-lbl-name" type="text" maxlength="12" value="' + esc(l.name) +
            '" placeholder="ラベル名" data-act-input="lname" data-arg="' + i + '">' +
            '<span class="cal-lbl-count">' + (n ? n + '件' : '') + '</span>' +
            '<button class="cal-lbl-del" data-act="dellabel" data-arg="' + i + '" ' +
            (calLabelDraft.length <= 1 ? 'disabled' : '') + '>🗑</button>' +
            (calLabelPaletteOpen === i
                ? '<div class="cal-lbl-palette">' + CAL_PALETTE.map(c =>
                    '<div class="sw' + (c.toLowerCase() === l.color.toLowerCase() ? ' on' : '') +
                    '" style="background:' + c + '" data-act="lcolor" data-arg="' + i + '" data-arg2="' + c + '"></div>').join('') +
                    calFreeColorHtml('lcolorfree', i, l.color) +
                '</div>'
                : '') +
            '</div>';
    }).join('');
    const add = document.getElementById('labelAddBtn');
    if (add) add.style.display = calLabelDraft.length >= CAL_LABEL_MAX ? 'none' : 'block';
}
let calLabelPaletteOpen = -1;
function calToggleLabelPalette(i) {
    calLabelPaletteOpen = calLabelPaletteOpen === i ? -1 : i;
    calRenderLabelEditor();
}
function calPickLabelColor(i, c) {
    calLabelDraft[i].color = c;
    calLabelPaletteOpen = -1;
    calRenderLabelEditor();
}
function calAddLabel() {
    if (calLabelDraft.length >= CAL_LABEL_MAX) return;
    const key = 'lb' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    const c = CAL_PALETTE[calLabelDraft.length % CAL_PALETTE.length];
    calLabelDraft.push({ key: key, name: '新しいラベル', color: c });
    calLabelPaletteOpen = -1;
    calRenderLabelEditor();
}
async function calDeleteLabel(i) {
    if (calLabelDraft.length <= 1) return;
    const l = calLabelDraft[i];
    const n = events.filter(e => e.label === l.key).length;
    const fallback = calLabelDraft[i === 0 ? 1 : 0];
    if (n && !await confirmDialog('「' + l.name + '」の予定が' + n + '件あります。「' + fallback.name + '」に付けかえて削除しますか？')) return;
    calLabelDraft.splice(i, 1);
    calLabelPaletteOpen = -1;
    calRenderLabelEditor();
}
async function calResetLabels() {
    if (!await confirmDialog('ラベルを最初の状態にもどしますか？', { okText: 'もどす', danger: false })) return;
    calLabelDraft = CAL_DEFAULT_LABELS.map(l => ({ key: l.key, name: l.name, color: l.color }));
    calLabelPaletteOpen = -1;
    calRenderLabelEditor();
}
async function saveLabels() {
    const btn = document.getElementById('labelSaveBtn');
    btn.textContent = '保存中…';
    btn.disabled = true;
    try {
        const gone = calLabels.filter(l => !calLabelDraft.some(d => d.key === l.key)).map(l => l.key);
        calSetLabels(calLabelDraft.map(l => ({
            key: l.key, name: (l.name || '').trim() || 'ラベル', color: l.color
        })));
        // 消えたラベルの予定は先頭のラベルへ付けかえる
        if (gone.length) {
            events.forEach(e => { if (gone.indexOf(e.label) !== -1) e.label = calLabels[0].key; });
        }
        calLabelFilter = calLabelFilter.filter(k => calLabels.some(l => l.key === k));
        calSaveLocalLabels();
        await saveSetting('labels', calLabels);
        await calPersist();
        closeLabelModal();
        calFillLabelSwatches();
        calFillTitleSuggest();   // 候補に出している色の点も合わせる
        renderCalendar();
    } finally {
        btn.innerText = '保存';
        btn.disabled = false;
    }
}

function calAgo(iso) {
    if (!iso) return '';
    const d = new Date(iso), now = new Date();
    const m = Math.floor((now - d) / 60000);
    if (m < 1) return 'たった今';
    if (m < 60) return m + '分前';
    if (m < 1440) return Math.floor(m / 60) + '時間前';
    if (m < 10080) return Math.floor(m / 1440) + '日前';
    return (d.getMonth() + 1) + '/' + d.getDate();
}
let calCmtSending = false;
async function calAddComment() {
    if (calCmtSending) return;   // 送り終わるまで欄に文字が残るので、二重に送らない
    const input = document.getElementById('calCmtInput');
    const text = input.value.trim();
    if (!text) return;
    const ev = events.find(x => x.id === calSheetEvId);
    if (!ev) return;
    const id = ev.id;
    const at = new Date().toISOString();
    ev.comments.push({ author: calMe(), text: text, at: at });
    const btn = input.nextElementSibling;
    if (btn) { btn.disabled = true; btn.textContent = '送信中…'; }
    calCmtSending = true;
    let ok;
    try { ok = await calPersist(id); }
    finally { calCmtSending = false; }

    // 同じ予定を開いたままなら、入力欄を整える。もう閉じていて文字を
    // 戻す場所が無いときは、コメントを手元に残して次の保存で送る
    const box = document.getElementById('calCmtInput');
    if (box && calSheetEvId === id) {
        let rest = box.value;
        if (ok) {
            if (rest.trim() === text) rest = '';
        } else {
            const cur = events.find(x => x.id === id);
            const i = cur ? cur.comments.findIndex(c => c.at === at && c.text === text) : -1;
            if (i !== -1) cur.comments.splice(i, 1);
            if (!rest.includes(text)) rest = (text + ' ' + rest).trim();
        }
        calRenderSheet();
        const next = document.getElementById('calCmtInput');
        if (next) next.value = rest;
    }
    renderCalendar();
}

/* ---------- リマインダー通知 ---------- */
/** リマインダーを設定したのに通知がオフなら、そのままでは届かないと伝える */
function calAskNotifyPermission() {
    if (!('Notification' in window) || Notification.permission !== 'granted') {
        showToast('通知がオフです。ホームの「🔔 通知」からオンにすると、この知らせが届きます', 6000);
    }
}
/* ------------------------------------------------------------
   リマインダー

   以前はここで setTimeout を仕掛けていました。つまりアプリを
   開きっぱなしにしていないと発火しません。「1週間前に知らせて」と
   設定しても、1週間ずっと開いていないと来ませんでした。

   くり返しの展開（毎週の複数曜日・隔週・第◯曜日・除外日など）の
   正しい実装はこのファイルにあります。サーバーにもう一度書くと
   2つがずれるので、ここで展開した結果だけを共有の設定に置き、
   送るのはサーバー側（notify-reminders）に任せます。
   ------------------------------------------------------------ */
const CAL_REMINDER_DAYS = 60;    // 何日先まで用意しておくか
let calLastReminders = '';

/* ホーム画面のウィジェットが読むための、これからの予定。
   iOS のウィジェットは Web アプリからは作れないので、Scriptable という
   アプリから読ませます。くり返しの展開はここにしか正しい実装が
   ないので、リマインダーと同じく結果だけを置きます。 */
const CAL_UPCOMING_DAYS = 30;
// 置いておく件数。以前は20件で切っていて、くり返しの予定が多いと
// 30日ぶんに届かず、ウィジェットの「ほか N 件」が実際より少なく
// 出ていました。件数は切る前に数えて、別に渡します。
const CAL_UPCOMING_MAX = 60;
let calLastUpcoming = '';

function calBuildUpcoming() {
    const today = calToday();
    const occs = calOccurrences(today, calYmd(calAdd(new Date(), CAL_UPCOMING_DAYS)), true);
    const list = occs
        .sort((a, b) => a.sYmd < b.sYmd ? -1 : a.sYmd > b.sYmd ? 1 : calMin(a.ev.start) - calMin(b.ev.start))
        .map(o => ({
            ymd: o.sYmd,
            endYmd: o.eYmd,
            start: o.ev.allDay ? '' : (o.ev.start || ''),
            end: o.ev.allDay ? '' : (o.ev.end || ''),
            allDay: !!o.ev.allDay,
            title: o.ev.title || '（名前のない予定）',
            color: calLabel(o.ev.label).color,
            location: o.ev.location || '',
            // 誰の予定か。ウィジェットは絵文字だけ使いますが、
            // 絵文字を消しているメンバーもいるので名前も渡します
            who: (o.ev.members || []).map(id => {
                const m = calMember(id);
                return m ? (m.emoji || '') : '';
            }).join(''),
            whoNames: (o.ev.members || []).map(id => {
                const m = calMember(id);
                return m ? m.name : null;
            }).filter(Boolean).join('・'),
            // スプレッドシートの練習は、ジャンルごとの場所も渡す。
            // どのジャンルを出すかはウィジェットの側で選びます
            // （ふたりのスマホで、それぞれ違うジャンルを出せるように）
            dance: o.ev.dance ? o.ev.dance.map(g => ({
                genre: g.genre, place: g.place, start: g.start, end: g.end, time: g.time
            })) : undefined
        }));
    return { 総数: list.length, 予定: list.slice(0, CAL_UPCOMING_MAX) };
}

function calBuildReminders() {
    const out = [];
    const now = Date.now();
    // 日付が変わった直後でも、前の日の終わりに発火したぶんを落とさない
    const occs = calOccurrences(calYmd(new Date(now - REMINDER_KEEP_MS)),
        calYmd(calAdd(new Date(), CAL_REMINDER_DAYS)), true);

    occs.forEach(o => {
        const ev = o.ev;
        if (!ev.reminder) return;
        const d = calParse(o.sYmd);
        // 終日の予定は、その日の朝9時を基準にする
        const at = ev.allDay
            ? new Date(d.getFullYear(), d.getMonth(), d.getDate(), 9, 0)
            : new Date(d.getFullYear(), d.getMonth(), d.getDate(),
                Math.floor(calMin(ev.start) / 60), calMin(ev.start) % 60);
        const fire = at.getTime() - ev.reminder * 60000;
        if (!keepReminder(fire, now, ev)) return;

        out.push({
            id: ev.id + ':' + o.sYmd,
            at: new Date(fire).toISOString(),
            title: ev.title || '予定',
            date: o.sYmd,
            when: ev.allDay ? '終日' : (ev.start || ''),
            before: ev.reminder,
            location: ev.location || ''
        });
    });

    return out.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0).slice(0, 300);
}

let calReminderTimer = null;
// 予定を読めたか。読めないまま書き出すと、ふたりで共有している
// settings['reminders'] と ['upcoming'] を空で上書きしてしまい、
// 通知もウィジェットも止まっていました
let calEventsReady = false;

/** 何度呼ばれてもまとめて1回だけ実行する（描画のたびに走らせない） */
function calScheduleReminders() {
    if (!calEventsReady) return;
    clearTimeout(calReminderTimer);
    calReminderTimer = setTimeout(() => {
        calPushReminders();
        calPushUpcoming();
    }, 800);
}

async function calPushReminders() {
    let list;
    try { list = calBuildReminders(); }
    catch (e) { console.warn('リマインダーを組み立てられませんでした', e); return; }

    // 中身が変わっていなければ書かない（ふたりの端末が同じ内容を
    // 書き合うので、無駄な通信を減らします）
    const now = JSON.stringify(list);
    if (now === calLastReminders) return;
    calLastReminders = now;

    try { await saveSetting('reminders', list); }
    catch (e) { console.warn('リマインダーを保存できませんでした', e); }
}

/** ウィジェット用の予定一覧を置く。中身が変わったときだけ書きます */
async function calPushUpcoming() {
    let list;
    try { list = calBuildUpcoming(); }
    catch (e) { console.warn('予定の一覧を組み立てられませんでした', e); return; }

    const now = JSON.stringify(list);
    if (now === calLastUpcoming) return;
    calLastUpcoming = now;

    try { await saveSetting('upcoming', list); }
    catch (e) { console.warn('予定の一覧を保存できませんでした', e); }
}

/* ============================================================
   保存：変わった予定だけを書き込む
   以前は「全データを1行にまとめて上書き」していたため、
   ふたりが同時に触ると片方の変更が消えていました。
   ここでは前回の内容と見くらべて、差があるものだけ送ります。
   ============================================================ */
const calSnapshot = new Map();

function calRemember() {
  calSnapshot.clear();
  events.forEach(ev => calSnapshot.set(ev.id, stableJson(ev)));
}

// 手元かサーバーの内容が変わるたびに増やす。取り直しの最中に
// 変わったことに気づくための番号
let calTouch = 0;

/** 保存できたら true。id を渡すと、その予定が保存できたかどうかを返す。
 *  失敗したぶんは calSnapshot と差が残るので、次の保存か取り直しで送り直される */
async function calPersist(id) {
  const jobs = [];
  const failed = new Map();
  const alive = new Set();

  for (const ev of events) {
    alive.add(ev.id);
    const now = stableJson(ev);
    const before = calSnapshot.get(ev.id);
    if (before !== now) {
      jobs.push(upsertEvent(ev).then(() => {
        calTouch++;
        // 待っている間にもっと新しい内容が届いていたら、古いほうで覚え直さない
        if (calSnapshot.get(ev.id) === before) calSnapshot.set(ev.id, now);
      }).catch(e => failed.set(ev.id, e)));
    }
  }
  for (const gone of [...calSnapshot.keys()]) {
    if (!alive.has(gone)) {
      jobs.push(deleteEventRow(gone).then(() => {
        calTouch++;
        calSnapshot.delete(gone);
      }).catch(e => failed.set(gone, e)));
    }
  }

  await Promise.all(jobs);
  if (failed.size) showError('予定を保存できませんでした。通信を確かめてね', [...failed.values()][0]);
  return id === undefined ? !failed.size : !failed.has(id);
}

/* ============================================================
   取り直す
   リアルタイムが切れているあいだの変更は届きません。カレンダーは
   予定を自前で持っているので、他のデータとは別に取り直します。

   まだ送れていない手元の変更は、取り直した内容で上書きしません。
   自分が変えた項目を優先して重ね、そのまま送り直します
   （触っていない項目は相手の内容を採る。reconcileEvents を参照）。
   ============================================================ */
export async function calReload() {
    if (Array.isArray(state.settings.labels) && state.settings.labels.length) calSetLabels(state.settings.labels);
    if (Array.isArray(state.settings.members) && state.settings.members.length) calSetMembers(state.settings.members);

    let rows;
    try {
        // 読んでいる間に保存や相手の変更があると、読めた内容はもう古い。読み直す
        for (let i = 0; i < 3; i++) {
            const seen = calTouch;
            rows = await loadEvents();
            if (seen === calTouch) break;
        }
        calEventsReady = true;
    } catch (e) {
        console.warn('予定を取り直せませんでした', e);
        return;
    }
    const r = reconcileEvents(events, calSnapshot, rows.map(calNormalize));
    events = r.events;
    calNormalizeAll();
    // サーバーにある内容だけを「保存済み」として覚え直す
    calSnapshot.clear();
    r.snapshot.forEach((json, id) => calSnapshot.set(id, json));
    calTouch++;
    renderCalendar();
    if (calSheetEvId || (calSheetMode === 'day' && calSheetDate)) calRenderSheet();
    calScheduleReminders();

    if (!r.dirty) return;
    const ok = await calPersist();
    if (ok && r.revived.length) calToastRevived(r.revived[0]);
}

function calToastRevived(ev) {
    showToast('「' + ev.title + '」は相手が削除しましたが、まだ送れていなかった変更があるので残しました', 6000);
}

/* ============================================================
   相手の変更を受け取る（1件ずつ差分で当てる）
   ============================================================ */
export function calApplyRemote(type, row) {
  if (!row || !row.id) return;
  calTouch++;
  // 取り直しと同じ方針で、まだ送れていない手元の変更は残す
  const i = events.findIndex(e => e.id === row.id);
  const base = calSnapshot.get(row.id);
  const unsaved = i !== -1 && stableJson(events[i]) !== base;
  if (type === 'DELETE') {
    calSnapshot.delete(row.id);
    if (unsaved) calToastRevived(events[i]);
    else if (i !== -1) events.splice(i, 1);
  } else {
    const ev = calNormalize(row.data);
    calSnapshot.set(ev.id, stableJson(ev));
    if (unsaved) events[i] = calNormalize(mergeEvent(base === undefined ? null : JSON.parse(base), events[i], ev));
    else if (i !== -1) events[i] = ev;
    else if (base === undefined) events.push(ev);
    // 残りは、手元で消したがまだ送れていない予定。よみがえらせない
  }
  renderCalendar();
  if (calSheetEvId || (calSheetMode === 'day' && calSheetDate)) calRenderSheet();
  calScheduleReminders();
}

export function calApplySettings(key, value) {
  if (key === 'labels') { calSetLabels(value); calSaveLocalLabels(); }
  if (key === 'members') { calSetMembers(value); calSaveLocalMembers(); }
  // 描き直すのはカレンダーの見た目が変わるときだけ（reminders などは関係ない）
  if (key === 'labels' || key === 'members') renderCalendar();
}

/* ============================================================
   起動
   ============================================================ */
export async function initCalendar() {
  // 共有設定（無ければ端末の控え）
  if (Array.isArray(state.settings.labels) && state.settings.labels.length) calSetLabels(state.settings.labels);
  else calLoadLocalLabels();
  if (Array.isArray(state.settings.members) && state.settings.members.length) calSetMembers(state.settings.members);
  else calLoadLocalMembers();

  try {
    const rows = await loadEvents();
    events = rows;
    calEventsReady = true;
  } catch (e) {
    showError('予定を読み込めませんでした', e);
    events = [];
  }
  // ギャラリーで写真を消すとき、予定がまだ使っているファイルは残してもらう
  setPhotoUsageCheck(p => {
      if (!calEventsReady) return true;   // 予定が読めていないので、使っているものとして残す
      const key = calPhotoFull(p);
      return !!key && calPhotoInUse(key);
  });
  calNormalizeAll();
  calRemember();

  selectedDate = calToday();
  renderCalendar();
  calScheduleReminders();

  // 画面に置いてあるボタンからの呼び出し口
  registerActions({
    'cal:search': toggleCalSearch,
    'cal:add': () => openEventModal(),
    'cal:closeEvent': closeEventModal,
    'cal:saveEvent': saveEvent,
    'cal:deleteEvent': deleteEventFromForm,
    'cal:quickDate': arg => calQuickDate(arg),
    'cal:closeSheet': closeCalSheet,
    'cal:addLabel': calAddLabel,
    'cal:resetLabels': calResetLabels,
    'cal:closeLabels': closeLabelModal,
    'cal:saveLabels': saveLabels,
    'cal:addMember': calAddMember,
    'cal:closeMembers': closeMemberModal,
    'cal:saveMembers': saveMembers,
    'cal:photoClose': calCloseEventPhoto,
    'cal:photoDelete': calDeleteEventPhoto,
    'cal:photoStep': arg => calStepEventPhoto(Number(arg))
  });

  // カレンダーが自前で作った要素（data-act）をまとめて受ける
  document.addEventListener('click', e => {
    const t = e.target.closest('[data-act]');
    if (t) calHandleAct(t);
  });
  // 文字の入力。以前は生成した HTML に oninput="calLabelDraft[0].name=…" と
  // 書いていましたが、calendar.js はモジュールなので、その名前は外から
  // 見えません。打っても保存されず、描き直すと元の名前に戻っていました
  // （ラベル名・メンバー名・予定の検索の3か所）。
  document.addEventListener('input', e => {
    const t = e.target.closest('[data-act-input]');
    if (!t) return;
    const i = Number(t.dataset.arg);
    if (t.dataset.actInput === 'search') calOnSearch(t.value);
    else if (t.dataset.actInput === 'lname' && calLabelDraft[i]) calLabelDraft[i].name = t.value;
    else if (t.dataset.actInput === 'mname' && calMemberDraft[i]) calMemberDraft[i].name = t.value;
    else if (t.dataset.actInput === 'lcolorfree') calPickFreeColor(calLabelDraft, i, t);
    else if (t.dataset.actInput === 'mcolorfree') calPickFreeColor(calMemberDraft, i, t);
    else if (t.dataset.actInput === 'evtitle') calFillTitleSuggest();
  });
  document.addEventListener('change', e => {
    const t = e.target.closest('[data-act-change]');
    if (!t) return;
    if (t.dataset.actChange === 'evphotos') calAddEventPhotos(t);
    if (t.dataset.actChange === 'shareflag') calPhotoShareDefault = t.checked;
  });
  // コメント欄は Enter でも送れるように
  document.addEventListener('keydown', e => {
    if (isEnter(e) && e.target.id === 'calCmtInput') calAddComment();
  });
  const dateInput = document.getElementById('eventDateInput');
  if (dateInput) dateInput.addEventListener('change', calFillRepeatOptions);
  const repeatSel = document.getElementById('eventRepeat');
  if (repeatSel) repeatSel.addEventListener('change', calFillRepeatOptions);
  const allDay = document.getElementById('eventAllDay');
  if (allDay) allDay.addEventListener('change', calToggleAllDay);
  // 画面の回転などでスマホ幅をまたいだら、月表示の段数を決め直す
  if (CAL_PHONE.addEventListener) CAL_PHONE.addEventListener('change', renderCalendar);
}

export { renderCalendar };
