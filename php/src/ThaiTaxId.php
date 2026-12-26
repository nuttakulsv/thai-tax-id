<?php

declare(strict_types=1);

namespace Nuttakulsv\ThaiTaxId;

/** Look up a Thai tax ID at the Revenue Department and DBD. */
final class ThaiTaxId
{
    /** @param ?string $baseUrl send every request to this server instead, for example the mock */
    public function __construct(private readonly float $timeout = 10, private readonly ?string $baseUrl = null)
    {
    }

    /** Remove spaces and dashes and turn Thai digits into 0-9. */
    public static function normalize(string $id): string
    {
        return strtr((string) preg_replace('/[\s-]/u', '', $id), ['๐' => '0', '๑' => '1', '๒' => '2', '๓' => '3', '๔' => '4', '๕' => '5', '๖' => '6', '๗' => '7', '๘' => '8', '๙' => '9']);
    }

    /** Check the length and the check digit. No network. */
    public static function isValid(string $id): bool
    {
        $s = self::normalize($id);
        if (!preg_match('/^[0-9]{13}$/D', $s)) {
            return false;
        }
        $sum = 0;
        for ($i = 0; $i < 12; $i++) {
            $sum += (int) $s[$i] * (13 - $i);
        }
        return (11 - $sum % 11) % 10 === (int) $s[12];
    }

    /** Ask all three sources at once and merge the answers. */
    public function lookup(string $id): Taxpayer
    {
        $id = self::clean($id);
        $calls = ['vat' => $this->vatCall($id, 0), 'company' => $this->companyCall($id), 'etax' => $this->etaxCall($id)];
        $errors = [];
        $found = [];
        foreach ($this->run($calls) as $name => $answer) {
            if ($answer instanceof Unavailable) {
                $errors[$name] = $answer->getMessage();
            } else {
                $found[$name] = $answer;
            }
        }
        if (count($errors) === 3) {
            throw new Unavailable(implode('; ', $errors));
        }
        $branch = $found['vat'] ?? null;
        $company = $found['company'] ?? null;
        $etax = $found['etax'] ?? null;
        $unknown = isset($errors['vat']) || isset($errors['etax']);
        return new Taxpayer(
            taxId: $id,
            name: $branch?->name ?? $company?->name ?? $etax?->name,
            nameEn: $company?->nameEn,
            address: $branch?->address ?? $company?->address,
            vat: $branch || $etax?->vat ? true : ($unknown ? null : false),
            branch: $branch,
            company: $company,
            etax: $etax,
            errors: $errors,
        );
    }

    /** One VAT branch from the Revenue Department. Branch 0 is the head office. */
    public function vat(string $id, int $branch = 0): ?VatBranch
    {
        if ($branch < 0 || $branch > 99999) {
            throw new \RangeException('branch must be 0 to 99999');
        }
        return $this->one($this->vatCall(self::clean($id), $branch));
    }

    /**
     * Every VAT branch. Large chains have thousands and take a while: raise the timeout.
     * @return list<VatBranch>
     */
    public function branches(string $id): array
    {
        $rows = self::rows($this->one($this->soap('vatserviceRD3', 'ServiceArr', '<TINs><string>' . self::clean($id) . '</string></TINs>')));
        usort($rows, fn ($a, $b) => $a->branch <=> $b->branch);
        return $rows;
    }

    /** Whether the Revenue Department has this number on file, VAT-registered or not. */
    public function exists(string $id): bool
    {
        $result = $this->one($this->soap('checktinpinservice', 'ServiceTIN', '<TIN>' . self::clean($id) . '</TIN>'));
        return (self::values($result, 'vIsExist')[0] ?? '') === 'Yes';
    }

    /** Company registration from the Department of Business Development (DBD). */
    public function company(string $id): ?Company
    {
        return $this->one($this->companyCall(self::clean($id)));
    }

