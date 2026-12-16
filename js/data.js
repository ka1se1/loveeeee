// ============================================================
//  データ層
//  ・保存は「変わった1行だけ」。全部まとめて上書きすることは二度としない。
//  ・リアルタイムは INSERT / UPDATE / DELETE を配列に差分で当てる。
//  ・添字ではなく id で消す。並びが変わっても違うものを消さない。
// ============================================================
import { db, userId } from './supabase.js';

/** 画面が見ているデータ。中身は入れ替えず、常に同じ配列を使いまわす */
export const state = {
  photos: [],
  diaries: [],
  replies: [],      // { id, diary_id, ... }
  shops: [],
  shopLikes: [],    // { shop_id, user_id }
  voices: [],
  anniversaries: [],
  settings: {},     // { labels: [...], members: [...] }
  love: 0
};

// ---------- ごく小さな購読の仕組み ----------
const listeners = new Map();
export function on(key, fn) {
  if (!listeners.has(key)) listeners.set(key, new Set());
  listeners.get(key).add(fn);
}
export function emit(key, payload) {
  (listeners.get(key) || []).forEach(fn => {
    try { fn(payload); } catch (e) { console.error('描画に失敗:', key, e); }
  });
}

// ---------- 共通の読み書き ----------
function byNewest(a, b) {
  const d = new Date(b.created_at) - new Date(a.created_at);
  return d || String(b.id || '').localeCompare(String(a.id || ''));
}
/* 同じ時刻の行がページ境界に来ても落とさないよう、時刻+idで比べる */
function isOlderThan(row, boundary) {
  return row.created_at < boundary.created_at ||
    (row.created_at === boundary.created_at &&
      String(row.id || '') < String(boundary.id || ''));
}
function oldestRow(rows) {
  return rows.reduce((min, r) => (isOlderThan(r, min) ? r : min), rows[0]);
}

/* 取得する列は画面が使うものだけに絞る。
   メッセージ系は件数が増え続けるので、最初は直近ぶんだけ取り、
   遡るときに loadOlderMessages() で足していく（全件取得はしない）。 */
const COLUMNS = {
  photos: 'id, full_path, thumb_path, orig_url, w, h, author_name, created_by, created_at',
  diaries: 'id, author, content, created_by, created_at',
  replies: 'id, diary_id, author, content, created_by, created_at',
  shops: 'id, name, note, insta, created_by, created_at',
  shop_likes: 'shop_id, user_id',
  voices: 'id, author, path, duration_ms, created_by, created_at',
  anniversaries: 'id, title, date, type, created_by, created_at',
  settings: 'key, value'
};
const MESSAGE_PAGE = 300;   // 最初に取る直近の件数（テーブルごと）
const OLDER_PAGE = 200;     // 遡るときの1回ぶん

async function selectAll(table, order = 'created_at') {
  const { data, error } = await db.from(table)
    .select(COLUMNS[table] || '*').order(order, { ascending: false });
  if (error) throw error;
  return data || [];
}

async function selectRecent(table, limit) {
  // 1件多く取って、続きがあるかどうかを確定させる
  const { data, error } = await db.from(table)
    .select(COLUMNS[table]).order('created_at', { ascending: false })
    .order('id', { ascending: false }).limit(limit + 1);
  if (error) throw error;
  const rows = data || [];
  return { rows: rows.slice(0, limit), hasMore: rows.length > limit };
}

/* メッセージ履歴の続きがサーバーにあるか（テーブルごと） */
export const history = {
  hasMore: false,
  loading: false,
  byTable: { diaries: false, replies: false, voices: false }
};

function syncHistoryFlag() {
  history.hasMore = Object.values(history.byTable).some(Boolean);
}

/** 取り直した直近ぶんに、既に遡って読み込んだ古いぶんを残して合流させる。
   直近ぶんで全件取れているときは、消えた行を残さないよう合流しない。 */
