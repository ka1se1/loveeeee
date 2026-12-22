// ============================================================
//  カレンダーの純ロジック（DOM・DBに触らない）
//  日付計算と、くり返し予定の展開だけをここに置き、
//  tools/calendar-core.test.mjs で単体テストできるようにします。
// ============================================================

export const WEEK_START = 1; // 0=日曜 / 1=月曜
export const DOW_ORDER = [0, 1, 2, 3, 4, 5, 6].map(i => (i + WEEK_START) % 7);

const pad = n => String(n).padStart(2, '0');

export function ymd(d) {
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

export function parseYmd(s) {
  const p = String(s).split('-').map(Number);
  return new Date(p[0], (p[1] || 1) - 1, p[2] || 1);
}

export function addDays(d, n) {
  const x = new Date(d.getTime());
  x.setDate(x.getDate() + n);
  return x;
}

export function diffDays(a, b) {
  return Math.round((parseYmd(b) - parseYmd(a)) / 86400000);
}

export function todayYmd() {
  return ymd(new Date());
}

export function minutesOf(t) {
  const p = String(t || '0:00').split(':');
  return (+p[0]) * 60 + (+p[1] || 0);
}

/** その日が週の何列めか */
export function colOf(d, weekStartDay = WEEK_START) {
  return (d.getDay() - weekStartDay + 7) % 7;
}

/** その日を含む週の初日 */
export function weekStart(d, weekStartDay = WEEK_START) {
  return addDays(d, -colOf(d, weekStartDay));
}

/** その月の第何週めか。最終週なら -1（第5◯曜 = 最終◯曜として扱う） */
export function nthIndex(d) {
  const lastDate = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  return (d.getDate() + 7 > lastDate) ? -1 : Math.ceil(d.getDate() / 7);
}

export function nthWeekday(y, m, dow, nth) {
  if (nth > 0) {
    const first = new Date(y, m, 1);
    const off = (dow - first.getDay() + 7) % 7;
    const d = new Date(y, m, 1 + off + (nth - 1) * 7);
    return d.getMonth() === m ? d : null;
  }
  const last = new Date(y, m + 1, 0);
  const off = (last.getDay() - dow + 7) % 7;
  return new Date(y, m, last.getDate() - off);
}

function isValidDate(d) {
  return d instanceof Date && !Number.isNaN(d.getTime());
}

function pushOccurrence(out, ev, startDate, span, from, to) {
  const s = startDate;
  const e = addDays(startDate, span);
  if (e < from || s > to) return;
  const sy = ymd(s);
  if (Array.isArray(ev.exdates) && ev.exdates.indexOf(sy) !== -1) return;
  out.push({ ev, sYmd: sy, eYmd: ymd(e), s, e });
}

/**
 * 予定一覧を指定期間ぶんの occurrence に展開する。
 * フィルタ（ラベル・メンバー・検索）は呼び出し側で済ませて渡す。
 */
export function expandOccurrences(events, fromStr, toStr, weekStartDay = WEEK_START) {
  const from = parseYmd(fromStr);
  const to = parseYmd(toStr);
  if (!isValidDate(from) || !isValidDate(to) || from > to) return [];

  const out = [];
  // くり返しを展開する回数の上限。見る期間ぶんは必ず回す
  const rangeDays = Math.max(0, diffDays(fromStr, toStr));

  (events || []).forEach(ev => {
    if (!ev || !ev.date) return;
    const base = parseYmd(ev.date);
    if (!isValidDate(base)) return;
    const endDate = ev.endDate && ev.endDate >= ev.date ? ev.endDate : ev.date;
    const span = Math.max(0, diffDays(ev.date, endDate));
    const until = ev.repeatUntil ? parseYmd(ev.repeatUntil) : null;
    const limit = until && isValidDate(until) && until < to ? until : to;
    const guardStart = addDays(from, -span);
    let cur;
    let g = 0;

    switch (ev.repeat) {
      case 'daily':
        cur = base < guardStart ? new Date(guardStart.getTime()) : new Date(base.getTime());
        while (cur <= limit && g++ < rangeDays + span + 400) {
          if (cur >= base) pushOccurrence(out, ev, cur, span, from, to);
          cur = addDays(cur, 1);
        }
        break;

      case 'weekly':
      case 'biweekly': {
        const step = ev.repeat === 'weekly' ? 7 : 14;
        const repeatDows = Array.isArray(ev.repeatDows)
          ? ev.repeatDows.filter(d => d >= 0 && d <= 6)
          : [];
        const dows = repeatDows.length ? repeatDows : [base.getDay()];
        let wk = weekStart(base, weekStartDay);
        const wkGuard = addDays(guardStart, -6);
        if (wk < wkGuard) {
          const k = Math.floor((wkGuard - wk) / (step * 86400000));
          wk = addDays(wk, k * step);
        }
        while (wk <= limit && g++ < rangeDays / 7 + 400) {
          for (let di = 0; di < dows.length; di++) {
            const d = addDays(wk, (dows[di] - weekStartDay + 7) % 7);
            if (d >= base && d <= limit) pushOccurrence(out, ev, d, span, from, to);
          }
          wk = addDays(wk, step);
        }
        break;
      }

      case 'monthly': {
        const months = (to.getFullYear() - from.getFullYear()) * 12 +
          (to.getMonth() - from.getMonth()) + 3;
        if (ev.monthlyMode === 'nth') {
          const dow = base.getDay();
          const nth = nthIndex(base);
          for (let i = -1; i < months; i++) {
            const ref = new Date(from.getFullYear(), from.getMonth() + i, 1);
            const d = nthWeekday(ref.getFullYear(), ref.getMonth(), dow, nth);
            if (!d || d < base || d > limit) continue;
            pushOccurrence(out, ev, d, span, from, to);
            if (d > to) break;
          }
        } else {
          const dm = base.getDate();
          const y = from.getFullYear();
          const m = from.getMonth() - 1;
          for (let i = 0; i < months; i++) {
            const d = new Date(y, m + i, dm);
            if (d.getDate() !== dm) continue;
            if (d < base || d > limit) continue;
            pushOccurrence(out, ev, d, span, from, to);
            if (d > to) break;
          }
        }
        break;
      }

      case 'yearly':
        for (let y = from.getFullYear() - 1; y <= to.getFullYear() + 1; y++) {
          let d = new Date(y, base.getMonth(), base.getDate());
          // 2/29 の予定は、平年は 2/28 に出す（3/1 にずれないように）
          if (d.getMonth() !== base.getMonth()) d = new Date(y, base.getMonth() + 1, 0);
          if (d < base || d > limit) continue;
          pushOccurrence(out, ev, d, span, from, to);
        }
        break;

      case 'none':
      default:
        pushOccurrence(out, ev, base, span, from, to);
        break;
    }
  });

  return out;
}

/** 月表示のレーン配置や一覧で使う並び順（長い予定を先に） */
export function sortOccurrences(a, b) {
  const da = diffDays(a.sYmd, a.eYmd);
  const db = diffDays(b.sYmd, b.eYmd);
  if (da !== db) return db - da;
  if (a.sYmd !== b.sYmd) return a.sYmd < b.sYmd ? -1 : 1;
  const aa = a.ev.allDay ? 0 : 1;
  const bb = b.ev.allDay ? 0 : 1;
  if (aa !== bb) return aa - bb;
  return minutesOf(a.ev.start) - minutesOf(b.ev.start);
}

/* ============================================================
   リマインダー一覧に残すか
   サーバーは10分おきに見にくるので、時刻を過ぎた瞬間に外すと、
   見にくる前に消えて届きません。過ぎてからもしばらく残します
   （二度送らないのはサーバー側の notify_log が担保します）。
   ============================================================ */
export const REMINDER_KEEP_MS = 60 * 60 * 1000;

/** fire: 知らせる時刻(ms) / now: いま(ms) / ev: その予定 */
export function keepReminder(fire, now, ev) {
  if (!Number.isFinite(fire)) return false;
  if (fire > now) return true;
  if (now - fire >= REMINDER_KEEP_MS) return false;
  // 時刻が過ぎてから作った・変えた予定は、いまさら知らせない。
  // 作成・変更の時刻が無い古い予定は、残すほうに倒す
  return ![ev && ev.createdAt, ev && ev.updatedAt].some(t => Date.parse(t || '') > fire);
}

/* ============================================================
   未保存の変更と、サーバーの内容を合わせる
   方針: 自分の未保存分を優先する。ただし優先するのは自分が
   変えた項目だけで、触っていない項目は相手の内容を採ります。
   ============================================================ */

/** キーの順番によらない JSON。jsonb は保存するとキーの順番が変わる */
export function stableJson(v) {
  if (Array.isArray(v)) return '[' + v.map(x => stableJson(x) ?? 'null').join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().filter(k => v[k] !== undefined)
      .map(k => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

// ふたりが別々に足していくもの。丸ごと置きかえず、増減だけを合わせる
const LIST_KEYS = ['comments', 'photos', 'exdates'];

function mergeList(base, mine, theirs) {
  const arr = x => (Array.isArray(x) ? x : []);
  const b = new Set(arr(base).map(stableJson));
  const m = new Set(arr(mine).map(stableJson));
  const t = new Set(arr(theirs).map(stableJson));
  return [
    ...arr(theirs).filter(x => !(b.has(stableJson(x)) && !m.has(stableJson(x)))),
    ...arr(mine).filter(x => !b.has(stableJson(x)) && !t.has(stableJson(x)))
  ];
}

/** base: 最後に保存できていた内容（無ければ null） / mine: 手元 / theirs: サーバー */
export function mergeEvent(base, mine, theirs) {
  const b = base || {};
  const out = { ...theirs };
  for (const k of new Set([...Object.keys(b), ...Object.keys(mine)])) {
    if (stableJson(mine[k]) === stableJson(b[k])) continue;   // 自分は触っていない
    if (LIST_KEYS.includes(k)) out[k] = mergeList(b[k], mine[k], theirs[k]);
    else if (mine[k] === undefined) delete out[k];
    else out[k] = mine[k];
  }
  return out;
}

/**
 * 取り直した rows に、手元の未保存分を重ねる。
 * snapshot は「最後に保存できていた内容」（id → stableJson）。
 * 返り値の dirty が true なら、まだ送るものが残っている。
 * revived は、相手が消したが未保存の変更があるので残した予定。
 */
export function reconcileEvents(events, snapshot, rows) {
  const local = new Map(events.map(e => [e.id, e]));
  const onServer = new Set(rows.map(r => r.id));
  const next = [];
  const saved = new Map();
  const revived = [];
  let dirty = false;

  for (const row of rows) {
    const rowJson = stableJson(row);
    const base = snapshot.get(row.id);
    const mine = local.get(row.id);
    saved.set(row.id, rowJson);
    if (!mine) {
      // 保存済みだったのに手元に無い＝まだ送れていない削除
      if (base !== undefined) dirty = true;
      else next.push(row);
    } else if (stableJson(mine) === base) {
      next.push(row);
    } else {
      const merged = mergeEvent(base === undefined ? null : JSON.parse(base), mine, row);
      if (stableJson(merged) !== rowJson) dirty = true;
      next.push(merged);
    }
  }
  for (const ev of events) {
    if (onServer.has(ev.id)) continue;
    const base = snapshot.get(ev.id);
    if (stableJson(ev) === base) continue;   // 変更なし＝相手が消した
    next.push(ev);
    dirty = true;
    if (base !== undefined) revived.push(ev);
  }
  return { events: next, snapshot: saved, dirty, revived };
}
