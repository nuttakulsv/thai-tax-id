// Replays recorded answers of the real services, plus a few failures. Used by the tests of every language.
//   node test/mock.ts [port]
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const file = (name: string) => new URL(`fixtures/${name}`, import.meta.url);
const read = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : null);
const BROKEN = '0999999999915'; // every service fails
const HALF = '0999999999923'; // DBD's firewall page, e-Tax error, VAT "not found"
const HTML = '<html><body>Request unsuccessful. Incapsula incident ID: 0</body></html>';
const nothing = 'ไม่พบข้อมูลที่ต้องการค้นหา &lt;br&gt; Data not found ';

const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const send = (status: number, type: string, text: string) =>
    res.writeHead(status, { 'Content-Type': `${type}; charset=utf-8` }).end(text);
  const soap = (method: string, inner: string) =>
    send(200, 'application/soap+xml', `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema"><soap:Body><${method}Response xmlns="https://rdws.rd.go.th"><${method}Result>${inner}</${method}Result></${method}Response></soap:Body></soap:Envelope>`);
  const id = (body + req.url).match(/\d{13}/)?.[0] ?? '';
  if (id === BROKEN) return send(500, 'text/html', HTML);

  switch (`${req.method} ${req.url!.replace(/\d{13}$/, '')}`) {
    case 'POST /serviceRD3/vatserviceRD3.asmx': {
      if (!body.includes('<username>anonymous</username>')) return send(500, 'text/plain', 'no login');
      if (body.includes('<ServiceArr ')) {
        const xml = read(`branches-${id}.xml`);
        return xml ? send(200, 'application/soap+xml', xml) : soap('ServiceArr', '<vNID /><vmsgerr />');
      }
      const xml = read(`vat-${id}-${body.match(/<BranchNumber>(\d+)/)?.[1]}.xml`);
      return xml ? send(200, 'application/soap+xml', xml) : soap('Service', `<vNID /><vmsgerr><anyType xsi:type="xsd:string">${nothing}</anyType></vmsgerr>`);
    }
    case 'POST /serviceRD3/checktinpinservice.asmx':
      return read(`etax-${id}.json`)
        ? soap('ServiceTIN', `<vMessageErr /><vID><anyType xsi:type="xsd:string">${id}</anyType></vID><vDigitOk><anyType xsi:type="xsd:string">True</anyType></vDigitOk><vIsExist><anyType xsi:type="xsd:string">Yes</anyType></vIsExist>`)
        : soap('ServiceTIN', `<vMessageErr><anyType xsi:type="xsd:string">${nothing}</anyType></vMessageErr><vID /><vDigitOk /><vIsExist />`);
    case 'POST /etaxapi/services/checkRegstration':
      if (id === HALF) return send(200, 'application/json', '{"status":false,"code":"T999","message":"Error","data":null}');
      return send(200, 'application/json', read(`etax-${id}.json`) ?? '{"status":false,"code":"T002","message":"Tax Not Found","data":null}');
    case 'GET /api/v1/juristic_person/':
      if (id[0] !== '0' || id === HALF) return send(403, 'text/html', HTML);
      return send(200, 'text/html', read(`dbd-${id}.json`) ?? '{"status":{"code":"1004","description":"No data available"},"data":[]}');
  }
  send(404, 'text/plain', 'not found');
});
server.listen(Number(process.argv[2] ?? 9900), '127.0.0.1', () => {
  const { port } = server.address() as { port: number };
  console.log(`Mock: http://127.0.0.1:${port}`);
});
