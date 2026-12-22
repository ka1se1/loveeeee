// リマインダーの保持判定と、未保存の変更の合流のテスト
// 実行: node --test tools/calendar-sync.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REMINDER_KEEP_MS, keepReminder, stableJson, mergeEvent, reconcileEvents
} from '../js/calendar-core.js';

const MIN = 60000;
const FIRE = Date.parse('2026-12-22T10:00:00.000Z');
const iso = ms => new Date(ms).toISOString();

test('リマインダー: 発火前と、発火後60分までは残す', () => {
  const ev = { createdAt: iso(FIRE - 1000 * MIN) };
  assert.equal(keepReminder(FIRE, FIRE - MIN, ev), true);
  assert.equal(keepReminder(FIRE, FIRE, ev), true);
  assert.equal(keepReminder(FIRE, FIRE + 59 * MIN, ev), true);
  assert.equal(keepReminder(FIRE, FIRE + REMINDER_KEEP_MS, ev), false);
});

test('リマインダー: 発火時刻より後に作成・変更した予定は残さない', () => {
  const now = FIRE + 10 * MIN;
  assert.equal(keepReminder(FIRE, now, { createdAt: iso(FIRE + MIN) }), false);
  assert.equal(keepReminder(FIRE, now, {
    createdAt: iso(FIRE - 1000 * MIN), updatedAt: iso(FIRE + MIN)
  }), false);
  // これから発火するものは、いつ変えたかに関係なく残す
  assert.equal(keepReminder(FIRE, FIRE - MIN, { createdAt: iso(FIRE - 2 * MIN) }), true);
});

test('リマインダー: 作成時刻が無ければ残し、壊れた時刻は外す', () => {
  assert.equal(keepReminder(FIRE, FIRE + 10 * MIN, {}), true);
  assert.equal(keepReminder(NaN, FIRE, {}), false);
});

test('stableJson: キーの順番によらず、読み戻せる', () => {
  const a = { id: 'x', title: 'あ', members: ['m', 'n'], c: undefined, p: { w: 1, h: null } };
  const b = { p: { h: null, w: 1 }, members: ['m', 'n'], title: 'あ', id: 'x' };
  assert.equal(stableJson(a), stableJson(b));
  assert.deepEqual(JSON.parse(stableJson(a)), b);
});

const ev = (id, patch = {}) => ({
  id, title: '元', note: '', comments: [], photos: [], exdates: [], ...patch
});
const snap = (...list) => new Map(list.map(e => [e.id, stableJson(e)]));

test('合流: 自分が変えた項目だけ優先し、相手の変更は残す', () => {
  const merged = mergeEvent(
    ev('a'),
    ev('a', { title: '自分', comments: [{ text: 'わたし' }] }),
    ev('a', { title: '相手', note: '相手メモ', comments: [{ text: 'あいて' }] })
  );
  assert.equal(merged.title, '自分');
  assert.equal(merged.note, '相手メモ');
  assert.deepEqual(merged.comments, [{ text: 'あいて' }, { text: 'わたし' }]);
});

test('合流: 外した写真は戻らず、届いていたコメントは二重にならない', () => {
  const merged = mergeEvent(
    ev('a', { photos: [{ full_path: '1' }, { full_path: '2' }] }),
    ev('a', { photos: [{ full_path: '2' }], comments: [{ text: 'c' }] }),
    ev('a', { photos: [{ full_path: '1' }, { full_path: '2' }, { full_path: '3' }], comments: [{ text: 'c' }] })
  );
  assert.deepEqual(merged.photos.map(p => p.full_path), ['2', '3']);
  assert.equal(merged.comments.length, 1);
});

test('取り直し: 未保存が無ければサーバーの内容になる', () => {
  const a = ev('a'), b = ev('b');
  const r = reconcileEvents([a, b], snap(a, b), [ev('a', { title: '相手' }), ev('c')]);
  assert.deepEqual(r.events.map(e => [e.id, e.title]), [['a', '相手'], ['c', '元']]);
  assert.equal(r.dirty, false);
});

test('取り直し: 未保存の追加・変更・削除を残す', () => {
  const a = ev('a'), del = ev('del');
  const r = reconcileEvents(
    [ev('a', { title: '自分' }), ev('new')],
    snap(a, del),
    [a, del]
  );
  assert.deepEqual(r.events.map(e => [e.id, e.title]), [['a', '自分'], ['new', '元']]);
  assert.equal(r.dirty, true);
  // 送り直せるように「保存済み」はサーバーの内容のまま
  assert.equal(r.snapshot.get('a'), stableJson(a));
  assert.equal(r.snapshot.has('del'), true);
  assert.equal(r.snapshot.has('new'), false);
  assert.deepEqual(r.revived, []);
});

test('取り直し: 相手が消した予定に未保存の変更があれば残して知らせる', () => {
  const a = ev('a');
  const r = reconcileEvents([ev('a', { title: '自分' })], snap(a), []);
  assert.deepEqual(r.events.map(e => e.id), ['a']);
  assert.deepEqual(r.revived.map(e => e.id), ['a']);
  assert.equal(r.dirty, true);
});

test('取り直し: 実は届いていた保存は送り直さない', () => {
  const mine = ev('a', { title: '自分' });
  const r = reconcileEvents([mine], snap(ev('a')), [ev('a', { title: '自分' })]);
  assert.equal(r.dirty, false);
});
