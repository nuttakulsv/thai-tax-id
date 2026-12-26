import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { branches, company, etax, exists, isValid, lookup, normalize, TaxIdError, vat } from '../src/index.ts';

const mock = spawn(process.execPath, [new URL('mock.ts', import.meta.url).pathname, '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
const o = { baseUrl: '' };
before(async () => {
  const [line] = await once(mock.stdout, 'data');
  o.baseUrl = String(line).replace('Mock: ', '').trim();
});
after(() => mock.kill());
const code = (c: string) => (e: unknown) => e instanceof TaxIdError && e.code === c;

test('check digit', () => {
  for (const id of ['0107542000011', '0-1075-42000-01-1', '๐๑๐๗๕๔๒๐๐๐๐๑๑', ' 1234567890121 ']) assert.ok(isValid(id), id);
  for (const id of ['0107542000012', '010754200001', '01075420000111', '', 'abc', '0107542000011x']) assert.ok(!isValid(id), id);
  assert.equal(normalize('๐-1075'), '01075');
});

test('every language gives these answers', async () => {
  const expected = JSON.parse(readFileSync(new URL('expected.json', import.meta.url), 'utf8'));
  for (const want of expected) assert.deepEqual(await lookup(want.taxId, o), want);
});

test('a head office', async () => {
  const t = await lookup('0107542000011', o);
  assert.equal(t.name, 'บริษัท ซีพี ออลล์ จำกัด (มหาชน)');
  assert.equal(t.address?.full, '313 อาคารซี.พี.ทาวเวอร์ ชั้น 24 ถนนสีลม แขวงสีลม เขตบางรัก กรุงเทพมหานคร 10500');
  assert.equal(t.vat, true);
  assert.equal(t.branch?.registeredOn, '1992-01-01'); // sent as 2535-01-01
  assert.equal(t.company?.registeredOn, '1999-03-12');
  assert.equal(t.company?.paidUpCapital, 8983101348);
});

test('VAT-registered even though the VAT service does not know it', async () => {
  const t = await lookup('0107544000108', o);
  assert.equal(t.branch, null);
  assert.equal(t.vat, true);
  assert.equal(t.name, 'บริษัท ปตท. จำกัด (มหาชน)');
});

test('a person, outside Bangkok, with an escaped shop name', async () => {
  const t = await lookup('1234567890121', o);
  assert.equal(t.name, 'นาย สมชาย ใจดี');
  assert.equal(t.branch?.branchName, 'ร้าน ก & ข ตัวอย่าง');
  assert.equal(t.address?.full, '99/1 หมู่ที่ 4 ตำบลสุเทพ อำเภอเมืองเชียงใหม่ จังหวัดเชียงใหม่ 50200');
  assert.deepEqual(t.errors, {}); // DBD must not be asked about people
});

test('"not registered" is not the same as "we do not know"', async () => {
  const none = await lookup('0000000000019', o);
  assert.equal(none.vat, false);
  assert.equal(none.name, null);
  const half = await lookup('0999999999923', o);
  assert.equal(half.vat, null);
  assert.deepEqual(Object.keys(half.errors).sort(), ['company', 'etax']);
  await assert.rejects(lookup('0999999999915', o), code('unavailable'));
});

test('single services', async () => {
  assert.equal((await vat('0107542000011', 1, o))?.address.building, 'พัฒน์พงศ์');
  assert.equal(await vat('0107542000011', 99999, o), null);
  await assert.rejects(vat('0107542000011', -1, o), RangeError);
  assert.deepEqual((await branches('0107536000102', o)).map((b) => [b.branch, b.address.postcode]), [[0, '10900'], [1, '10200'], [2, '10500']]);
  assert.deepEqual(await branches('0000000000019', o), []);
  assert.equal(await exists('0107542000011', o), true);
  assert.equal(await exists('0000000000019', o), false);
  assert.equal(await company('0000000000019', o), null);
  assert.equal((await etax('0107542000011', o))?.active, true);
  await assert.rejects(company('0999999999923', o), code('unavailable'));
  await assert.rejects(etax('0999999999923', o), code('unavailable'));
});

test('a bad number never leaves the machine', async () => {
  for (const f of [lookup, branches, exists, company, etax]) await assert.rejects(f('0107542000012', { baseUrl: 'http://127.0.0.1:1' }), code('invalid_id'));
  await assert.rejects(vat('</TIN>', 0, o), code('invalid_id'));
});

test('a slow service', async () => {
  const slow = createServer(() => {}).listen(0, '127.0.0.1');
  await once(slow, 'listening');
  const { port } = slow.address() as { port: number };
  await assert.rejects(etax('0107542000011', { baseUrl: `http://127.0.0.1:${port}`, timeout: 100 }), /no answer in 100 ms/);
  slow.closeAllConnections();
  slow.close();
});
