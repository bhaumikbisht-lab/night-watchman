import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeKey } from '../src/lib/safe-key.js';

test('sanitizeKey lowercases and replaces symbols and spaces with separators', () => {
  assert.equal(sanitizeKey('Night Watch!', 80), 'night-watch');
  assert.equal(sanitizeKey('MiXeD Case_42', 80), 'mixed-case-42');
});

test('sanitizeKey collapses consecutive separators and trims leading and trailing separators', () => {
  assert.equal(sanitizeKey('--alpha !!! beta--', 80), 'alpha-beta');
  assert.equal(sanitizeKey('  safe-key  ', 80), 'safe-key');
});

test('sanitizeKey truncates to the requested length and trims a trailing dash after truncation', () => {
  assert.equal(sanitizeKey('abcdef-ghi', 7), 'abcdef');
  assert.equal(sanitizeKey('abcdefgh', 5), 'abcde');
});

test('sanitizeKey returns an empty string for empty or all-symbol input', () => {
  assert.equal(sanitizeKey('', 80), '');
  assert.equal(sanitizeKey(' !!! -- ??? ', 80), '');
});
