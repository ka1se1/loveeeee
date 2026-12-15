// ============================================================
//  統合タイムラインの純ロジック（DOM・DBに触らない）
//  diaries / replies / voices を表示だけ時系列マージします。
//  DB の形は変えません。単体テストしやすいよう分けてあります。
// ============================================================

/* 同じ時刻に並んだときの安定した順序。
   本文→その返信→ボイス、最後は id で決め、描き直しても揺れません。 */
const KIND_ORDER = { diary: 0, reply: 1, voice: 2 };

function timeOf(value) {
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? 0 : t;
}

/**
 * メッセージ・返信・ボイスを古い順に1本へまとめる。
 * replies には引用表示用に親 diary を付ける（見つからなければ parent: null）。
 */
export function mergeTimeline(diaries = [], replies = [], voices = []) {
  const diaryById = new Map((diaries || []).map(d => [d.id, d]));
  const items = [
    ...(diaries || []).map(row => ({ kind: 'diary', row, at: row.created_at })),
    ...(replies || []).map(row => ({
      kind: 'reply', row, parent: diaryById.get(row.diary_id) || null, at: row.created_at
    })),
    ...(voices || []).map(row => ({ kind: 'voice', row, at: row.created_at }))
  ];
  return items.sort((a, b) =>
    timeOf(a.at) - timeOf(b.at) ||
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
    String(a.row.id).localeCompare(String(b.row.id)));
}

/** 遡り表示（ページング）。件数はマージ後の総数で数えます。 */
export function pageSlice(items, showing) {
  const all = items || [];
  const take = Math.max(0, Math.min(showing, all.length));
  const shown = all.slice(all.length - take);
  return { shown, hidden: all.length - shown.length };
}

/** 写真検索の件数表示。検索中は「○件ヒット」、それ以外は全枚数。 */
export function photoSearchLabel(query, filteredCount, totalCount) {
  if (!totalCount) return '';
  return query ? `${filteredCount}件ヒット` : `全${totalCount}枚`;
}
