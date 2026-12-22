// 予定名の候補（集計・並び・絞り込み）のテスト
// 実行: node --test tools/title-suggest.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suggestTitles, titleKey, SUGGEST_MAX } from '../js/title-suggest.js';

const ev = (title, createdAt, patch = {}) => ({ title, createdAt, date: '2026-01-01', ...patch });
const titles = list => list.map(x => x.title);

test('使った回数の多い順に並ぶ', () => {
  const list = suggestTitles([
    ev('映画', '2026-12-01'),
    ev('ディナー', '2026-01-01'), ev('ディナー', '2026-01-02'), ev('ディナー', '2026-01-03'),
    ev('バイト', '2026-02-01'), ev('バイト', '2026-02-02')
  ]);
  assert.deepEqual(titles(list), ['ディナー', 'バイト', '映画']);
  assert.deepEqual(list.map(x => x.count), [3, 2, 1]);
});

test('同じ回数なら直近に使った順（元の並びによらない）', () => {
  const a = ev('A', '2026-03-01'), b = ev('B', '2026-05-01'), c = ev('C', '2026-04-01');
  assert.deepEqual(titles(suggestTitles([a, b, c])), ['B', 'C', 'A']);
  assert.deepEqual(titles(suggestTitles([c, a, b])), ['B', 'C', 'A']);
});

test('createdAt の無い古い予定は、予定の日付で比べる', () => {
  const old = ev('旅行', undefined, { date: '2025-08-01' });
  const older = ev('花火', undefined, { date: '2024-08-01' });
  const recent = ev('映画', '2026-01-01T00:00:00.000Z', { date: '2023-01-01' });
  assert.deepEqual(titles(suggestTitles([older, old, recent])), ['映画', '旅行', '花火']);
});

test('部分一致で絞り込み、空欄なら全部', () => {
  const list = [ev('記念日ディナー', '2026-01-03'), ev('ディナー', '2026-01-02'), ev('映画', '2026-01-01')];
  assert.deepEqual(titles(suggestTitles(list, 'ディナー')), ['記念日ディナー', 'ディナー']);
  assert.deepEqual(titles(suggestTitles(list, '画')), ['映画']);
  assert.deepEqual(titles(suggestTitles(list, '  ')), ['記念日ディナー', 'ディナー', '映画']);
  assert.deepEqual(suggestTitles(list, 'ない名前'), []);
});

test('絞り込みは大文字小文字・全角半角・ひらがなカタカナを区別しない', () => {
  const list = [ev('Movie Night', '2026-01-02'), ev('ディナー', '2026-01-01')];
  assert.deepEqual(titles(suggestTitles(list, 'ｍｏｖｉｅ')), ['Movie Night']);
  assert.deepEqual(titles(suggestTitles(list, 'でぃ')), ['ディナー']);
});

test('記号はただの文字として扱う', () => {
  const list = [ev('<b>50%</b>', '2026-01-02'), ev('a.c', '2026-01-01'), ev('abc', '2026-01-03')];
  assert.deepEqual(titles(suggestTitles(list, 'a.c')), ['a.c']);
  assert.deepEqual(titles(suggestTitles(list, '<b>')), ['<b>50%</b>']);
});

test('重複はまとめ、表記・ラベル・場所は直近の予定のもの', () => {
  const list = suggestTitles([
    ev('Dinner', '2026-05-01', { label: 'coral', location: '渋谷' }),
    ev(' dinner ', '2026-01-01', { label: 'rose', location: '新宿' }),
    ev('ｄｉｎｎｅｒ', '2026-02-01', { label: 'mint', location: '' })
  ]);
  assert.equal(list.length, 1);
  assert.equal(list[0].count, 3);
  assert.equal(list[0].title, 'Dinner');
  assert.equal(list[0].last.label, 'coral');
  assert.equal(list[0].last.location, '渋谷');
  assert.equal(titleKey(' Ｄinner '), titleKey('dinner'));
});

test('空のタイトルや壊れたデータは除く', () => {
  assert.deepEqual(titles(suggestTitles([
    ev('', '2026-01-01'), ev('   ', '2026-01-01'), ev('　', '2026-01-01'),
    ev(null, '2026-01-01'), ev(undefined, '2026-01-01'), null, ev('映画', '2026-01-01')
  ])), ['映画']);
  assert.deepEqual(suggestTitles([]), []);
  assert.deepEqual(suggestTitles(null), []);
});

test('件数の上限と、元の配列を変えないこと', () => {
  const list = Array.from({ length: 12 }, (_, i) => ev('予定' + i, '2026-01-' + String(i + 1).padStart(2, '0')));
  const before = JSON.stringify(list);
  assert.equal(SUGGEST_MAX, 8);
  assert.equal(suggestTitles(list).length, 8);
  assert.equal(suggestTitles(list, '', 3).length, 3);
  assert.equal(suggestTitles(list)[0].title, '予定11');
  assert.equal(JSON.stringify(list), before);
});
