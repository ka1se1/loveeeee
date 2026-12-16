// ============================================================
//  起動はここ1か所だけ
//  以前は window.addEventListener('load') と window.onload の
//  2本が同時に走り、ログイン前でも loadData() が動いていました。
// ============================================================
import { initActions, registerActions } from './actions.js';
import { checkLogin, initAuth } from './auth.js';
import { state, loadAll, startRealtime, on, resync, syncedAt, history } from './data.js';
import { $, showError } from './util.js';
import { initPhotos, renderGallery, renderTodayPhoto } from './photos.js';
import { initTabs } from './tabs.js';
import { initDiary, renderDiaries } from './diary.js';
import { initShops, renderShops } from './shops.js';
import { initVoice } from './voice.js';
import { initWeather, fetchWeather } from './weather.js';
import { initAnniversary, renderAnniversaries } from './anniversary.js';
import { initLove, renderLove } from './love.js';
import { initGame } from './game.js';
import { initPush } from './push.js';
import { initSakura } from './sakura.js';
import { initCalendar, calApplyRemote, calApplySettings, calReload, calSetDance } from './calendar.js';
import { loadDance, primeDance, onDance } from './dance.js';

const BADGE = {
  photos: 'galleryNewBadge',
  diaries: 'diaryNewBadge',
  replies: 'diaryNewBadge',
  shops: 'shopNewBadge',
  voices: 'voiceNewBadge',
  events: 'calNewBadge'
};

function showBadge(table) {
  const badge = $(BADGE[table]);
  if (!badge) return;
  badge.hidden = false;
}

function hideSplash() {
  const splash = $('splashScreen');
  if (splash) splash.classList.add('hidden');
}

function renderStats() {
  const set = (id, n) => { const node = $(id); if (node) node.textContent = n; };
  // メッセージ系は直近ぶんだけ読み込むので、続きがある間は「+」を付ける
  const messagesMore = history.byTable.diaries || history.byTable.replies;
  set('statPhotos', state.photos.length);
  set('statMessages', `${state.diaries.length + state.replies.length}${messagesMore ? '+' : ''}`);
  set('statVoices', `${state.voices.length}${history.byTable.voices ? '+' : ''}`);
  set('statShops', state.shops.length);
}

function renderAll() {
  renderTodayPhoto();
  renderGallery();
  renderDiaries();   // ボイスも統合タイムラインで一緒に描く
  renderShops();
  renderAnniversaries();
  renderLove();
  renderStats();
}

/* オフラインのときは、古い表示のままであることを知らせる */
function initOfflineBanner() {
  const banner = $('offlineBanner');
  if (!banner) return;
  const update = () => { banner.hidden = navigator.onLine; };
  window.addEventListener('online', () => { update(); resync(); });
  window.addEventListener('offline', update);
  update();
}

async function boot() {
  initActions();
  initTabs();
  initAuth();
  initSakura();
  initOfflineBanner();

  // 更新ボタンは廃止。自動再同期（visibilitychange で60秒超・
  // リアルタイム再接続時）があるため、手動更新は要りません。
  registerActions({
    'badge:dismiss': (_a, _b, el) => { el.hidden = true; }
  });

  const status = await checkLogin();
  if (status !== 'ok') { hideSplash(); return; }

  try {
    await loadAll();
  } catch (e) {
    showError('データを読み込めませんでした。通信を確かめて、画面を開き直してね', e);
    hideSplash();
    return;
  }

  initPhotos();
  initDiary();
  initShops();
  initVoice();
  initWeather();
  initAnniversary();
  initLove();
  initGame();
  renderAll();

  await initCalendar();

  // ダンスの練習。前回の内容をすぐ出してから、読み直す
  // 読み直したら（カードから登録・削除したときも）カレンダーにも出す
  onDance(calSetDance);
  const cachedDance = primeDance();
  if (cachedDance) calSetDance(cachedDance);
  loadDance();

  on('remote-insert', ({ table }) => showBadge(table));
  for (const key of ['photos', 'diaries', 'voices', 'shops']) on(key, renderStats);
  on('settings', row => {
    calApplySettings(row.key, row.value);
    // 相手がスプレッドシートを登録・削除したら、こちらも読み直す
    if (row.key === 'dance_sheets') loadDance();
  });

  startRealtime({
    onEvents: (type, row) => { calApplyRemote(type, row); showBadge('events'); }
  });

  // 取り直したら、全部描き直す
  on('resync', () => { renderAll(); calReload(); loadDance(); });

  // スマホはアプリを閉じるたびに接続が切れます。繋ぎ直しても
  // 切れているあいだの変更は届かないので、戻ってきたときに
  // 一定時間経っていれば取り直します。
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - syncedAt() > 60000) resync();
  });

  fetchWeather();
  initPush();

  hideSplash();
}

boot().catch(e => {
  console.error('起動に失敗しました', e);
  showError('起動できませんでした。画面を更新してみてね', e);
  hideSplash();
});
