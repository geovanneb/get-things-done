import assert from 'node:assert/strict';
import { matchesSearch, searchForm, searchWords } from './optionSearch';

assert.deepEqual(searchWords('  '), [], 'nothing typed: no words');
assert.deepEqual(searchWords('Kim  PARK'), ['kim', 'park'], 'words, lower case, extra spaces gone');
assert.equal(searchForm('ＫＩＭ　Ｐａｒｋ'), 'kim park', 'full-width letters and space count as half-width');
assert.equal(searchForm('ヤマダ'), 'やまだ', 'katakana counts as hiragana');

const match = (q: string, label: string, keywords?: string[]) => matchesSearch(searchWords(q), label, keywords);
assert.ok(match('', 'Jane Doe'), 'nothing typed matches everyone');
assert.ok(match('doe jane', 'Jane Doe (STK-0001)'), 'every word, in any order');
assert.ok(!match('jane smith', 'Jane Doe (STK-0001)'), 'one word missing: no match');
assert.ok(match('stk-0001', 'Jane Doe (STK-0001)'), 'found by stakeholder id');
assert.ok(match('northwind', 'Jane Doe', ['Design lead', 'Northwind']), 'found by organization');
assert.ok(match('design', 'Jane Doe', ['Design lead', 'Northwind']), 'found by role');
assert.ok(match('山田', 'Yamada Taro (山田 太郎)'), 'found by kanji');
assert.ok(match('山田太郎', 'Yamada Taro (山田 太郎)'), 'kanji typed without the space between family and given name');
assert.ok(match('やまだ', 'ヤマダ'), 'hiragana typed finds katakana');
console.log('option search: ok');
