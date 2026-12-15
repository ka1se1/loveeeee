// ============================================================
//  天気
//
//  Open-Meteo を使います。鍵がいらないので、ページに秘密を置かずに済みます。
//
//  作り直した理由:
//   ・今日1日ぶんしか取っておらず、「明日のデート、雨？」に答えられなかった
//   ・1日1個の値だけで、「夕方から降る」が言えなかった
//   ・体感温度を取りに行っているのに、表示していなかった
// ============================================================
import { WEATHER_FALLBACK } from './config.js';
import { $, el, clear, showToast } from './util.js';
import { registerActions } from './actions.js';

/* WMO の天気コード → 見た目と呼び名 */
const CODES = {
  0: ['☀️', '快晴'], 1: ['🌤️', 'だいたい晴れ'], 2: ['⛅', 'ところにより曇り'], 3: ['☁️', 'くもり'],
  45: ['🌫️', '霧'], 48: ['🌫️', '霧'],
  51: ['🌦️', '霧雨'], 53: ['🌦️', '霧雨'], 55: ['🌧️', '強い霧雨'],
  56: ['🌧️', '凍る霧雨'], 57: ['🌧️', '凍る霧雨'],
  61: ['🌦️', '弱い雨'], 63: ['🌧️', '雨'], 65: ['🌧️', '強い雨'],
  66: ['🌨️', '凍る雨'], 67: ['🌨️', '凍る雨'],
  71: ['🌨️', '弱い雪'], 73: ['❄️', '雪'], 75: ['❄️', '大雪'], 77: ['🌨️', '雪粒'],
  80: ['🌦️', 'にわか雨'], 81: ['🌧️', 'にわか雨'], 82: ['⛈️', '激しいにわか雨'],
  85: ['🌨️', 'にわか雪'], 86: ['❄️', '強いにわか雪'],
  95: ['⛈️', '雷雨'], 96: ['⛈️', '雷雨'], 99: ['⛈️', '激しい雷雨']
};

function look(code) { return CODES[code] || ['🌈', '天気']; }

const round = n => (n === null || n === undefined) ? '–' : Math.round(n) + '°';
const pct = n => (n === null || n === undefined) ? '–' : Math.round(n) + '%';
const ymdOf = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/* ------------------------------------------------------------
   位置
   ------------------------------------------------------------ */
let lastSpot = null;

function place() {
  if (lastSpot) return Promise.resolve(lastSpot);
  return new Promise(resolve => {
    const fallback = { ...WEATHER_FALLBACK, exact: false };
    if (!navigator.geolocation) { resolve(fallback); return; }
    navigator.geolocation.getCurrentPosition(
      pos => {
        lastSpot = { lat: pos.coords.latitude, lon: pos.coords.longitude, name: '現在地', exact: true };
        resolve(lastSpot);
      },
      () => resolve(fallback),
      { timeout: 6000, maximumAge: 30 * 60 * 1000 }
    );
  });
}

/* ------------------------------------------------------------
   取得
   ------------------------------------------------------------ */
let loading = false;
let data = null;
let fetchedAt = 0;

async function load(spot) {
  const url = 'https://api.open-meteo.com/v1/forecast'
    + `?latitude=${spot.lat.toFixed(4)}&longitude=${spot.lon.toFixed(4)}`
    + '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code'
    + '&hourly=temperature_2m,weather_code,precipitation_probability'
    + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max'
    + '&timezone=auto&forecast_days=8';

  const res = await fetch(url);
  if (!res.ok) throw new Error('天気の取得に失敗: ' + res.status);
  return res.json();
}

function dayAt(ymd) {
  if (!data || !data.daily) return null;
  const i = data.daily.time.indexOf(ymd);
  if (i === -1) return null;
  return {
    code: data.daily.weather_code[i],
    temp: data.daily.temperature_2m_max[i],
    max: data.daily.temperature_2m_max[i],
    min: data.daily.temperature_2m_min[i],
    rain: data.daily.precipitation_probability_max[i]
  };
}

/* ------------------------------------------------------------
   描画（1行ストリップ）
   「☀️ 晴れ 12°C ・ 湿度40% ・ 降水10%」だけを出し、
   時間帯・3日予報の段は廃止しました（ホームを軽くするため）。
   ------------------------------------------------------------ */
function render(spot) {
  const box = $('weatherContainer');
  if (!box || !data) return;
  clear(box);
  const cur = data.current || {};
  const [icon, label] = look(cur.weather_code);
  const today = dayAt(ymdOf(new Date()));

  const parts = [`${icon} ${label} ${round(cur.temperature_2m)}C`];
  if (cur.relative_humidity_2m !== undefined && cur.relative_humidity_2m !== null) {
    parts.push('湿度' + pct(cur.relative_humidity_2m));
  } else if (cur.apparent_temperature !== undefined) {
    parts.push('体感' + round(cur.apparent_temperature) + 'C');
  }
  if (today) parts.push('降水' + pct(today.rain));

  box.appendChild(el('div', { class: 'wx-strip', text: parts.join('・') }));
}

/* ------------------------------------------------------------
   入口
   ------------------------------------------------------------ */
export async function fetchWeather(fromButton = false) {
  const box = $('weatherContainer');
  if (!box || loading) return;
  loading = true;

  if (!data) {
    clear(box);
    box.appendChild(el('div', { class: 'skeleton', 'aria-hidden': 'true' }, [
      el('span', { class: 'sk-line sk-w60' })
    ]));
  }

  try {
    const spot = await place();
    data = await load(spot);
    fetchedAt = Date.now();
    render(spot);
    if (fromButton) showToast('天気を更新しました');
  } catch (e) {
    console.warn('天気を読み込めませんでした', e);
    if (!data) {
      clear(box);
      box.appendChild(el('div', {
        class: 'empty-state',
        text: '天気を読み込めませんでした。更新を押すともう一度試します'
      }));
    } else if (fromButton) {
      showToast('天気を更新できませんでした');
    }
  } finally {
    loading = false;
  }
}

export function initWeather() {
  registerActions({ 'weather:refresh': () => fetchWeather(true) });

  // 開きっぱなしだと古いままになるので、戻ってきたときに見直す
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && data && Date.now() - fetchedAt > 30 * 60 * 1000) fetchWeather();
  });
}
