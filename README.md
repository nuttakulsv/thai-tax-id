# ค้นข้อมูลบริษัทจากเลขผู้เสียภาษี ตรวจ VAT ฟรี ไม่ต้องขอ API key

[English](README.en.md) · [ลองเลย](#ลองเลย) · [ใส่ในโปรเจกต์](#ใส่ในโปรเจกต์) · [เรื่องที่ควรรู้](#เรื่องที่ควรรู้ก่อนใช้จริง) · [ทดสอบถึงไหนแล้ว](#ทดสอบถึงไหนแล้ว)

[![ci](https://github.com/nuttakulsv/thai-tax-id/actions/workflows/ci.yml/badge.svg)](https://github.com/nuttakulsv/thai-tax-id/actions/workflows/ci.yml)

ใส่เลข 13 หลัก ได้ชื่อ ที่อยู่ สถานะ VAT และสถานะบริษัท จากระบบของกรมสรรพากรและกรมพัฒนาธุรกิจการค้า (DBD) ใช้ได้กับ TypeScript, JavaScript, Python, PHP, Go และ Java

![ฟอร์มขอใบกำกับภาษีที่เติมชื่อ ที่อยู่ สาขา และรหัสไปรษณีย์ของซีพี ออลล์ให้แล้วจากเลขผู้เสียภาษี](docs/form.webp)

```ts
import { lookup } from 'thai-tax-id';

const t = await lookup('0107542000011');
t.name             // บริษัท ซีพี ออลล์ จำกัด (มหาชน)
t.vat              // true
t.address?.full    // 313 อาคารซี.พี.ทาวเวอร์ ชั้น 24 ถนนสีลม แขวงสีลม เขตบางรัก กรุงเทพมหานคร 10500
t.company?.status  // ยังดำเนินกิจการอยู่
```

## ลองเลย

ต้องมี Node 20 ขึ้นไป

```bash
npx github:nuttakulsv/thai-tax-id 0107542000011
```

อยากลองฟอร์มในภาพ ใช้ Node 24

```bash
git clone https://github.com/nuttakulsv/thai-tax-id && cd thai-tax-id
npm run demo
```

## ถามที่เดียวไม่พอ

บริการตรวจ VAT ของสรรพากรตอบว่า "ไม่พบข้อมูล" กับเลขของ ปตท. แต่ระบบ e-Tax ของสรรพากรเองบอกว่า ปตท. จด VAT แล้ว (ลองเมื่อ 26 ธ.ค. 2569) `lookup()` จึงถามสามแห่งพร้อมกันแล้วรวมคำตอบให้

| แหล่งข้อมูล | ได้อะไร | เรียกแยก |
|---|---|---|
| VAT ของกรมสรรพากร | ชื่อ ที่อยู่พร้อมรหัสไปรษณีย์ วันที่จด VAT ทุกสาขา | `vat(id, branch)` `branches(id)` |
| ทะเบียนนิติบุคคลของ DBD | ชื่อไทยและอังกฤษ สถานะ ทุนจดทะเบียน ที่อยู่ | `company(id)` |
| e-Tax ของกรมสรรพากร | ออกใบกำกับภาษีอิเล็กทรอนิกส์ได้หรือไม่ จด VAT หรือไม่ | `etax(id)` |
| เลขผู้เสียภาษีของกรมสรรพากร | มีเลขนี้ในระบบหรือไม่ | `exists(id)` |

ถ้าแค่อยากเช็กว่าพิมพ์เลขถูกไหม ใช้ `isValid(id)` ไม่ต้องต่อเน็ต

## ใส่ในโปรเจกต์

### TypeScript / JavaScript

```bash
npm i github:nuttakulsv/thai-tax-id
```

เรียกจากฝั่งเซิร์ฟเวอร์ เพราะบริการของสรรพากรไม่เปิดให้เบราว์เซอร์เรียกตรง ดู[ตัวอย่างที่มีแคชแล้ว](examples/demo.ts)

### Python

```bash
pip install "git+https://github.com/nuttakulsv/thai-tax-id#subdirectory=python"
```

```python
import thai_tax_id

t = thai_tax_id.lookup("0107542000011")
print(t.name, t.vat, t.address.full if t.address else None)
```

### PHP

```bash
composer config repositories.thai-tax-id vcs https://github.com/nuttakulsv/thai-tax-id
composer require nuttakulsv/thai-tax-id
```

```php
use Nuttakulsv\ThaiTaxId\ThaiTaxId;

$t = (new ThaiTaxId())->lookup('0107542000011');
echo $t->name, $t->address?->full;
```

### Go

```bash
go get github.com/nuttakulsv/thai-tax-id/go
```

```go
import taxid "github.com/nuttakulsv/thai-tax-id/go"

var client taxid.Client
t, err := client.Lookup(ctx, "0107542000011")
```

### Java

```xml
<repositories>
  <repository><id>jitpack.io</id><url>https://jitpack.io</url></repository>
</repositories>

<dependency>
  <groupId>com.github.nuttakulsv</groupId>
  <artifactId>thai-tax-id</artifactId>
  <version>v1.0.0</version>
</dependency>
```

```java
var t = new ThaiTaxId().lookup("0107542000011");
System.out.println(t.name() + " " + t.vat());
```

ต้องใช้ Node 20, Python 3.9, PHP 8.1, Go 1.22 หรือ Java 17 ขึ้นไป มีแค่ Java ที่พ่วงไลบรารีอื่น คือ Jackson

## เรื่องที่ควรรู้ก่อนใช้จริง

**`vat` มีสามค่า** อย่าเช็กแค่ `if (!t.vat)`

| ค่า | แปลว่า | ควรทำ |
|---|---|---|
| `true` | จด VAT แล้ว | ใช้ได้เลย |
| `false` | ถามได้ครบ แต่ไม่พบ | ให้คนตรวจซ้ำ อย่าปฏิเสธอัตโนมัติ |
| `null` | บางระบบไม่ตอบ จึงยังไม่รู้ | ลองใหม่ ดูระบบที่ล่มได้ใน `errors` |

ใน Python ค่า `null` คือ `None` ส่วน Go คือ `nil`

- **เก็บแคชไว้** ข้อมูลไม่ได้เปลี่ยนทุกนาที ตัวอย่างเก็บไว้ 1 วัน และเราไม่พบประกาศว่าเรียกได้กี่ครั้ง
- **ให้ผู้ใช้แก้เองได้เสมอ** ระบบหน่วยงานล่มได้ อย่าให้ร้านออกบิลไม่ได้เพราะเรื่องนี้
- **e-Tax บางครั้งช้า 5 วินาที** ถ้าต้องการแค่ชื่อกับที่อยู่ เรียก `vat()` ก่อน ปกติตอบไม่ถึงครึ่งวินาที
- **DBD อาจไม่รับเซิร์ฟเวอร์นอกไทย** ตอนลอง เครื่องในไทยเรียกได้ แต่เซิร์ฟเวอร์ของ GitHub ได้ HTTP 403 ถ้าเว็บคุณอยู่บนคลาวด์ต่างประเทศ ให้ลองก่อน ส่วนของสรรพากรเรียกได้ทั้งสองที่
- **ที่อยู่จาก DBD ไม่มีรหัสไปรษณีย์** จะเจอเมื่อระบบ VAT ไม่พบเลขนั้น
- **`branches()` ของเครือใหญ่ช้า** ไทยพาณิชย์มี 645 สาขา ใช้ราว 4 วินาที ให้เพิ่ม timeout
- **เลขของบุคคลธรรมดาคือเลขบัตรประชาชน** ชื่อและที่อยู่ที่ได้เป็นข้อมูลส่วนบุคคล เก็บเท่าที่ต้องใช้
- **`exists()` ตอบกว้าง** เลข `0000000000019` ก็ยังได้คำตอบว่ามี อย่าใช้แทนการตรวจ VAT

วันที่ทุกช่องเป็น ค.ศ. แบบ `YYYY-MM-DD` (ระบบ VAT ส่งมาเป็น พ.ศ. แปลงให้แล้ว)

## เขียนเทสต์โดยไม่เรียกระบบจริง

`npm run mock` เปิดเซิร์ฟเวอร์ที่ตอบด้วยคำตอบจริงที่บันทึกไว้ แล้วตั้ง `baseUrl` เป็น `http://127.0.0.1:9900`

| เลข | จำลองอะไร |
|---|---|
| `0107542000011` | พบครบทุกแหล่ง |
| `0107544000108` | ระบบ VAT ไม่พบ แต่จด VAT แล้ว |
| `1234567890121` | บุคคลธรรมดาที่จด VAT (คนสมมติ) |
| `0000000000019` | ไม่พบที่ไหนเลย |
| `0999999999923` | บางระบบล่ม |
| `0999999999915` | ล่มทุกระบบ |

## ทดสอบถึงไหนแล้ว

- ทั้งห้าภาษาผ่านเทสต์กับเซิร์ฟเวอร์จำลองตัวเดียวกัน และต้องได้คำตอบตรงกันทุกช่อง
- CI เรียกระบบจริงของสรรพากรทุกวันจันทร์ ถ้าเปลี่ยนรูปแบบ ป้ายด้านบนจะแดง ส่วน DBD ลองจากเครื่องในไทยเอง เพราะ CI ถูกปฏิเสธ
- ยังไม่เจอตัวอย่างจริงของบริษัทที่ e-Tax สิ้นสุดแล้ว ช่อง `endedOn` จึงทำตาม[เอกสารของสรรพากร](https://www.rd.go.th/62829.html)

## ที่มาของข้อมูล

[VAT](https://www.rd.go.th/42535.html) · [เลขผู้เสียภาษี](https://www.rd.go.th/42533.html) · [e-Tax](https://www.rd.go.th/62829.html) · [ทะเบียนนิติบุคคล](https://opendata.dbd.go.th/en/dataset/dataset_11_03)

โปรเจกต์นี้ไม่ใช่ของกรมสรรพากรหรือ DBD เรื่องที่มีผลทางภาษีให้ยึดข้อมูลบนเว็บไซต์ของหน่วยงาน

## โปรเจกต์ที่เกี่ยวข้อง

[thai-etax-invoice](https://github.com/nuttakulsv/thai-etax-invoice) สร้างและเซ็น XML ของ e-Tax Invoice · [bahttext](https://github.com/nuttakulsv/bahttext) จำนวนเงินเป็นตัวหนังสือ · [thaid](https://github.com/nuttakulsv/thaid) ล็อกอินด้วย ThaID · [tangrath-login](https://github.com/nuttakulsv/tangrath-login) ล็อกอินด้วยทางรัฐ

[MIT](LICENSE) ถ้าช่วยให้ลูกค้าคุณกรอกฟอร์มน้อยลง กดดาวให้ด้วยนะครับ
