// ============================================================
//  予定名の候補（DOM・DBに触らない純ロジック）
//  過去の予定からタイトルを集計するところだけをここに置き、
//  tools/title-suggest.test.mjs で単体テストできるようにします。
// ============================================================

export const SUGGEST_MAX = 8;

/** 同じ予定名かどうかの見くらべ用。前後の空白・全角半角・大文字小文字の差は無視する */
export function titleKey(s) {
  return String(s == null ? '' : s).normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** 絞り込み用。変換前の「でぃ」でも「ディナー」に当たるよう、カタカナをひらがなに寄せる */
function searchKey(s) {
  return titleKey(s).replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

/** いつ使ったか。入力した日時が無い古い予定は、予定の日付で代用する */
function usedAt(ev) {
  return String(ev.createdAt || ev.date || '');
}

/**
 * 予定名の候補を、使った回数の多い順（同数なら直近に使った順）で返す。
 * くり返しの予定は、何回分あっても1回と数える。
 * @returns {{title: string, count: number, last: object}[]} last は同じ名前の直近の予定
 */
export function suggestTitles(events, query = '', limit = SUGGEST_MAX) {
  const byKey = new Map();
  (Array.isArray(events) ? events : []).forEach(ev => {
    const key = ev ? titleKey(ev.title) : '';
    if (!key) return;
    const hit = byKey.get(key);
    if (!hit) { byKey.set(key, { count: 1, last: ev }); return; }
    hit.count++;
    if (usedAt(ev) >= usedAt(hit.last)) hit.last = ev;
  });

  const q = searchKey(query);
  return [...byKey.values()]
    .map(x => ({ title: String(x.last.title).trim(), count: x.count, last: x.last }))
    .filter(x => !q || searchKey(x.title).includes(q))
    .sort((a, b) => {
      if (a.count !== b.count) return b.count - a.count;
      const ua = usedAt(a.last), ub = usedAt(b.last);
      return ua < ub ? 1 : ua > ub ? -1 : 0;
    })
    .slice(0, limit);
}
