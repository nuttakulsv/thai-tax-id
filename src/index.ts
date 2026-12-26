export interface Options {
  /** Milliseconds to wait for each service. Default 10000. */
  timeout?: number;
  /** Send every request to this server instead, for example the mock. */
  baseUrl?: string;
}

export interface Address {
  building: string | null;
  room: string | null;
  floor: string | null;
  village: string | null;
  houseNumber: string | null;
  moo: string | null;
  soi: string | null;
  yaek: string | null;
  street: string | null;
  subdistrict: string | null;
  district: string | null;
  province: string | null;
  /** null when the source is DBD, which has no postal codes. */
  postcode: string | null;
  /** The whole address on one line, ready for a tax invoice. */
  full: string;
}

export interface VatBranch {
  taxId: string;
  /** Registered name of the taxpayer. */
  name: string;
  /** Name of this branch. Often the same as `name`. */
  branchName: string;
  /** 0 is the head office. */
  branch: number;
  address: Address;
  /** VAT registration date, YYYY-MM-DD in the Gregorian calendar. */
  registeredOn: string | null;
}

export interface Company {
  taxId: string;
  name: string;
  nameEn: string | null;
  type: string | null;
  /** As DBD writes it, for example "ยังดำเนินกิจการอยู่". */
  status: string | null;
  registeredOn: string | null;
  capital: number | null;
  paidUpCapital: number | null;
  objective: string | null;
  address: Address;
}

export interface ETax {
  taxId: string;
  name: string;
  vat: boolean;
  /** Whether e-Tax Invoice & e-Receipt approval is still in force. */
  active: boolean;
  registeredOn: string | null;
  endedOn: string | null;
}

export type Source = 'vat' | 'company' | 'etax';

export interface Taxpayer {
  taxId: string;
  /** null when no source knows this number. */
  name: string | null;
  nameEn: string | null;
  address: Address | null;
  /** true: registered. false: every source answered and none lists it. null: a source was down, so ask again. */
  vat: boolean | null;
  branch: VatBranch | null;
  company: Company | null;
  etax: ETax | null;
  /** Sources that did not answer. Their fields above are null because we do not know, not because there is nothing. */
  errors: Partial<Record<Source, string>>;
}

export class TaxIdError extends Error {
  code: 'invalid_id' | 'unavailable';
  constructor(code: TaxIdError['code'], message: string) {
    super(message);
    this.name = 'TaxIdError';
    this.code = code;
  }
}

/** Remove spaces and dashes and turn Thai digits into 0-9. Everything else stays. */
export const normalize = (id: string) =>
  id.replace(/[\s-]/g, '').replace(/[๐-๙]/g, (d) => String(d.charCodeAt(0) - 0x0e50));

/** Check the length and the check digit. No network. */
export function isValid(id: string): boolean {
  const s = normalize(id);
  if (!/^[0-9]{13}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(s[i]) * (13 - i);
  return (11 - (sum % 11)) % 10 === Number(s[12]);
}

/** Ask all three sources at once and merge the answers. */
export async function lookup(id: string, options: Options = {}): Promise<Taxpayer> {
  const taxId = clean(id);
  const errors: Taxpayer['errors'] = {};
  const ask = async <T>(source: Source, answer: Promise<T | null>) => {
    try {
      return await answer;
    } catch (e) {
      errors[source] = (e as Error).message;
      return null;
    }
  };
  const [branch, company, etaxInfo] = await Promise.all([
    ask('vat', vat(taxId, 0, options)),
    ask('company', companyOf(taxId, options)),
    ask('etax', etax(taxId, options)),
  ]);
  if (Object.keys(errors).length === 3) throw new TaxIdError('unavailable', Object.values(errors).join('; '));
  return {
    taxId,
    name: branch?.name ?? company?.name ?? etaxInfo?.name ?? null,
    nameEn: company?.nameEn ?? null,
    address: branch?.address ?? company?.address ?? null,
    vat: branch || etaxInfo?.vat ? true : errors.vat || errors.etax ? null : false,
    branch,
    company,
    etax: etaxInfo,
    errors,
  };
}

/** One VAT branch from the Revenue Department. Branch 0 is the head office. */
export async function vat(id: string, branch = 0, options: Options = {}): Promise<VatBranch | null> {
  if (!Number.isInteger(branch) || branch < 0 || branch > 99999) throw new RangeError('branch must be 0 to 99999');
  const body = `<TIN>${clean(id)}</TIN><Name></Name><ProvinceCode>0</ProvinceCode><BranchNumber>${branch}</BranchNumber><AmphurCode>0</AmphurCode>`;
  // The service can answer with another branch, so keep only the one that was asked for.
  return rows(await soap('vatserviceRD3', 'Service', body, options)).find((b) => b.branch === branch) ?? null;
}

/** Every VAT branch. Large chains have thousands and take a while: raise `timeout`. */
export async function branches(id: string, options: Options = {}): Promise<VatBranch[]> {
  const xml = await soap('vatserviceRD3', 'ServiceArr', `<TINs><string>${clean(id)}</string></TINs>`, options);
  return rows(xml).sort((a, b) => a.branch - b.branch);
}

/** Whether the Revenue Department has this number on file, VAT-registered or not. */
export async function exists(id: string, options: Options = {}): Promise<boolean> {
  const xml = await soap('checktinpinservice', 'ServiceTIN', `<TIN>${clean(id)}</TIN>`, options);
  return values(xml, 'vIsExist')[0] === 'Yes';
}

/** Company registration from the Department of Business Development (DBD). */
export async function company(id: string, options: Options = {}): Promise<Company | null> {
  return companyOf(clean(id), options);
}

/** e-Tax Invoice & e-Receipt approval from the Revenue Department. */
export async function etax(id: string, options: Options = {}): Promise<ETax | null> {
  const taxNo = clean(id);
  const answer = json(
    await request('https://etaxws.rd.go.th/etaxapi/services/checkRegstration', options, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taxNo }),
    }),
  );
  if (answer.code === 'T002') return null;
  const d = answer.data;
  if (answer.code !== 'T001' || !d) throw new TaxIdError('unavailable', `e-Tax service answered ${answer.code}`);
  const endedOn = d.endDatetime?.slice(0, 10) ?? null;
  return {
    taxId: taxNo,
    name: d.taxName,
    vat: d.isVat === 'Y',
    active: !endedOn || endedOn >= bangkokToday(),
    registeredOn: d.registerDatetime?.slice(0, 10) ?? null,
    endedOn,
  };
}