function mergeRecent(arr, recent, hasMore) {
  if (!hasMore || !recent.length) return [...recent].sort(byNewest);
  const ids = new Set(recent.map(r => r.id));
  const boundary = oldestRow(recent);
  const older = arr.filter(r => !ids.has(r.id) && isOlderThan(r, boundary));
  return [...recent, ...older].sort(byNewest);
}

/** テーブルごとに、手元の一番古い行より前を追加で読み込む */
export async function loadOlderMessages() {
  if (history.loading || !history.hasMore) return false;
  history.loading = true;
  try {
    const tables = [
      ['diaries', state.diaries],
      ['replies', state.replies],
      ['voices', state.voices]
    ];
    await Promise.all(tables.map(async ([table, arr]) => {
      if (!history.byTable[table] || !arr.length) {
        history.byTable[table] = false;
        return;
      }
      const cursor = oldestRow(arr);
      // 境界と同じ時刻の行も拾う（lt だけだと、その時刻の残りが落ちる）
      const [olderRes, sameRes] = await Promise.all([
        db.from(table).select(COLUMNS[table])
          .lt('created_at', cursor.created_at)
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .limit(OLDER_PAGE + 1),
        db.from(table).select(COLUMNS[table])
          .eq('created_at', cursor.created_at)
          .order('id', { ascending: false })
      ]);
      if (olderRes.error) throw olderRes.error;
      if (sameRes.error) throw sameRes.error;
      const rows = [
        ...(sameRes.data || []).filter(r => isOlderThan(r, cursor)),
        ...(olderRes.data || [])
      ].sort(byNewest);
      history.byTable[table] = rows.length > OLDER_PAGE;
      const ids = new Set(arr.map(r => r.id));
      rows.slice(0, OLDER_PAGE).forEach(r => { if (!ids.has(r.id)) arr.push(r); });
      arr.sort(byNewest);
    }));
    syncHistoryFlag();
    return true;
  } finally {
    history.loading = false;
  }
}

/** 配列の中身だけ入れ替える（参照を保つ） */
function replace(arr, next) { arr.length = 0; arr.push(...next); }

/* 最後にサーバーから取り直した時刻。
   リアルタイムが切れているあいだの変更は届かないので、
   繋ぎ直したときと、画面に戻ってきたときに取り直します。 */
let lastSync = 0;
export function syncedAt() { return lastSync; }

let resyncing = false;

/** サーバーから全部取り直して、画面に描き直させる */
export async function resync() {
  if (resyncing || Date.now() - lastSync < 3000) return;   // 連続でばたついても1回にする
  resyncing = true;
  try {
    await loadAll();
    emit('resync');
  } catch (e) {
    console.warn('取り直せませんでした', e);
  } finally {
    resyncing = false;
  }
}

/** 失敗したら投げる。以前は失敗を捨てて空の配列を返していたので、
 *  一時的に読めなかっただけで、記念日や設定（ラベル・スプレッドシートの
 *  一覧など）が手元から消えていました。投げれば、何も置きかえません */
function rows(r) {
  if (r.error) throw r.error;
  return r.data || [];
}

