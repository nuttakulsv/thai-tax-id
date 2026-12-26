# Look up a Thai tax ID: VAT status, company name and address

[ภาษาไทย](README.md)

[![ci](https://github.com/nuttakulsv/thai-tax-id/actions/workflows/ci.yml/badge.svg)](https://github.com/nuttakulsv/thai-tax-id/actions/workflows/ci.yml)

Give it a 13-digit Thai tax ID and get the name, address, VAT status and company status from the Revenue Department and the Department of Business Development (DBD). No API key. For TypeScript, JavaScript, Python, PHP, Go and Java.

![A tax invoice form filled in from a tax ID](docs/form.webp)

```ts
import { lookup } from 'thai-tax-id';

const t = await lookup('0107542000011');
t.nameEn         // CP ALL PUBLIC COMPANY LIMITED
t.vat            // true
t.address?.full  // 313 อาคารซี.พี.ทาวเวอร์ ชั้น 24 ถนนสีลม ...
```

Try it: `npx github:nuttakulsv/thai-tax-id 0107542000011`

## Install

| | |
|---|---|
| Node 20+ | `npm i github:nuttakulsv/thai-tax-id` |
| Python 3.9+ | `pip install "git+https://github.com/nuttakulsv/thai-tax-id#subdirectory=python"` |
| Go 1.22+ | `go get github.com/nuttakulsv/thai-tax-id/go` |
| PHP 8.1+ | `composer config repositories.thai-tax-id vcs https://github.com/nuttakulsv/thai-tax-id && composer require nuttakulsv/thai-tax-id` |
| Java 17+ | JitPack: `com.github.nuttakulsv:thai-tax-id:v1.0.0` |

## Why it asks three services

On 26 December 2026 the Revenue Department's VAT service answered "not found" for PTT, while the department's own e-Tax service said PTT is VAT-registered. `lookup()` asks both, plus DBD, and merges the answers. You can also call `vat`, `branches`, `company`, `etax` and `exists` one by one, and `isValid` checks the digits offline.

## Before you go live

- `vat` has three values. `true`: registered. `false`: every service answered and none lists it. `null` (`None`, `nil`): a service was down, so ask again. See `errors` for which one.
- Call it from your server and cache the answer. The Revenue Department does not allow calls from a browser, and we found no published rate limit.
- Let people type the details themselves when a service is down.
- The e-Tax service sometimes takes 5 seconds. If you only need a name and address, call `vat()` first.
- DBD may refuse servers outside Thailand. It answered us from Thailand and gave GitHub's servers HTTP 403. The Revenue Department answered both.
- DBD addresses have no postal code.
- A person's tax ID is their national ID number. Treat the answer as personal data.

`npm run mock` replays recorded answers for your tests. All five languages must give the same answers against it, and CI asks the real Revenue Department services every Monday.

Not affiliated with the Revenue Department or DBD. [MIT](LICENSE)