    /** e-Tax Invoice & e-Receipt approval from the Revenue Department. */
    public function etax(string $id): ?ETax
    {
        return $this->one($this->etaxCall(self::clean($id)));
    }

    // Each call is [url, body, content type, function that reads the answer], or null when there is nothing to ask.

    private function vatCall(string $id, int $branch): array
    {
        $call = $this->soap('vatserviceRD3', 'Service', "<TIN>$id</TIN><Name></Name><ProvinceCode>0</ProvinceCode><BranchNumber>$branch</BranchNumber><AmphurCode>0</AmphurCode>");
        $read = $call[3];
        $call[3] = function (string $body) use ($read, $branch): ?VatBranch {
            foreach (self::rows($read($body)) as $row) {
                if ($row->branch === $branch) { // the service can answer with another branch
                    return $row;
                }
            }
            return null;
        };
        return $call;
    }

    private function companyCall(string $id): ?array
    {
        if ($id[0] !== '0') { // DBD only has juristic persons, whose numbers start with 0
            return null;
        }
        return ["https://openapi.dbd.go.th/api/v1/juristic_person/$id", null, null, function (string $body) use ($id): ?Company {
            $answer = self::json($body);
            $code = $answer['status']['code'] ?? '';
            if ($code === '1004' || $code === '1051') { // no data, not a juristic person number
                return null;
            }
            $p = $answer['data'][0]['cd:OrganizationJuristicPerson'] ?? null;
            if ($code !== '1000' || !$p) {
                throw new Unavailable("DBD answered $code");
            }
            $get = fn (string $key): ?string => self::text($p["cd:OrganizationJuristic$key"] ?? null);
            $capital = fn (string $key): ?float => $get($key) === null ? null : (float) $get($key);
            $a = $p['cd:OrganizationJuristicAddress']['cr:AddressType'] ?? [];
            return new Company(
                taxId: $id,
                name: $get('NameTH') ?? '',
                nameEn: $get('NameEN'),
                type: $get('Type'),
                status: $get('Status'),
                registeredOn: preg_replace('/^(\d{4})(\d\d)(\d\d)$/', '$1-$2-$3', $get('RegisterDate') ?? '') ?: null,
                capital: $capital('RegisterCapital'),
                paidUpCapital: $capital('PaidUpCapital'),
                objective: self::text($p['cd:OrganizationJuristicObjective']['td:JuristicObjective']['td:JuristicObjectiveTextTH'] ?? null),
                address: self::address([
                    'building' => $a['cd:Building'] ?? null,
                    'room' => $a['cd:RoomNo'] ?? null,
                    'floor' => $a['cd:Floor'] ?? null,
                    'village' => $a['cd:Village'] ?? null,
                    'houseNumber' => $a['cd:AddressNo'] ?? null,
                    'moo' => $a['cd:Moo'] ?? null,
                    'soi' => $a['cd:Soi'] ?? $a['cd:Trok'] ?? null,
                    'yaek' => $a['cd:Yaek'] ?? null,
                    'street' => $a['cd:Road'] ?? null,
                    'subdistrict' => $a['cd:CitySubDivision']['cr:CitySubDivisionTextTH'] ?? null,
                    'district' => $a['cd:City']['cr:CityTextTH'] ?? null,
                    'province' => $a['cd:CountrySubDivision']['cr:CountrySubDivisionTextTH'] ?? null,
                    'postcode' => null,
                ]),
            );
        }];
    }

