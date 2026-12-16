// ============================================================
//  ical.ts — 予定を iCalendar (RFC 5545) の文字列にします。
//
//  ここは純粋な変換だけです（DB もネットワークも触りません）。
//  そのぶん tools/ical-feed.test.mjs からそのままテストできます。
//
//  入力の形はアプリの予定（js/calendar.js の calNormalize 後）と
//  同じです:
//    { id, title, note, location, date, endDate, allDay, start, end,
//      repeat: 'none'|'daily'|'weekly'|'biweekly'|'monthly'|'yearly',
//      repeatDows: [0..6], monthlyMode: 'date'|'nth',
//      repeatUntil: 'YYYY-MM-DD'|'', exdates: ['YYYY-MM-DD'],
//      reminder: 分 }
//  練習（スプレッドシート由来）は dance-schedule の Day の形です。
//
//  時刻は Asia/Tokyo の壁時計として出し、VTIMEZONE を付けます。
//  日本には夏時間が無いので、固定 +09:00 の定義で足ります。
// ============================================================

export type CalEvent = {
  id?: string;
  title?: string;
  note?: string;
  location?: string;
  date?: string;
  endDate?: string;
  allDay?: boolean;
  start?: string;
  end?: string;
  repeat?: string;
  repeatDows?: number[];
  monthlyMode?: string;
  repeatUntil?: string;
  exdates?: string[];
  reminder?: number;
  updatedAt?: string;
};

export type DanceGenre = {
  genre: string;
  place: string;
  start: string;
  end: string;
  time: string;
};
export type DanceDay = { date: string; genres: DanceGenre[]; sheetUrl?: string };

const BYDAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^(\d{1,2}):(\d{2})$/;

/* ---------- 日付の小道具（すべて UTC の日付として計算し、TZ を混ぜない） ---------- */

