// ============================================================
//  下部タブ（ホーム / 写真 / 予定 / メッセージ / その他）
//
//  既存のカードは消さず、index.html 側で data-tab-panel の
//  入れ物に振り分けてあります。ここは表示の切り替えだけを
//  担当し、データの読み書きには触りません。
//  URL の #photos のようなハッシュでも開けるようにして、
//  リロードや通知からの復帰で場所が分かるようにします。
// ============================================================
import { $ } from './util.js';
import { registerActions } from './actions.js';

export const TABS = ['home', 'photos', 'schedule', 'messages', 'more'];

/* カード内の「新着」バッジ → どのタブのドットに映すか。
   バッジ自体の表示・消去は従来どおり main.js / badge:dismiss が担当します。 */
const BADGE_TO_TAB = {
  galleryNewBadge: 'photos',
  calNewBadge: 'schedule',
  diaryNewBadge: 'messages',
  voiceNewBadge: 'messages',
  shopNewBadge: 'more'
};

let current = 'home';

const TAB_TITLES = {
  home: 'ホーム', photos: '写真', schedule: '予定', messages: 'メッセージ', more: 'その他'
};

export function currentTab() { return current; }

function syncDots() {
  for (const tab of TABS) {
    const dot = $('tabBadge-' + tab);
    if (!dot) continue;
    const hasNew = Object.entries(BADGE_TO_TAB)
      .filter(([, t]) => t === tab)
      .some(([badgeId]) => {
        const badge = $(badgeId);
        return badge && !badge.hidden;
      });
    // いま開いているタブにはドットを出さない（カード内の新着で分かるため）
    dot.hidden = !(hasNew && tab !== current);
  }
}

export function showTab(name, { scroll = true, updateHash = true } = {}) {
  if (!TABS.includes(name)) name = 'home';
  current = name;

  for (const tab of TABS) {
    const panel = $('panel-' + tab);
    if (panel) panel.hidden = tab !== name;
    const button = $('tab-' + tab);
    if (button) {
      button.classList.toggle('is-active', tab === name);
      button.setAttribute('aria-selected', tab === name ? 'true' : 'false');
    }
  }
  document.body.dataset.tab = name;

  // ヘッダーはタブ名を出す（ゲーム／更新ボタンは廃止）
  const title = $('headerTitle');
  if (title) title.textContent = TAB_TITLES[name] || 'Our Memories';

  // メッセージタブを開いたら、その場で読めるので新着バッジは消す
  if (name === 'messages') {
    for (const id of ['diaryNewBadge', 'voiceNewBadge']) {
      const badge = $(id);
      if (badge) badge.hidden = true;
    }
    // 最新（いちばん下）を見せる
    requestAnimationFrame(() => {
      const scroller = $('chatScroll');
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    });
  }
  syncDots();

  if (updateHash) {
    const hash = name === 'home' ? '' : '#' + name;
    if (location.hash !== hash) {
      // history を汚さず、戻るボタンでタブ履歴を辿らせない
      history.replaceState(null, '', location.pathname + location.search + hash);
    }
  }
  if (scroll) window.scrollTo(0, 0);
}

function tabFromHash() {
  const name = location.hash.replace(/^#/, '');
  return TABS.includes(name) ? name : 'home';
}

export function initTabs() {
  registerActions({
    'tab:show': arg => showTab(arg)
  });

  // 「新着」バッジの出し消しをタブのドットへ反映する
  if (window.MutationObserver) {
    const observer = new MutationObserver(syncDots);
    for (const badgeId of Object.keys(BADGE_TO_TAB)) {
      const badge = $(badgeId);
      if (badge) observer.observe(badge, { attributes: true, attributeFilter: ['hidden'] });
    }
  }

  window.addEventListener('hashchange', () => {
    const name = tabFromHash();
    if (name !== current) showTab(name, { updateHash: false });
  });

  showTab(tabFromHash(), { scroll: false, updateHash: false });
}