async function companyOf(taxId: string, options: Options): Promise<Company | null> {
  if (taxId[0] !== '0') return null; // DBD only has juristic persons, whose numbers start with 0
  const answer = json(await request(`https://openapi.dbd.go.th/api/v1/juristic_person/${taxId}`, options));
  const code = answer.status?.code;
  if (code === '1004' || code === '1051') return null; // no data, not a juristic person number
  const p = answer.data?.[0]?.['cd:OrganizationJuristicPerson'];
  if (code !== '1000' || !p) throw new TaxIdError('unavailable', `DBD answered ${code}`);
  const a = p['cd:OrganizationJuristicAddress']?.['cr:AddressType'] ?? {};
  const get = (key: string) => text(p[`cd:OrganizationJuristic${key}`]);
  const capital = (key: string) => (get(key) === null ? null : Number(get(key)));
  return {
    taxId,
    name: get('NameTH') ?? '',
    nameEn: get('NameEN'),
    type: get('Type'),
    status: get('Status'),
    registeredOn: get('RegisterDate')?.replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3') ?? null,
    capital: capital('RegisterCapital'),
    paidUpCapital: capital('PaidUpCapital'),
    objective: text(p['cd:OrganizationJuristicObjective']?.['td:JuristicObjective']?.['td:JuristicObjectiveTextTH']),
    address: address({
      building: a['cd:Building'],
      room: a['cd:RoomNo'],
      floor: a['cd:Floor'],
      village: a['cd:Village'],
      houseNumber: a['cd:AddressNo'],
      moo: a['cd:Moo'],
      soi: a['cd:Soi'] ?? a['cd:Trok'],
      yaek: a['cd:Yaek'],
      street: a['cd:Road'],
      subdistrict: a['cd:CitySubDivision']?.['cr:CitySubDivisionTextTH'],
      district: a['cd:City']?.['cr:CityTextTH'],
      province: a['cd:CountrySubDivision']?.['cr:CountrySubDivisionTextTH'],
    }),
  };
}

function clean(id: string): string {
  if (!isValid(id)) throw new TaxIdError('invalid_id', 'not a valid 13-digit Thai tax ID');
  return normalize(id);
}

async function request(url: string, { timeout = 10_000, baseUrl }: Options, init?: RequestInit): Promise<string> {
  const { host, pathname } = new URL(url);
  let reason;
  try {
    const res = await fetch(baseUrl ? baseUrl + pathname : url, { ...init, signal: AbortSignal.timeout(timeout) });
    if (res.ok) return await res.text();
    reason = `HTTP ${res.status}`;
  } catch (e) {
    reason = (e as Error).name === 'TimeoutError' ? `no answer in ${timeout} ms` : 'connection failed';
  }
  throw new TaxIdError('unavailable', `${host}: ${reason}`);
}