function parseYmd(s: string): Date | null {
  if (!YMD.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  // 2026-02-30 のような無い日付は弾く
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t : null;
}
const pad = (n: number) => String(n).padStart(2, '0');
const ymdOf = (t: Date) =>
  `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
const addDays = (t: Date, n: number) => new Date(t.getTime() + n * 86400000);
const compact = (ymd: string) => ymd.replace(/-/g, '');

/** 'HH:MM' を分に。読めなければ null */
function minutesOf(s: string | undefined): number | null {
  const m = HM.exec((s || '').trim());
  if (!m) return null;
  const h = +m[1], mi = +m[2];
  return h <= 23 && mi <= 59 ? h * 60 + mi : null;
}
const hhmmss = (min: number) => `${pad(Math.floor(min / 60))}${pad(min % 60)}00`;

/* ---------- テキスト ---------- */

/** RFC 5545 の TEXT エスケープ */
export function escapeText(s: string): string {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/**
 * 75 オクテットで折り返す。続きの行は空白1つで始まるので、
 * 実質 74 オクテットぶんしか入らない。マルチバイト文字の
 * 途中で切らないよう、文字単位で数える。
 */
export function foldLine(line: string): string {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const out: string[] = [];
  let cur = '', curBytes = 0, limit = 75;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    if (curBytes + b > limit) {
      out.push(cur);
      cur = ' ' + ch;
      curBytes = 1 + b;
      limit = 75;
    } else {
      cur += ch;
      curBytes += b;
    }
  }
  out.push(cur);
  return out.join('\r\n');
}

/** UID に使える形に均す（空白と改行を持ち込まない） */
function uidOf(raw: string): string {
  const s = String(raw || '').replace(/[^\w.:@-]/g, '-').slice(0, 120);
  return (s || 'event') + '@our-memories';
}

/* ---------- くり返し ---------- */

/** 毎月 第N曜日か。最終週は -1（アプリの calNthIndex と同じ約束） */
function nthIndex(t: Date): number {
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return t.getUTCDate() + 7 > last ? -1 : Math.ceil(t.getUTCDate() / 7);
}

/**
 * 週のくり返しで、実際に最初に当たる日。
 * アプリは「開始日より前の曜日は出さない」ので、開始日の曜日が
 * 選ばれていないと開始日そのものは予定になりません。iCalendar は
 * DTSTART を必ず1回目として扱うため、DTSTART を最初の該当日に
 * ずらして、余分な1回が出ないようにします。
 */
function firstWeekly(base: Date, dows: number[]): Date {
  for (let i = 0; i < 7; i++) {
    const d = addDays(base, i);
    if (dows.includes(d.getUTCDay())) return d;
  }
  return base;
}

function rruleOf(ev: CalEvent, base: Date, allDay: boolean): string | null {
  const parts: string[] = [];
  switch (ev.repeat) {
    case 'daily':
      parts.push('FREQ=DAILY');
      break;
    case 'weekly':
    case 'biweekly': {
      const dows = (ev.repeatDows || []).filter(d => d >= 0 && d <= 6);
      const use = dows.length ? [...new Set(dows)].sort((a, b) => a - b) : [base.getUTCDay()];
      parts.push('FREQ=WEEKLY');
      if (ev.repeat === 'biweekly') parts.push('INTERVAL=2');
      // アプリの週は月曜始まり。隔週の数え方を合わせるために明示する
      parts.push('WKST=MO');
      parts.push('BYDAY=' + use.map(d => BYDAY[d]).join(','));
      break;
    }
    case 'monthly':
      parts.push('FREQ=MONTHLY');
      if (ev.monthlyMode === 'nth') {
        parts.push(`BYDAY=${nthIndex(base)}${BYDAY[base.getUTCDay()]}`);
      } else {
        parts.push(`BYMONTHDAY=${base.getUTCDate()}`);
      }
      break;
    case 'yearly': {
      parts.push('FREQ=YEARLY');
      // 2/29 の予定は平年は 2/28 に出すのがアプリの約束。
      // BYMONTHDAY=29 だと平年は消えてしまうので、2月の最終日にする
      if (base.getUTCMonth() === 1 && base.getUTCDate() === 29) {
        parts.push('BYMONTH=2', 'BYMONTHDAY=-1');
      }
      break;
    }
    default:
      return null;
  }
  const until = ev.repeatUntil && parseYmd(ev.repeatUntil) ? ev.repeatUntil : '';
  if (until) {
    // 終了日は「その日まで含む」。時刻つき（TZID つき）の DTSTART に
    // 対して UNTIL は UTC で書く決まりなので、その日の終わり
    // 23:59:59 JST = 14:59:59 UTC にする
    parts.push(allDay ? `UNTIL=${compact(until)}` : `UNTIL=${compact(until)}T145959Z`);
  }
  return parts.join(';');
}

/* ---------- VEVENT ---------- */

type Opts = {
  now: Date;            // DTSTAMP 用
  rangeStart: string;   // これより前に終わった予定は出さない (YYYY-MM-DD)
  genre?: string;       // 練習をこのジャンルだけに絞る（空なら全部）
};

const dtstampOf = (now: Date) =>
  now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

function eventLines(ev: CalEvent, opts: Opts): string[] | null {
  const base = ev.date ? parseYmd(ev.date) : null;
  if (!base) return null;
  const endParsed = ev.endDate ? parseYmd(ev.endDate) : null;
  const endDate = endParsed && endParsed >= base ? endParsed : base;
  const span = Math.round((endDate.getTime() - base.getTime()) / 86400000);

  const startMin = minutesOf(ev.start);
  // 開始時刻が読めない予定は終日として出す（アプリの正規化と同じ寄せ方）
  const allDay = ev.allDay === true || startMin === null;
  const repeat = ev.repeat && ev.repeat !== 'none' ? ev.repeat : 'none';

  // 範囲の切り方: くり返しは終了日が範囲開始より前なら出さない。
  // 単発は終わりが範囲開始より前なら出さない
  if (repeat !== 'none') {
    if (ev.repeatUntil && YMD.test(ev.repeatUntil) && ev.repeatUntil < opts.rangeStart) return null;
  } else if (ymdOf(endDate) < opts.rangeStart) {
    return null;
  }

  const lines: string[] = ['BEGIN:VEVENT', `UID:${uidOf(ev.id || '')}`];
  lines.push(`DTSTAMP:${dtstampOf(opts.now)}`);
  if (ev.updatedAt) {
    const u = new Date(ev.updatedAt);
    if (!isNaN(u.getTime())) lines.push(`LAST-MODIFIED:${dtstampOf(u)}`);
  }

  // 週のくり返しだけ DTSTART が最初の該当日にずれることがある
  let first = base;
  if (repeat === 'weekly' || repeat === 'biweekly') {
    const dows = (ev.repeatDows || []).filter(d => d >= 0 && d <= 6);
    first = firstWeekly(base, dows.length ? dows : [base.getUTCDay()]);
  }

  if (allDay) {
    lines.push(`DTSTART;VALUE=DATE:${compact(ymdOf(first))}`);
    // 終日の DTEND は「終わりの翌日」（排他）
    lines.push(`DTEND;VALUE=DATE:${compact(ymdOf(addDays(first, span + 1)))}`);
  } else {
    const sMin = startMin as number;
    const eMinRaw = minutesOf(ev.end);
    // 終了が無ければ1時間。同じ日で終了が開始以前なら翌日にまたぐ扱い
    // （22:00〜翌02:00 を endDate 同じで持っている古いデータ対策）
    let eDay = addDays(first, span);
    let eMin = eMinRaw === null ? sMin + 60 : eMinRaw;
    if (eMin >= 1440) { eDay = addDays(eDay, 1); eMin -= 1440; }
    if (span === 0 && eMinRaw !== null && eMin <= sMin) eDay = addDays(eDay, 1);
    lines.push(`DTSTART;TZID=Asia/Tokyo:${compact(ymdOf(first))}T${hhmmss(sMin)}`);
    lines.push(`DTEND;TZID=Asia/Tokyo:${compact(ymdOf(eDay))}T${hhmmss(eMin)}`);
  }

  const rrule = repeat !== 'none' ? rruleOf(ev, base, allDay) : null;
  if (rrule) lines.push(`RRULE:${rrule}`);

  const exdates = (ev.exdates || []).filter(d => YMD.test(d) && parseYmd(d));
  if (exdates.length) {
    if (allDay) {
      lines.push(`EXDATE;VALUE=DATE:${exdates.map(compact).join(',')}`);
    } else {
      const sMin = startMin as number;
      lines.push(
        `EXDATE;TZID=Asia/Tokyo:${exdates.map(d => `${compact(d)}T${hhmmss(sMin)}`).join(',')}`);
    }
  }

  lines.push(`SUMMARY:${escapeText(ev.title || '（名前のない予定）')}`);
  if (ev.location) lines.push(`LOCATION:${escapeText(ev.location)}`);
  if (ev.note) lines.push(`DESCRIPTION:${escapeText(ev.note)}`);

  const reminder = typeof ev.reminder === 'number' ? Math.floor(ev.reminder) : 0;
  if (reminder > 0) {
    lines.push('BEGIN:VALARM', 'ACTION:DISPLAY',
      `DESCRIPTION:${escapeText(ev.title || '予定')}`,
      `TRIGGER:-PT${reminder}M`, 'END:VALARM');
  }
  lines.push('END:VEVENT');
  return lines;
}

/** 練習1日ぶん。ジャンルごとに1件にする（場所と時間が違うため） */
function danceLines(day: DanceDay, opts: Opts): string[][] {
  if (!parseYmd(day.date) || day.date < opts.rangeStart) return [];
  const out: string[][] = [];
  for (const g of day.genres || []) {
    if (opts.genre && g.genre !== opts.genre) continue;
    const sMin = minutesOf(g.start);
    const eMin = minutesOf(g.end);
    const lines: string[] = [
      'BEGIN:VEVENT',
      `UID:${uidOf(`dance:${day.date}:${g.genre}`)}`,
      `DTSTAMP:${dtstampOf(opts.now)}`
    ];
    if (sMin === null) {
      lines.push(`DTSTART;VALUE=DATE:${compact(day.date)}`);
      lines.push(`DTEND;VALUE=DATE:${compact(ymdOf(addDays(parseYmd(day.date) as Date, 1)))}`);
    } else {
      const endDay = eMin !== null && eMin <= sMin
        ? ymdOf(addDays(parseYmd(day.date) as Date, 1)) : day.date;
      lines.push(`DTSTART;TZID=Asia/Tokyo:${compact(day.date)}T${hhmmss(sMin)}`);
      lines.push(`DTEND;TZID=Asia/Tokyo:${compact(endDay)}T${hhmmss(eMin === null ? sMin + 180 : eMin)}`);
    }
    lines.push(`SUMMARY:${escapeText(`eagle（${g.genre}）`)}`);
    if (g.place) lines.push(`LOCATION:${escapeText(g.place)}`);
    const desc = [g.time ? `時間: ${g.time}` : '', day.sheetUrl || '']
      .filter(Boolean).join('\n');
    if (desc) lines.push(`DESCRIPTION:${escapeText(desc)}`);
    lines.push('END:VEVENT');
    out.push(lines);
  }
  return out;
}

/* ---------- VCALENDAR ---------- */

const VTIMEZONE = [
  'BEGIN:VTIMEZONE',
  'TZID:Asia/Tokyo',
  'BEGIN:STANDARD',
  'DTSTART:19700101T000000',
  'TZOFFSETFROM:+0900',
  'TZOFFSETTO:+0900',
  'TZNAME:JST',
  'END:STANDARD',
  'END:VTIMEZONE'
];

export function buildCalendar(
  events: CalEvent[],
  danceDays: DanceDay[],
  opts: Opts
): string {
  const body: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Our Memories//ical-feed//JA',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:Our Memories',
    'X-WR-TIMEZONE:Asia/Tokyo',
    // 購読側に「1時間ごとに取りに来て」と伝える（最終的には購読側次第）
    'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
    'X-PUBLISHED-TTL:PT1H',
    ...VTIMEZONE
  ];
  for (const ev of events || []) {
    const lines = eventLines(ev, opts);
    if (lines) body.push(...lines);
  }
  for (const day of danceDays || []) {
    for (const lines of danceLines(day, opts)) body.push(...lines);
  }
  body.push('END:VCALENDAR');
  return body.map(foldLine).join('\r\n') + '\r\n';
}

/** 合言葉の比較。長さや中身で処理時間が変わらないよう、両方を
 *  ハッシュ化してから比べる（定数時間比較） */
export async function tokenMatches(given: string, expected: string): Promise<boolean> {
  if (!expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(given || '')),
    crypto.subtle.digest('SHA-256', enc.encode(expected))
  ]);
  const va = new Uint8Array(a), vb = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}
