// Jalankan dari folder api: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { periksaTanda } from '../src/ringkasan-hq.js';

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const kunci = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const T = 1798275600000;
const tanda = (waktu = T, untuk = 'ar-farm', k = privateKey) => ({ 'x-hq-waktu': String(waktu), 'x-hq-tanda': crypto.sign(null, Buffer.from(`hq-ringkasan:v1:${untuk}:${waktu}`), k).toString('base64url') });

test('tanpa kunci publik alamat ringkasan mati', () => assert.equal(periksaTanda(tanda(), '', T), 503));

test('hanya tanda tangan HQ yang masih berlaku dan untuk AR-FARM yang diterima', () => {
  assert.equal(periksaTanda(tanda(), kunci, T), null);
  assert.equal(periksaTanda(tanda(), kunci, T + 4 * 60_000), null);
  for (const h of [
    {}, { ...tanda(), 'x-hq-tanda': '' }, { ...tanda(), 'x-hq-tanda': 'bukan tanda' }, { ...tanda(), 'x-hq-tanda': ['a', 'b'] },
    { ...tanda(), 'x-hq-waktu': String(T + 1) }, { ...tanda(), 'x-hq-waktu': 'NaN' }, tanda(T - 6 * 60_000), tanda(T + 6 * 60_000),
    tanda(T, 'crm-beautiff'), tanda(T, 'ar-farm', crypto.generateKeyPairSync('ed25519').privateKey),
  ]) assert.equal(periksaTanda(h, kunci, T), 401);
});
