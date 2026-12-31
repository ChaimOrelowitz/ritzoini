// Texting, read from Airtable by column name. Run: node --test test/texting.test.js
process.env.AIRTABLE_API_KEY = 'test';
process.env.AIRTABLE_PEER_BASE_ID = 'appTest';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const A = require('../utils/airtable');
const f = (name, type = 'singleSelect') => ({ name, type });

test('finds the column, and never guesses between two', () => {
  assert.equal(A.pickTextingField([f('Status'), f('Texting?')]).field.name, 'Texting?');
  assert.equal(A.pickTextingField([f('Text Reminder Sent'), f('Has Texting', 'checkbox')]).field.name, 'Has Texting');
  assert.equal(A.pickTextingField([f('Context'), f('SMS')]).field.name, 'SMS');
  assert.equal(A.pickTextingField([f('Text notes', 'multilineText'), f('Context')]).field, null);
  const two = A.pickTextingField([f('Can text'), f('SMS ok')]);
  assert.equal(two.field, null);
  assert.deepEqual(two.candidates, ['Can text', 'SMS ok']);
});

test('yes, no, own words, blank', () => {
  assert.equal(A.textingValue('yes', 'singleSelect'), 'Yes');
  assert.equal(A.textingValue('No', 'singleSelect'), 'No');
  assert.equal(A.textingValue('Flip phone', 'singleSelect'), 'Flip phone');
  assert.equal(A.textingValue(undefined, 'singleSelect'), null);
  assert.equal(A.textingValue(undefined, 'checkbox'), 'No');
  assert.equal(A.textingValue(true, 'checkbox'), 'Yes');
  assert.equal(A.textingValue(['Yes'], 'multipleLookupValues'), 'Yes');
});

test('reads only my caseload, with GET', async () => {
  const urls = [], real = global.fetch;
  global.fetch = async (url, opts = {}) => {
    assert.equal(opts.method || 'GET', 'GET');
    urls.push(decodeURIComponent(url));
    const body = url.includes('/meta/') ? { tables: [{ id: A.TABLES.peers, fields: [f('Texting?')] }] }
      : url.includes(A.TABLES.supervisors) ? { fields: { Peers: ['rec1', 'rec2'] } }
      : { records: [{ id: 'rec1', fields: { 'Texting?': 'Yes' } }, { id: 'rec2', fields: {} }] };
    return { ok: true, json: async () => body };
  };
  try {
    assert.deepEqual(await A.fetchTexting('recSup'), { column: 'Texting?', candidates: ['Texting?'], peers: { rec1: 'Yes', rec2: null } });
    assert.equal(urls[0], 'https://api.airtable.com/v0/meta/bases/appTest/tables');
  } finally { global.fetch = real; }
});
