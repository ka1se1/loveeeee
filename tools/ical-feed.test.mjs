// ical-feed の生成ロジックのテスト。
//   node --test tools/ical-feed.test.mjs
// 実データは使わず、全部ダミーです。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCalendar, escapeText, foldLine, tokenMatches }
  from '../supabase/functions/ical-feed/ical.ts';

const NOW = new Date('2026-12-15T11:00:00Z');
const build = (events, dance = [], extra = {}) =>
  buildCalendar(events, dance, { now: NOW, rangeStart: '2026-09-14', ...extra });

/** 折り返しをほどいて行の配列にする（読み戻し検証用） */
function unfold(ics) {
  return ics.replace(/\r\n[ \t]/g, '').split('\r\n').filter(Boolean);
}
const has = (ics, line) => unfold(ics).includes(line);

test('通常の予定: TZID つき、UID 安定、DTSTAMP', () => {
  const ics = build([{
    id: 'e1', title: 'break練習', date: '2026-12-17', endDate: '2026-12-17',
    allDay: false, start: '18:00', end: '21:00', location: 'ワークル高田馬場801',
    note: '当日払い', repeat: 'none'
  }]);
  assert.ok(has(ics, 'UID:e1@our-memories'));
  assert.ok(has(ics, 'DTSTAMP:20261215T110000Z'));
  assert.ok(has(ics, 'DTSTART;TZID=Asia/Tokyo:20261217T180000'));
  assert.ok(has(ics, 'DTEND;TZID=Asia/Tokyo:20261217T210000'));
  assert.ok(has(ics, 'SUMMARY:break練習'));
  assert.ok(has(ics, 'LOCATION:ワークル高田馬場801'));
  assert.ok(has(ics, 'BEGIN:VTIMEZONE'));
  assert.ok(ics.endsWith('\r\n'));
});

test('終日・複数日: DTEND は終わりの翌日', () => {
  const ics = build([{
    id: 'e2', title: '旅行', date: '2026-12-24', endDate: '2026-12-26',
    allDay: true, repeat: 'none'
  }]);
  assert.ok(has(ics, 'DTSTART;VALUE=DATE:20261224'));
  assert.ok(has(ics, 'DTEND;VALUE=DATE:20261227'));
});

test('日跨ぎ: 22:00〜翌02:00（endDate が翌日 / 同日の両方）', () => {
  const a = build([{
    id: 'e3', title: '深夜', date: '2026-12-19', endDate: '2026-12-20',
    allDay: false, start: '22:00', end: '02:00', repeat: 'none'
  }]);
  assert.ok(has(a, 'DTEND;TZID=Asia/Tokyo:20261220T020000'));
  const b = build([{
    id: 'e3', title: '深夜', date: '2026-12-19', endDate: '2026-12-19',
    allDay: false, start: '22:00', end: '02:00', repeat: 'none'
  }]);
  assert.ok(has(b, 'DTEND;TZID=Asia/Tokyo:20261220T020000'));
});

test('毎週・複数曜日・除外日・終了日', () => {
  const ics = build([{
    id: 'e4', title: '授業', date: '2026-12-14', endDate: '2026-12-14', // 月曜
    allDay: false, start: '10:40', end: '12:10', repeat: 'weekly',
    repeatDows: [1, 3], repeatUntil: '2027-01-27', exdates: ['2026-12-23']
  }]);
  assert.ok(has(ics,
    'RRULE:FREQ=WEEKLY;WKST=MO;BYDAY=MO,WE;UNTIL=20270127T145959Z'));
  assert.ok(has(ics, 'EXDATE;TZID=Asia/Tokyo:20261223T104000'));
});

test('週のくり返しで開始日の曜日が未選択なら DTSTART が最初の該当日にずれる', () => {
  // 2026-12-15 は火曜。金曜だけのくり返しなら最初は 12/18
  const ics = build([{
    id: 'e5', title: '金曜の予定', date: '2026-12-15', endDate: '2026-12-15',
    allDay: false, start: '19:00', end: '20:00', repeat: 'weekly', repeatDows: [5]
  }]);
  assert.ok(has(ics, 'DTSTART;TZID=Asia/Tokyo:20261218T190000'));
  assert.ok(!unfold(ics).some(l => l.includes('20261215T190000')));
});

