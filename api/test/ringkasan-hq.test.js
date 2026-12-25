// Jalankan dari folder api: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { periksaToken } from '../src/ringkasan-hq.js';

const TOKEN = 'a'.repeat(40);

test('tanpa token di server, atau token terlalu pendek, alamat ringkasan mati', () => {
  assert.equal(periksaToken(TOKEN, undefined), 503);
  assert.equal(periksaToken('', ''), 503);
  assert.equal(periksaToken('pendek', 'pendek'), 503);
});

test('hanya token yang sama persis yang diterima', () => {
  assert.equal(periksaToken(undefined, TOKEN), 401);
  assert.equal(periksaToken('b'.repeat(40), TOKEN), 401);
  assert.equal(periksaToken([TOKEN, TOKEN], TOKEN), 401);
  assert.equal(periksaToken(TOKEN, TOKEN), null);
});
