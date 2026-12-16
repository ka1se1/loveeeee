// カレンダー純ロジック（日付計算・くり返し展開）のテスト
// 実行: node --test tools/calendar-core.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ymd, parseYmd, addDays, diffDays, weekStart, colOf,
  nthIndex, nthWeekday, expandOccurrences, sortOccurrences
} from '../js/calendar-core.js';

const ev = (patch = {}) => ({
  id: 'e1',
  title: '予定',
  date: '2026-12-16',
  endDate: '2026-12-16',
  allDay: true,
  repeat: 'none',
  repeatDows: [],
  repeatUntil: '',
  monthlyMode: 'date',
  exdates: [],
  ...patch
});
const starts = list => list.map(o => o.sYmd);

test('日付計算: ymd / parseYmd / addDays / diffDays', () => {
  assert.equal(ymd(new Date(2026, 11, 16)), '2026-12-16');
  assert.equal(ymd(parseYmd('2026-01-05')), '2026-01-05');
  assert.equal(ymd(addDays(parseYmd('2026-12-31'), 1)), '2027-01-01');
  assert.equal(diffDays('2026-12-16', '2026-12-23'), 7);
  assert.equal(diffDays('2026-12-23', '2026-12-16'), -7);
});

test('週のはじまりは月曜', () => {
  const wed = parseYmd('2026-12-16'); // 水曜
  assert.equal(colOf(wed), 2);
  assert.equal(ymd(weekStart(wed)), '2026-12-14');
  assert.equal(colOf(parseYmd('2026-12-20')), 6); // 日曜は最後
});

test('第N曜日: 第2土曜と最終金曜', () => {
  assert.equal(nthIndex(parseYmd('2026-12-12')), 2);
  assert.equal(ymd(nthWeekday(2026, 11, 6, 2)), '2026-12-12');
  assert.equal(nthIndex(parseYmd('2026-12-25')), -1);
  assert.equal(ymd(nthWeekday(2027, 0, 5, -1)), '2027-01-29');
});

test('単発・複数日: 期間に重なれば出る', () => {
  const trip = ev({ date: '2026-12-14', endDate: '2026-12-18' });
  const list = expandOccurrences([trip], '2026-12-16', '2026-12-31');
  assert.deepEqual(starts(list), ['2026-12-14']);
  assert.equal(list[0].eYmd, '2026-12-18');
  assert.deepEqual(expandOccurrences([trip], '2026-12-19', '2026-12-31'), []);
});

test('毎週・複数曜日・除外日・終了日', () => {
  const weekly = ev({
    date: '2026-12-14', endDate: '2026-12-14', repeat: 'weekly',
    repeatDows: [1, 3], repeatUntil: '2026-12-30', exdates: ['2026-12-23']
  });
  assert.deepEqual(
    starts(expandOccurrences([weekly], '2026-12-01', '2027-01-31')),
    ['2026-12-14', '2026-12-16', '2026-12-21', '2026-12-28', '2026-12-30']
  );
});

test('隔週: 開始週を基準に2週ごと', () => {
  const biweekly = ev({ date: '2026-12-14', endDate: '2026-12-14', repeat: 'biweekly', repeatDows: [1] });
  assert.deepEqual(
    starts(expandOccurrences([biweekly], '2026-12-01', '2027-01-31')),
    ['2026-12-14', '2026-12-28', '2027-01-11', '2027-01-25']
  );
});

test('毎日: 期間の途中からでも展開できる', () => {
  const daily = ev({ date: '2026-01-01', endDate: '2026-01-01', repeat: 'daily' });
  assert.deepEqual(
    starts(expandOccurrences([daily], '2026-12-16', '2026-12-18')),
    ['2026-12-16', '2026-12-17', '2026-12-18']
  );
});

test('毎月（日付）: 無い日はその月を飛ばす', () => {
  const monthly = ev({ date: '2026-01-31', endDate: '2026-01-31', repeat: 'monthly' });
  assert.deepEqual(
    starts(expandOccurrences([monthly], '2026-01-01', '2026-05-31')),
    ['2026-01-31', '2026-03-31', '2026-05-31']
  );
});

test('毎月（第N曜日）: 最終金曜', () => {
  const monthly = ev({
    date: '2026-12-25', endDate: '2026-12-25', repeat: 'monthly', monthlyMode: 'nth'
  });
  assert.deepEqual(
    starts(expandOccurrences([monthly], '2026-12-01', '2027-03-31')),
    ['2026-12-25', '2027-01-29', '2027-02-26', '2027-03-26']
  );
});

test('毎年: 2/29 は平年 2/28', () => {
  const yearly = ev({ date: '2024-02-29', endDate: '2024-02-29', repeat: 'yearly' });
  assert.deepEqual(
    starts(expandOccurrences([yearly], '2024-01-01', '2028-12-31')),
    ['2024-02-29', '2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29']
  );
});

test('壊れた予定・逆転した期間では落ちない', () => {
  assert.deepEqual(expandOccurrences([ev({ date: '' }), null], '2026-12-01', '2026-12-31'), []);
  assert.deepEqual(expandOccurrences([ev()], '2026-12-31', '2026-12-01'), []);
});

test('並び順: 長い予定→終日→開始時刻', () => {
  const list = expandOccurrences([
    ev({ id: 'late', allDay: false, start: '19:00' }),
    ev({ id: 'allday' }),
    ev({ id: 'early', allDay: false, start: '09:00' }),
    ev({ id: 'long', date: '2026-12-15', endDate: '2026-12-17' })
  ], '2026-12-16', '2026-12-16').sort(sortOccurrences);
  assert.deepEqual(list.map(o => o.ev.id), ['long', 'allday', 'early', 'late']);
});