    private function etaxCall(string $id): array
    {
        return ['https://etaxws.rd.go.th/etaxapi/services/checkRegstration', json_encode(['taxNo' => $id]), 'application/json', function (string $body) use ($id): ?ETax {
            $answer = self::json($body);
            $code = $answer['code'] ?? '';
            if ($code === 'T002') {
                return null;
            }
            $d = $answer['data'] ?? null;
            if ($code !== 'T001' || !$d) {
                throw new Unavailable("e-Tax service answered $code");
            }
            $endedOn = substr($d['endDatetime'] ?? '', 0, 10) ?: null;
            return new ETax(
                taxId: $id,
                name: $d['taxName'],
                vat: ($d['isVat'] ?? '') === 'Y',
                active: $endedOn === null || $endedOn >= (new \DateTimeImmutable('now', new \DateTimeZone('Asia/Bangkok')))->format('Y-m-d'),
                registeredOn: substr($d['registerDatetime'] ?? '', 0, 10) ?: null,
                endedOn: $endedOn,
            );
        }];
    }

    private function soap(string $service, string $method, string $inner): array
    {
        $body = '<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body>'
            . "<$method xmlns=\"https://rdws.rd.go.th/serviceRD3/$service\"><username>anonymous</username><password>anonymous</password>$inner</$method>"
            . '</soap:Body></soap:Envelope>';
        return ["https://rdws.rd.go.th/serviceRD3/$service.asmx", $body, 'application/soap+xml; charset=utf-8', function (string $answer) use ($method): \SimpleXMLElement {
            $before = libxml_use_internal_errors(true);
            $xml = simplexml_load_string($answer, options: LIBXML_NONET);
            libxml_clear_errors();
            libxml_use_internal_errors($before);
            $result = $xml !== false ? ($xml->xpath("//*[local-name()='{$method}Result']")[0] ?? null) : null;
            if ($result === null) {
                throw new Unavailable('rdws.rd.go.th: unexpected answer');
            }
            $message = self::values($result, 'vmsgerr')[0] ?? self::values($result, 'vMessageErr')[0] ?? '';
            if ($message !== '' && !str_contains($message, 'not found')) {
                throw new Unavailable("rdws.rd.go.th: $message");
            }
            return $result;
        }];
    }

    private function one(?array $call): mixed
    {
        $answer = $this->run([$call])[0];
        return $answer instanceof Unavailable ? throw $answer : $answer;
    }

