// Asks the real services about large listed companies. CI runs it every week.
import assert from 'node:assert/strict';
import { branches, exists, lookup } from '../src/index.ts';

const o = { timeout: 40_000 };
const [cpall, ptt, scb, known] = await Promise.all([lookup('0107542000011', o), lookup('0107544000108', o), branches('0107536000102', o), exists('0107542000011', o)]);
for (const t of [cpall, ptt]) {
  console.log(t.taxId, t.name, 'vat:', t.vat, 'errors:', t.errors);
  assert.deepEqual(t.errors, {});
  assert.equal(t.vat, true);
  assert.ok(t.company?.nameEn && t.etax);
}
assert.match(cpall.address!.full, /10500$/);
assert.equal(cpall.branch?.registeredOn, '1992-01-01');
assert.ok(scb.length > 100 && scb[0]?.branch === 0);
assert.ok(known);
console.log(`SCB: ${scb.length} branches. PTT in the VAT service: ${ptt.branch ? 'yes' : 'no'}. OK`);