function json(body: string): any {
  try {
    return JSON.parse(body) ?? {};
  } catch {
    throw new TaxIdError('unavailable', 'the answer is not JSON'); // DBD's firewall answers with an HTML page
  }
}

async function soap(service: string, method: string, body: string, options: Options): Promise<string> {
  const xml = await request(`https://rdws.rd.go.th/serviceRD3/${service}.asmx`, options, {
    method: 'POST',
    headers: { 'Content-Type': 'application/soap+xml; charset=utf-8' },
    body: `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><${method} xmlns="https://rdws.rd.go.th/serviceRD3/${service}"><username>anonymous</username><password>anonymous</password>${body}</${method}></soap:Body></soap:Envelope>`,
  });
  if (!xml.includes(`<${method}Result>`)) throw new TaxIdError('unavailable', 'rdws.rd.go.th: unexpected answer');
  const message = values(xml, 'vmsgerr')[0] ?? values(xml, 'vMessageErr')[0];
  if (message && !message.includes('not found')) throw new TaxIdError('unavailable', `rdws.rd.go.th: ${message}`);
  return xml;
}

/** The service sends one list per field: <vName><anyType>first</anyType><anyType>second</anyType></vName>. */
function values(xml: string, field: string): string[] {
  const list = xml.match(new RegExp(`<${field}>(.*?)</${field}>`, 's'))?.[1] ?? '';
  return [...list.matchAll(/<anyType[^>]*?(?:\/>|>(.*?)<\/anyType>)/gs)].map((m) => decode(m[1] ?? ''));
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const decode = (s: string) =>
  s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) =>
    name ? (ENTITIES[name] ?? all) : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec)),
  );

function rows(xml: string): VatBranch[] {
  const f = (name: string) => values(xml, name);
  const [id, title, name, surname, branchTitle, branchName, branch, date] = [
    'vNID', 'vtitleName', 'vName', 'vSurname', 'vBranchTitleName', 'vBranchName', 'vBranchNumber', 'vBusinessFirstDate',
  ].map(f) as [string[], string[], string[], string[], string[], string[], string[], string[]];
  const a = {
    building: f('vBuildingName'), room: f('vRoomNumber'), floor: f('vFloorNumber'), village: f('vVillageName'),
    houseNumber: f('vHouseNumber'), moo: f('vMooNumber'), soi: f('vSoiName'), yaek: f('vYaek'), street: f('vStreetName'),
    subdistrict: f('vThambol'), district: f('vAmphur'), province: f('vProvince'), postcode: f('vPostCode'),
  };
  const join = (...parts: unknown[]) => parts.map(text).filter(Boolean).join(' ');
  return id.map((taxId, i) => ({
    taxId,
    name: join(title[i], name[i], surname[i]),
    branchName: join(branchTitle[i], branchName[i]),
    branch: Number(branch[i]),
    address: address(Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v[i]]))),
    registeredOn: text(date[i])?.replace(/^\d{4}/, (y) => String(Number(y) - 543)) ?? null, // Buddhist year
  }));
}

/** Both services write "nothing" as "-", an empty string or null. */
function text(value: unknown): string | null {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s === '' || s === '-' ? null : s;
}

function address(raw: Record<string, unknown>): Address {
  const v = (key: string) => text(raw[key]);
  const province = v('province');
  const bangkok = province === 'กรุงเทพมหานคร';
  const a = {
    building: v('building'), room: v('room'), floor: v('floor'), village: v('village'), houseNumber: v('houseNumber'),
    moo: v('moo'), soi: v('soi'), yaek: v('yaek'), street: v('street'),
    subdistrict: v('subdistrict')?.replace(/^(แขวง|ตำบล)/, '') ?? null,
    district: v('district')?.replace(/^(เขต|อำเภอ)/, '') ?? null,
    province,
    postcode: v('postcode'),
  };
  const part = (label: string, value: string | null) => (value ? label + value : null);
  const full = [
    a.houseNumber,
    part('หมู่ที่ ', a.moo),
    part('อาคาร', a.building),
    part('ห้อง ', a.room),
    part('ชั้น ', a.floor),
    part('หมู่บ้าน', a.village),
    part('ซอย', a.soi),
    part('แยก ', a.yaek),
    part('ถนน', a.street),
    part(bangkok ? 'แขวง' : 'ตำบล', a.subdistrict),
    part(bangkok ? 'เขต' : 'อำเภอ', a.district),
    part(bangkok ? '' : 'จังหวัด', a.province),
    a.postcode,
  ].filter(Boolean).join(' ');
  return { ...a, full };
}

const bangkokToday = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