export async function loadAll() {
  const [photos, diaries, replies, shops, likes, voices, anniversaries, settings, counter] =
    await Promise.all([
      selectAll('photos'),
      selectRecent('diaries', MESSAGE_PAGE),
      selectRecent('replies', MESSAGE_PAGE),
      selectAll('shops'),
      db.from('shop_likes').select(COLUMNS.shop_likes).then(rows),
      selectRecent('voices', MESSAGE_PAGE),
      db.from('anniversaries').select(COLUMNS.anniversaries).then(rows),
      db.from('settings').select(COLUMNS.settings).then(rows),
      db.from('counters').select('value').eq('key', 'love').maybeSingle()
        .then(r => { if (r.error) throw r.error; return r.data; })
    ]);

  // 遡って最後まで読み込んだテーブルは、取り直しても「続きあり」に戻さない
  const prevByTable = { ...history.byTable };
  const stillHasMore = (table, arr, recent) => {
    if (!recent.hasMore) return false;
    if (prevByTable[table] || !recent.rows.length) return true;
    const boundary = oldestRow(recent.rows);
    return !arr.some(r => isOlderThan(r, boundary));
  };
  history.byTable = {
    diaries: stillHasMore('diaries', state.diaries, diaries),
    replies: stillHasMore('replies', state.replies, replies),
    voices: stillHasMore('voices', state.voices, voices)
  };
  syncHistoryFlag();
  replace(state.photos, photos);
  replace(state.diaries, mergeRecent(state.diaries, diaries.rows, diaries.hasMore));
  replace(state.replies, mergeRecent(state.replies, replies.rows, replies.hasMore));
  replace(state.shops, shops);
  replace(state.shopLikes, likes);
  replace(state.voices, mergeRecent(state.voices, voices.rows, voices.hasMore));
  replace(state.anniversaries, anniversaries);
  state.settings = Object.fromEntries(settings.map(s => [s.key, s.value]));
  state.love = counter ? Number(counter.value) : 0;
  lastSync = Date.now();
}

// ---------- 写真 ----------
export async function addPhotos(rows) {
  const { data, error } = await db.from('photos').insert(rows).select();
  if (error) throw error;
  return data;
}
export async function updatePhoto(id, patch) {
  const { error } = await db.from('photos').update(patch).eq('id', id);
  if (error) throw error;
}
export async function removePhoto(id) {
  const { error } = await db.from('photos').delete().eq('id', id);
  if (error) throw error;
}

// ---------- メッセージ ----------
export async function addDiary(row) {
  const { data, error } = await db.from('diaries').insert(row).select().single();
  if (error) throw error;
  return data;
}
export async function removeDiary(id) {
  const { error } = await db.from('diaries').delete().eq('id', id);
  if (error) throw error;
}
export async function addReply(row) {
  const { data, error } = await db.from('replies').insert(row).select().single();
  if (error) throw error;
  return data;
}
export async function removeReply(id) {
  const { error } = await db.from('replies').delete().eq('id', id);
  if (error) throw error;
}

// ---------- お店 ----------
export async function saveShop(row) {
  const { data, error } = await db.from('shops').upsert(row).select().single();
  if (error) throw error;
  return data;
}
export async function removeShop(id) {
  const { error } = await db.from('shops').delete().eq('id', id);
  if (error) throw error;
}
/** いいねは行の追加/削除。配列の読み書きではないので同時押しでも消えない */
export async function toggleLike(shopId, liked) {
  if (liked) {
    const { error } = await db.from('shop_likes').delete()
      .eq('shop_id', shopId).eq('user_id', userId);
    if (error) throw error;
  } else {
    const { error } = await db.from('shop_likes')
      .upsert({ shop_id: shopId, user_id: userId });
    if (error) throw error;
  }
}

// ---------- ボイス ----------
export async function addVoice(row) {
  const { data, error } = await db.from('voices').insert(row).select().single();
  if (error) throw error;
  return data;
}
export async function removeVoice(id) {
  const { error } = await db.from('voices').delete().eq('id', id);
  if (error) throw error;
}

// ---------- 予定 ----------
export async function upsertEvent(ev) {
  const { error } = await db.from('events')
    .upsert({ id: ev.id, data: ev, updated_by: userId, updated_at: new Date().toISOString() });
  if (error) throw error;
}
export async function deleteEventRow(id) {
  const { error } = await db.from('events').delete().eq('id', id);
  if (error) throw error;
}
export async function loadEvents() {
  const { data, error } = await db.from('events').select('data');
  if (error) throw error;
  return (data || []).map(r => r.data);
}

// ---------- 記念日 ----------
export async function addAnniversary(row) {
  const { data, error } = await db.from('anniversaries').insert(row).select().single();
  if (error) throw error;
  return data;
}
export async function removeAnniversary(id) {
  const { error } = await db.from('anniversaries').delete().eq('id', id);
  if (error) throw error;
}