test('隔週・毎日・毎月（日付／第N曜日）・毎年', () => {
  const bi = build([{
    id: 'a', title: '隔週', date: '2026-12-14', endDate: '2026-12-14',
    allDay: true, repeat: 'biweekly', repeatDows: [1]
  }]);
  assert.ok(has(bi, 'RRULE:FREQ=WEEKLY;INTERVAL=2;WKST=MO;BYDAY=MO'));

  const daily = build([{
    id: 'b', title: '毎日', date: '2026-12-15', endDate: '2026-12-15',
    allDay: true, repeat: 'daily', repeatUntil: '2026-12-31'
  }]);
  assert.ok(has(daily, 'RRULE:FREQ=DAILY;UNTIL=20261231'));

  const monthly = build([{
    id: 'c', title: '毎月', date: '2026-12-31', endDate: '2026-12-31',
    allDay: true, repeat: 'monthly', monthlyMode: 'date'
  }]);
  assert.ok(has(monthly, 'RRULE:FREQ=MONTHLY;BYMONTHDAY=31'));

  // 2026-12-12 は第2土曜
  const nth = build([{
    id: 'd', title: '第2土曜', date: '2026-12-12', endDate: '2026-12-12',
    allDay: true, repeat: 'monthly', monthlyMode: 'nth'
  }]);
  assert.ok(has(nth, 'RRULE:FREQ=MONTHLY;BYDAY=2SA'));

  // 2026-12-26 は最終土曜
  const last = build([{
    id: 'e', title: '最終土曜', date: '2026-12-26', endDate: '2026-12-26',
    allDay: true, repeat: 'monthly', monthlyMode: 'nth'
  }]);
  assert.ok(has(last, 'RRULE:FREQ=MONTHLY;BYDAY=-1SA'));

  const yearly = build([{
    id: 'f', title: '記念日', date: '2026-06-01', endDate: '2026-06-01',
    allDay: true, repeat: 'yearly'
  }]);
  assert.ok(has(yearly, 'RRULE:FREQ=YEARLY'));
});

test('2/29 の毎年は平年 2/28 に出る形（2月最終日）', () => {
  const ics = build([{
    id: 'g', title: 'うるう日', date: '2028-02-29', endDate: '2028-02-29',
    allDay: true, repeat: 'yearly'
  }]);
  assert.ok(has(ics, 'RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1'));
});

test('特殊文字のエスケープと日本語長文の折り返し', () => {
  assert.equal(escapeText('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne');
  const long = 'あ'.repeat(60) + '、テスト;です\n次の行';
  const ics = build([{
    id: 'h', title: long, date: '2026-12-20', endDate: '2026-12-20',
    allDay: true, repeat: 'none', note: long
  }]);
  // 全行 75 オクテット以内
  for (const line of ics.split('\r\n')) {
    assert.ok(new TextEncoder().encode(line).length <= 75, line);
  }
  // ほどくと元の内容に戻る
  assert.ok(has(ics, 'SUMMARY:' + escapeText(long)));
  assert.ok(has(ics, 'DESCRIPTION:' + escapeText(long)));
  // 折り返しで文字が壊れていない（置換文字が出ない）
  assert.ok(!ics.includes('�'));
});

test('foldLine: 境界ちょうど', () => {
  assert.equal(foldLine('x'.repeat(75)), 'x'.repeat(75));
  const folded = foldLine('x'.repeat(76));
  assert.equal(folded, 'x'.repeat(75) + '\r\n x');
});

test('範囲外（古い単発・終わったくり返し）は出さない', () => {
  const ics = build([
    { id: 'old', title: '古い', date: '2026-01-01', endDate: '2026-01-01', allDay: true, repeat: 'none' },
    { id: 'done', title: '終わった', date: '2026-01-05', endDate: '2026-01-05', allDay: true, repeat: 'weekly', repeatUntil: '2026-02-01' },
    { id: 'bad', title: '壊れた日付', date: '2026-02-30', endDate: '2026-02-30', allDay: true, repeat: 'none' }
  ]);
  assert.ok(!ics.includes('古い'));
  assert.ok(!ics.includes('終わった'));
  assert.ok(!ics.includes('壊れた日付'));
  assert.ok(has(ics, 'BEGIN:VCALENDAR') && has(ics, 'END:VCALENDAR'));
});

test('リマインダーは VALARM になる', () => {
  const ics = build([{
    id: 'i', title: '集合', date: '2026-12-20', endDate: '2026-12-20',
    allDay: false, start: '09:00', end: '10:00', repeat: 'none', reminder: 30
  }]);
  assert.ok(has(ics, 'BEGIN:VALARM'));
  assert.ok(has(ics, 'TRIGGER:-PT30M'));
});

test('練習: ジャンルごとに1件、場所つき、genre 絞り込み', () => {
  const dance = [{
    date: '2026-12-17',
    genres: [
      { genre: 'break', place: 'ワークル高田馬場801', start: '18:00', end: '21:00', time: '' },
      { genre: 'hiphop', place: '', start: '', end: '', time: '深夜' }
    ],
    sheetUrl: 'https://example.invalid/sheet'
  }];
  const all = build([], dance);
  assert.ok(has(all, 'SUMMARY:eagle（break）'));
  assert.ok(has(all, 'LOCATION:ワークル高田馬場801'));
  assert.ok(has(all, 'DTSTART;TZID=Asia/Tokyo:20261217T180000'));
  // 時間が読めないジャンルは終日＋元の文字を説明に
  assert.ok(has(all, 'SUMMARY:eagle（hiphop）'));
  assert.ok(has(all, 'DTSTART;VALUE=DATE:20261217'));
  assert.ok(unfold(all).some(l => l.startsWith('DESCRIPTION:時間: 深夜')));

  const only = build([], dance, { genre: 'break' });
  assert.ok(has(only, 'SUMMARY:eagle（break）'));
  assert.ok(!only.includes('hiphop'));
});

test('合言葉の比較', async () => {
  assert.equal(await tokenMatches('secret-token', 'secret-token'), true);
  assert.equal(await tokenMatches('secret-tokem', 'secret-token'), false);
  assert.equal(await tokenMatches('', 'secret-token'), false);
  assert.equal(await tokenMatches('anything', ''), false);
});