    /** Send the calls at the same time. Each result is the value that was read, or an Unavailable. */
    private function run(array $calls): array
    {
        $multi = curl_multi_init();
        $handles = [];
        foreach (array_filter($calls) as $key => [$url, $body, $type]) {
            $ch = curl_init($this->baseUrl === null ? $url : $this->baseUrl . parse_url($url, PHP_URL_PATH));
            curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT_MS => (int) ($this->timeout * 1000)]);
            if ($body !== null) {
                curl_setopt_array($ch, [CURLOPT_POSTFIELDS => $body, CURLOPT_HTTPHEADER => ["Content-Type: $type"]]);
            }
            curl_multi_add_handle($multi, $ch);
            $handles[$key] = $ch;
        }
        do {
            curl_multi_exec($multi, $running);
            if ($running) {
                curl_multi_select($multi);
            }
        } while ($running);
        $failed = [];
        while ($info = curl_multi_info_read($multi)) {
            if ($info['result'] !== CURLE_OK) {
                $failed[array_search($info['handle'], $handles, true)] = curl_strerror($info['result']);
            }
        }
        $results = [];
        foreach ($calls as $key => $call) {
            if ($call === null) {
                $results[$key] = null;
                continue;
            }
            $host = parse_url($call[0], PHP_URL_HOST);
            $status = curl_getinfo($handles[$key], CURLINFO_RESPONSE_CODE);
            try {
                $results[$key] = match (true) {
                    isset($failed[$key]) => new Unavailable("$host: $failed[$key]"),
                    $status !== 200 => new Unavailable("$host: HTTP $status"),
                    default => $call[3]((string) curl_multi_getcontent($handles[$key])),
                };
            } catch (Unavailable $e) {
                $results[$key] = $e;
            }
            curl_multi_remove_handle($multi, $handles[$key]);
        }
        return $results;
    }

    private static function clean(string $id): string
    {
        return self::isValid($id) ? self::normalize($id) : throw new InvalidTaxId('not a valid 13-digit Thai tax ID');
    }

    private static function json(string $body): array
    {
        $answer = json_decode($body, true);
        return is_array($answer) ? $answer : throw new Unavailable('the answer is not JSON'); // DBD's firewall answers with an HTML page
    }

    /**
     * The service sends one list per field: <vName><anyType>first</anyType><anyType>second</anyType></vName>.
     * @return list<string>
     */
    private static function values(\SimpleXMLElement $result, string $field): array
    {
        return array_map('strval', $result->xpath("*[local-name()='$field']/*[local-name()='anyType']") ?: []);
    }

    /** @return list<VatBranch> */
    private static function rows(\SimpleXMLElement $result): array
    {
        $lists = [];
        $at = function (string $field, int $i) use (&$lists, $result): ?string {
            $lists[$field] ??= self::values($result, $field);
            return self::text($lists[$field][$i] ?? null);
        };
        $rows = [];
        foreach (self::values($result, 'vNID') as $i => $id) {
            $join = fn (string ...$fields): string => implode(' ', array_filter(array_map(fn ($f) => $at($f, $i), $fields), fn ($v) => $v !== null));
            $rows[] = new VatBranch(
                taxId: $id,
                name: $join('vtitleName', 'vName', 'vSurname'),
                branchName: $join('vBranchTitleName', 'vBranchName'),
                branch: (int) $at('vBranchNumber', $i),
                address: self::address([
                    'building' => $at('vBuildingName', $i),
                    'room' => $at('vRoomNumber', $i),
                    'floor' => $at('vFloorNumber', $i),
                    'village' => $at('vVillageName', $i),
                    'houseNumber' => $at('vHouseNumber', $i),
                    'moo' => $at('vMooNumber', $i),
                    'soi' => $at('vSoiName', $i),
                    'yaek' => $at('vYaek', $i),
                    'street' => $at('vStreetName', $i),
                    'subdistrict' => $at('vThambol', $i),
                    'district' => $at('vAmphur', $i),
                    'province' => $at('vProvince', $i),
                    'postcode' => $at('vPostCode', $i),
                ]),
                registeredOn: preg_replace_callback('/^\d{4}/', fn ($y) => (string) ((int) $y[0] - 543), $at('vBusinessFirstDate', $i) ?? '') ?: null, // Buddhist year
            );
        }
        return $rows;
    }

    /** Both services write "nothing" as "-", an empty string or null. */
    private static function text(mixed $value): ?string
    {
        $s = trim((string) preg_replace('/\s+/u', ' ', (string) $value));
        return $s === '' || $s === '-' ? null : $s;
    }

    private static function address(array $raw): Address
    {
        $a = array_map(self::text(...), $raw);
        $a['subdistrict'] = preg_replace('/^(แขวง|ตำบล)/u', '', $a['subdistrict'] ?? '') ?: null;
        $a['district'] = preg_replace('/^(เขต|อำเภอ)/u', '', $a['district'] ?? '') ?: null;
        $bangkok = $a['province'] === 'กรุงเทพมหานคร';
        $labels = [
            'houseNumber' => '', 'moo' => 'หมู่ที่ ', 'building' => 'อาคาร', 'room' => 'ห้อง ', 'floor' => 'ชั้น ', 'village' => 'หมู่บ้าน',
            'soi' => 'ซอย', 'yaek' => 'แยก ', 'street' => 'ถนน', 'subdistrict' => $bangkok ? 'แขวง' : 'ตำบล', 'district' => $bangkok ? 'เขต' : 'อำเภอ',
            'province' => $bangkok ? '' : 'จังหวัด', 'postcode' => '',
        ];
        $full = [];
        foreach ($labels as $key => $label) {
            if ($a[$key] !== null) {
                $full[] = $label . $a[$key];
            }
        }
        return new Address(...$a, full: implode(' ', $full));
    }
}
