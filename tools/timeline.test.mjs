// 統合タイムライン純ロジックのテスト
// 実行: node --test tools/timeline.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeTimeline, pageSlice, photoSearchLabel } from '../js/timeline.js';

const diary = (id, at) => ({ id, author: 'a', content: id, created_at: at });
const reply = (id, diaryId, at) => ({ id, diary_id: diaryId, author: 'b', content: id, created_at: at });
const voice = (id, at) => ({ id, author: 'b', path: id, created_at: at });

test('mergeTimeline: 古い順に1本へまとめる', () => {
  const items = mergeTimeline(
    [diary('d2', '2026-12-16T12:00:00Z'), diary('d1', '2026-12-16T10:00:00Z')],
    [reply('r1', 'd1', '2026-12-16T11:00:00Z')],
    [voice('v1', '2026-12-16T13:00:00Z')]
  );
  assert.deepEqual(items.map(i => i.row.id), ['d1', 'r1', 'd2', 'v1']);
});

test('mergeTimeline: 返信には親 diary が付き、見つからなければ null', () => {
  const items = mergeTimeline(
    [diary('d1', '2026-12-16T10:00:00Z')],
    [reply('r1', 'd1', '2026-12-16T11:00:00Z'), reply('r2', 'missing', '2026-12-16T12:00:00Z')],
    []
  );
  assert.equal(items[1].parent.id, 'd1');
  assert.equal(items[2].parent, null);
});

test('mergeTimeline: 同時刻は 本文→返信→ボイス の順で安定する', () => {
  const at = '2026-12-16T10:00:00Z';
  const items = mergeTimeline([diary('d1', at)], [reply('r1', 'd1', at)], [voice('v1', at)]);
  assert.deepEqual(items.map(i => i.kind), ['diary', 'reply', 'voice']);
});

test('mergeTimeline: 空・未指定でも落ちない', () => {
  assert.deepEqual(mergeTimeline(), []);
  assert.deepEqual(mergeTimeline(null, null, null), []);
});

test('pageSlice: 直近ぶんだけ出し、残りを数える', () => {
  const items = Array.from({ length: 100 }, (_, i) => i);
  const { shown, hidden } = pageSlice(items, 30);
  assert.equal(shown.length, 30);
  assert.equal(shown[0], 70);
  assert.equal(hidden, 70);
});

test('pageSlice: 件数より多く求めても全部まで', () => {
  const { shown, hidden } = pageSlice([1, 2], 30);
  assert.deepEqual(shown, [1, 2]);
  assert.equal(hidden, 0);
});

test('photoSearchLabel: 検索中と通常で文言が変わる', () => {
  assert.equal(photoSearchLabel('', 10, 10), '全10枚');
  assert.equal(photoSearchLabel('12月', 3, 10), '3件ヒット');
  assert.equal(photoSearchLabel('12月', 0, 0), '');
});
