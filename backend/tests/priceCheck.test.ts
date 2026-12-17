// Pruebas de la consulta de precios por código (app "Precios"). Correr: npm test (desde backend/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeCandidates } from '../src/services/priceCheck.js';

test('codeCandidates: EAN-13 con 0 inicial también se busca como UPC-A y al revés', () => {
  assert.deepEqual(codeCandidates(' 7791234567890 '), ['7791234567890']);
  assert.deepEqual(codeCandidates('012345678905'), ['012345678905', '0012345678905']);
  assert.deepEqual(codeCandidates('0012345678905'), ['0012345678905', '012345678905']);
  assert.deepEqual(codeCandidates('ABC-12'), ['ABC-12']);
  assert.deepEqual(codeCandidates(''), []);
});
