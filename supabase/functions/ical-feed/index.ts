// ============================================================
//  ical-feed
//  予定を iCalendar 形式で返します。iPhone の標準カレンダーに
//  「購読カレンダー」として追加すると、ホーム画面のウィジェット
//  （中サイズで今日・明日の予定）にもそのまま出ます。
//
//  中身は2つを合わせたものです:
//    1. events テーブルの予定（くり返しは RRULE に変換）
//    2. スプレッドシートの練習（dance-schedule の読み取りを再利用）
//  練習は ?genre=break のようにジャンルで絞れます（省略で全部）。
//
//  認証は合言葉（秘密トークン）だけです。購読カレンダーは
//  ログインできないので、URL の ?token= に合言葉を付けます。
//  合言葉を知っている人は予定を全部読めるので、URL は人に
//  渡さないでください。漏れたら合言葉を変えれば止まります。
//
//  読み取り専用です。ここから何かを書きかえることはできません。
//
//  デプロイ:
//    npx supabase secrets set ICAL_FEED_TOKEN=推測できない長い文字列
//    npx supabase functions deploy ical-feed --no-verify-jwt
//  詳しい手順は README の「カレンダー購読（iCal）」を見てください。
// ============================================================
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { buildCalendar, tokenMatches } from './ical.ts';
import type { CalEvent, DanceDay } from './ical.ts';
import { mergeSheets, readSheet } from '../dance-schedule/index.ts';
import type { Entry } from '../dance-schedule/index.ts';

const TOKEN = Deno.env.get('ICAL_FEED_TOKEN') ?? '';
const FALLBACK_SHEET_ID = Deno.env.get('DANCE_SHEET_ID') ?? '';
const MAX_SHEETS = 12;
// 過去は直近3ヶ月ぶんだけ出す（購読側が重くならないように）
const PAST_DAYS = 92;

const plain = (body: string, status: number) =>
  new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
  });

function todayInTokyo() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

function addDaysYmd(ymd: string, n: number) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * 86400000).toISOString().slice(0, 10);
}

/** 練習の日付一覧。読めなくても予定の配信は止めない */
async function danceDays(
  admin: ReturnType<typeof createClient>,
  today: string
): Promise<DanceDay[]> {
  try {
    const { data: row } = await admin
      .from('settings').select('value').eq('key', 'dance_sheets').maybeSingle();
    let list: Entry[] = Array.isArray(row?.value) ? (row.value as Entry[]) : [];
    if (!row && FALLBACK_SHEET_ID) list = [{ id: FALLBACK_SHEET_ID }];
    list = list
      .filter(e => e && typeof e.id === 'string' && /^[a-zA-Z0-9_-]{20,}$/.test(e.id))
      .slice(0, MAX_SHEETS);
    if (!list.length) return [];
    const results = await Promise.all(list.map(e => readSheet(e, today)));
    const ok = results.filter(r => 'days' in r && !r.error);
    return mergeSheets(ok as { days: DanceDay[]; genres: string[] }[]).days;
  } catch (_e) {
    return [];
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return plain('method not allowed', 405);
  // 合言葉が未設定のまま公開されると誰でも読めてしまうので拒否する
  if (!TOKEN) return plain('not configured', 500);

  const url = new URL(req.url);
  const given = url.searchParams.get('token') ?? '';
  // 合言葉が違うときは、存在そのものを伏せて 404 にする
  if (!(await tokenMatches(given, TOKEN))) return plain('not found', 404);

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  );

  const { data: rows, error } = await admin.from('events').select('id, data, updated_at');
  if (error) return plain('error', 500);

  const events: CalEvent[] = (rows || []).map(r => {
    const d = (r.data || {}) as CalEvent;
    return { ...d, id: d.id || r.id, updatedAt: d.updatedAt || r.updated_at };
  });

  const today = todayInTokyo();
  const days = await danceDays(admin, today);
  const genre = (url.searchParams.get('genre') || '').trim();

  const ics = buildCalendar(events, days, {
    now: new Date(),
    rangeStart: addDaysYmd(today, -PAST_DAYS),
    genre: genre || undefined
  });

  return new Response(req.method === 'HEAD' ? null : ics, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="our-memories.ics"',
      // 合言葉つきの私的な中身。共有キャッシュには置かせない
      'Cache-Control': 'private, max-age=300'
    }
  });
});
