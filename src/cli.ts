#!/usr/bin/env node
import { lookup, normalize } from './index.ts';

const args = process.argv.slice(2);
const ids = args.filter((a) => a !== '--json');
if (!ids.length) {
  console.error('ใช้: thai-tax-id <เลขผู้เสียภาษี 13 หลัก> [...] [--json]');
  process.exit(2);
}
for (const id of ids) {
  try {
    const t = await lookup(id);
    if (args.includes('--json')) {
      console.log(JSON.stringify(t));
      continue;
    }
    console.log(`${t.taxId}  ${t.name ?? 'ไม่พบข้อมูล'}`);
    if (t.nameEn) console.log(`  ชื่ออังกฤษ  ${t.nameEn}`);
    console.log(`  VAT        ${t.vat ? 'จดทะเบียนแล้ว' : t.vat === null ? 'ยังไม่รู้ ระบบบางส่วนไม่ตอบ' : 'ไม่พบการจดทะเบียน'}`);
    if (t.address) console.log(`  ที่อยู่       ${t.address.full}`);
    if (t.company) console.log(`  สถานะ      ${t.company.status}`);
    if (t.etax) console.log(`  e-Tax      ${t.etax.active ? 'ใช้ได้' : 'สิ้นสุดแล้ว'}`);
    for (const message of Object.values(t.errors)) console.log(`  ไม่ตอบ      ${message}`);
  } catch (e) {
    console.error(`${normalize(id)}  ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