// ---------- 設定（ラベル・メンバー） ----------
export async function saveSetting(key, value) {
  const { error } = await db.from('settings')
    .upsert({ key, value, updated_at: new Date().toISOString() });
  if (error) throw error;
}

// ---------- ハート ----------
/** 読んで足して書くのではなく、DB 側で足す。同時押しでも数が落ちない */
export async function bumpLove(by) {
  const { data, error } = await db.rpc('bump_counter', { p_key: 'love', p_by: by });
  if (error) throw error;
  state.love = Number(data);
  return state.love;
}

// ============================================================
//  リアルタイム
// ============================================================
const TABLES = {
  photos: { arr: () => state.photos, key: 'photos', sort: byNewest },
  diaries: { arr: () => state.diaries, key: 'diaries', sort: byNewest },
  replies: { arr: () => state.replies, key: 'diaries', sort: (a, b) => new Date(a.created_at) - new Date(b.created_at) },
  shops: { arr: () => state.shops, key: 'shops', sort: byNewest },
  shop_likes: { arr: () => state.shopLikes, key: 'shops', sort: null },
  voices: { arr: () => state.voices, key: 'voices', sort: byNewest },
  anniversaries: { arr: () => state.anniversaries, key: 'anniversaries', sort: null }
};

function sameRow(a, b) {
  if (a.id && b.id) return a.id === b.id;
  // shop_likes は複合キー
  return a.shop_id === b.shop_id && a.user_id === b.user_id;
}

function applyChange(table, payload) {
  const spec = TABLES[table];
  if (!spec) return;
  const arr = spec.arr();
  const row = payload.new && Object.keys(payload.new).length ? payload.new : payload.old;
  if (!row) return;

  const i = arr.findIndex(x => sameRow(x, row));
  if (payload.eventType === 'DELETE') {
    if (i !== -1) arr.splice(i, 1);
  } else if (i === -1) {
    arr.push(row);
    if (spec.sort) arr.sort(spec.sort);
  } else {
    arr[i] = row;
  }

  // 自分以外が足したものだけ NEW を出す（shop_likes は user_id で見る）
  const mine = (row.created_by || row.user_id) === userId;
  emit(spec.key, { type: payload.eventType, row, mine });
  if (payload.eventType === 'INSERT' && !mine) emit('remote-insert', { table, row });
}

let channel = null;
let dropped = false;   // 一度でも切れたか

export function startRealtime({ onEvents } = {}) {
  if (channel) db.removeChannel(channel);
  channel = db.channel('shared-data');

  for (const table of Object.keys(TABLES)) {
    channel.on('postgres_changes', { event: '*', schema: 'public', table },
      payload => applyChange(table, payload));
  }

  // 予定はカレンダー側が自分で配列を持っているので、そちらに渡す
  channel.on('postgres_changes', { event: '*', schema: 'public', table: 'events' }, payload => {
    if (!onEvents) return;
    const row = payload.new && Object.keys(payload.new).length ? payload.new : payload.old;
    onEvents(payload.eventType, row, row && row.updated_by === userId);
  });

  channel.on('postgres_changes', { event: '*', schema: 'public', table: 'settings' }, payload => {
    const row = payload.new;
    if (!row) return;
    state.settings[row.key] = row.value;
    emit('settings', row);
  });

  channel.on('postgres_changes', { event: '*', schema: 'public', table: 'counters' }, payload => {
    if (payload.new && payload.new.key === 'love') {
      state.love = Number(payload.new.value);
      emit('love', state.love);
    }
  });

  channel.subscribe(status => {
    if (status === 'SUBSCRIBED') {
      // 繋ぎ直したときは、切れているあいだの変更が届いていません。
      // 繋ぎ直すだけでは欠けたままになるので、ここで取り直します。
      if (dropped) { dropped = false; resync(); }
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
      console.warn('リアルタイム接続が切れました。5秒後に繋ぎ直します:', status);
      dropped = true;
      setTimeout(() => startRealtime({ onEvents }), 5000);
    }
  });
}
