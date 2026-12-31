// Jalankan dari folder api: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { periksaKunci, SKEMA } from '../src/papan.js';

const kunci = crypto.randomBytes(32).toString('hex');
const sidik = crypto.createHash('sha256').update(kunci).digest('hex');

test('tanpa sidik kunci alamat papan mati', () => assert.equal(periksaKunci({ authorization: `Bearer ${kunci}` }, ''), 503));

test('hanya kunci yang benar yang diterima', () => {
  assert.equal(periksaKunci({ authorization: `Bearer ${kunci}` }, sidik), null);
  for (const authorization of [undefined, '', kunci, `Bearer ${sidik}`, `Bearer ${kunci}0`, `Bearer ${kunci.toUpperCase()}x`])
    assert.equal(periksaKunci({ authorization }, sidik), 401);
});

test('isi papan yang tidak wajar ditolak', () => {
  const baik = { papan_id: 'a'.repeat(20), uji: true, kandang: '2', tanggal: '2026-12-31' };
  assert.equal(SKEMA.safeParse(baik).success, true);
  for (const ubah of [{ mati: -1 }, { mati: 1.5 }, { pagi_kg: 5000 }, { uji: undefined }, { tanggal: '31/12/2026' }, { papan_id: 'x' }, { lain: 1 }])
    assert.equal(SKEMA.safeParse({ ...baik, ...ubah }).success, false);
});
