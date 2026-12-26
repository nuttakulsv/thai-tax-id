"""Look up a Thai tax ID at the Revenue Department and DBD. Standard library only."""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Optional
from urllib.parse import urlsplit

__all__ = [
    "Address", "Company", "ETax", "InvalidTaxId", "TaxIdError", "Taxpayer", "Unavailable", "VatBranch",
    "branches", "company", "etax", "exists", "is_valid", "lookup", "normalize", "vat",
]


class TaxIdError(Exception):
    """Base class of the errors below."""


class InvalidTaxId(TaxIdError, ValueError):
    """Not 13 digits, or the check digit is wrong. Nothing was sent."""


class Unavailable(TaxIdError):
    """The service did not answer properly. This does not mean "not registered"."""


@dataclass(frozen=True)
class Address:
    building: Optional[str]
    room: Optional[str]
    floor: Optional[str]
    village: Optional[str]
    house_number: Optional[str]
    moo: Optional[str]
    soi: Optional[str]
    yaek: Optional[str]
    street: Optional[str]
    subdistrict: Optional[str]
    district: Optional[str]
    province: Optional[str]
    postcode: Optional[str]  #: None when the source is DBD, which has no postal codes
    full: str  #: the whole address on one line, ready for a tax invoice


@dataclass(frozen=True)
class VatBranch:
    tax_id: str
    name: str  #: registered name of the taxpayer
    branch_name: str
    branch: int  #: 0 is the head office
    address: Address
    registered_on: Optional[str]  #: YYYY-MM-DD, Gregorian calendar


@dataclass(frozen=True)
class Company:
    tax_id: str
    name: str
    name_en: Optional[str]
    type: Optional[str]
    status: Optional[str]  #: as DBD writes it, for example "ยังดำเนินกิจการอยู่"
    registered_on: Optional[str]
    capital: Optional[float]
    paid_up_capital: Optional[float]
    objective: Optional[str]
    address: Address


@dataclass(frozen=True)
class ETax:
    tax_id: str
    name: str
    vat: bool
    active: bool  #: whether e-Tax Invoice & e-Receipt approval is still in force
    registered_on: Optional[str]
    ended_on: Optional[str]


@dataclass(frozen=True)
class Taxpayer:
    tax_id: str
    name: Optional[str]  #: None when no source knows this number
    name_en: Optional[str]
    address: Optional[Address]
    vat: Optional[bool]  #: True: registered. False: nobody lists it. None: a source was down, ask again
    branch: Optional[VatBranch]
    company: Optional[Company]
    etax: Optional[ETax]
    errors: dict = field(default_factory=dict)  #: sources that did not answer: vat, company, etax


def normalize(tax_id: str) -> str:
    """Remove spaces and dashes and turn Thai digits into 0-9."""
    return re.sub(r"[\s-]", "", tax_id).translate({0x0E50 + i: str(i) for i in range(10)})


def is_valid(tax_id: str) -> bool:
    """Check the length and the check digit. No network."""
    s = normalize(tax_id)
    if not re.fullmatch(r"[0-9]{13}", s):
        return False
    total = sum(int(d) * (13 - i) for i, d in enumerate(s[:12]))
    return (11 - total % 11) % 10 == int(s[12])


def lookup(tax_id: str, *, timeout: float = 10, base_url: Optional[str] = None) -> Taxpayer:
    """Ask all three sources at once and merge the answers."""
    tax_id = _clean(tax_id)
    options = {"timeout": timeout, "base_url": base_url}
    errors: dict = {}
    with ThreadPoolExecutor(3) as pool:
        jobs = {name: pool.submit(ask, tax_id, **options) for name, ask in (("vat", vat), ("company", company), ("etax", etax))}
    found: dict = {}
    for name, job in jobs.items():
        try:
            found[name] = job.result()
        except Unavailable as e:
            found[name] = None
            errors[name] = str(e)
    if len(errors) == 3:
        raise Unavailable("; ".join(errors.values()))
    branch, firm, tax = found["vat"], found["company"], found["etax"]
    registered = True if branch or (tax and tax.vat) else None if "vat" in errors or "etax" in errors else False
    return Taxpayer(
        tax_id=tax_id,
        name=next((x.name for x in (branch, firm, tax) if x), None),
        name_en=firm.name_en if firm else None,
        address=next((x.address for x in (branch, firm) if x), None),
        vat=registered,
        branch=branch,
        company=firm,
        etax=tax,
        errors=errors,
    )


def vat(tax_id: str, branch: int = 0, *, timeout: float = 10, base_url: Optional[str] = None) -> Optional[VatBranch]:
    """One VAT branch from the Revenue Department. Branch 0 is the head office."""
    branch = int(branch)
    if not 0 <= branch <= 99999:
        raise ValueError("branch must be 0 to 99999")
    body = f"<TIN>{_clean(tax_id)}</TIN><Name></Name><ProvinceCode>0</ProvinceCode><BranchNumber>{branch}</BranchNumber><AmphurCode>0</AmphurCode>"
    # The service can answer with another branch, so keep only the one that was asked for.
    return next((b for b in _rows(_soap("vatserviceRD3", "Service", body, timeout, base_url)) if b.branch == branch), None)


def branches(tax_id: str, *, timeout: float = 10, base_url: Optional[str] = None) -> list[VatBranch]:
    """Every VAT branch. Large chains have thousands and take a while: raise ``timeout``."""
    body = f"<TINs><string>{_clean(tax_id)}</string></TINs>"
    return sorted(_rows(_soap("vatserviceRD3", "ServiceArr", body, timeout, base_url)), key=lambda b: b.branch)


def exists(tax_id: str, *, timeout: float = 10, base_url: Optional[str] = None) -> bool:
    """Whether the Revenue Department has this number on file, VAT-registered or not."""
    result = _soap("checktinpinservice", "ServiceTIN", f"<TIN>{_clean(tax_id)}</TIN>", timeout, base_url)
    return _values(result, "vIsExist")[:1] == ["Yes"]


def company(tax_id: str, *, timeout: float = 10, base_url: Optional[str] = None) -> Optional[Company]:
    """Company registration from the Department of Business Development (DBD)."""
    tax_id = _clean(tax_id)
    if tax_id[0] != "0":  # DBD only has juristic persons, whose numbers start with 0
        return None
    answer = _json(_request(f"https://openapi.dbd.go.th/api/v1/juristic_person/{tax_id}", timeout, base_url))
    code = _dig(answer, "status", "code")
    if code in ("1004", "1051"):  # no data, not a juristic person number
        return None
    p = _dig((answer.get("data") or [None])[0], "cd:OrganizationJuristicPerson")
    if code != "1000" or not p:
        raise Unavailable(f"DBD answered {code}")

    def get(key: str) -> Optional[str]:
        return _text(p.get("cd:OrganizationJuristic" + key))

    def capital(key: str) -> Optional[float]:
        return None if get(key) is None else float(get(key))

    a = _dig(p, "cd:OrganizationJuristicAddress", "cr:AddressType") or {}
    return Company(
        tax_id=tax_id,
        name=get("NameTH") or "",
        name_en=get("NameEN"),
        type=get("Type"),
        status=get("Status"),
        registered_on=re.sub(r"^(\d{4})(\d\d)(\d\d)$", r"\1-\2-\3", get("RegisterDate") or "") or None,
        capital=capital("RegisterCapital"),
        paid_up_capital=capital("PaidUpCapital"),
        objective=_text(_dig(p, "cd:OrganizationJuristicObjective", "td:JuristicObjective", "td:JuristicObjectiveTextTH")),
        address=_address(
            building=a.get("cd:Building"),
            room=a.get("cd:RoomNo"),
            floor=a.get("cd:Floor"),
            village=a.get("cd:Village"),
            house_number=a.get("cd:AddressNo"),
            moo=a.get("cd:Moo"),
            soi=a.get("cd:Soi") or a.get("cd:Trok"),
            yaek=a.get("cd:Yaek"),
            street=a.get("cd:Road"),
            subdistrict=_dig(a, "cd:CitySubDivision", "cr:CitySubDivisionTextTH"),
            district=_dig(a, "cd:City", "cr:CityTextTH"),
            province=_dig(a, "cd:CountrySubDivision", "cr:CountrySubDivisionTextTH"),
            postcode=None,
        ),
    )


def etax(tax_id: str, *, timeout: float = 10, base_url: Optional[str] = None) -> Optional[ETax]:
    """e-Tax Invoice & e-Receipt approval from the Revenue Department."""
    tax_id = _clean(tax_id)
    answer = _json(_request(
        "https://etaxws.rd.go.th/etaxapi/services/checkRegstration", timeout, base_url,
        json.dumps({"taxNo": tax_id}), "application/json",
    ))
    code, d = answer.get("code"), answer.get("data")
    if code == "T002":
        return None
    if code != "T001" or not d:
        raise Unavailable(f"e-Tax service answered {code}")
    ended_on = (d.get("endDatetime") or "")[:10] or None
    today = datetime.now(timezone(timedelta(hours=7))).date().isoformat()
    return ETax(
        tax_id=tax_id,
        name=d["taxName"],
        vat=d.get("isVat") == "Y",
        active=ended_on is None or ended_on >= today,
        registered_on=(d.get("registerDatetime") or "")[:10] or None,
        ended_on=ended_on,
    )


def _clean(tax_id: str) -> str:
    if not is_valid(tax_id):
        raise InvalidTaxId("not a valid 13-digit Thai tax ID")
    return normalize(tax_id)


def _request(url: str, timeout: float, base_url: Optional[str], body: Optional[str] = None, content_type: str = "") -> str:
    parts = urlsplit(url)
    req = urllib.request.Request(
        base_url + parts.path if base_url else url,
        data=None if body is None else body.encode(),
        headers={"Content-Type": content_type} if content_type else {},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return res.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        reason = f"HTTP {e.code}"
        e.close()
    except (OSError, ValueError) as e:
        cause = getattr(e, "reason", e)
        reason = f"no answer in {timeout} s" if isinstance(cause, TimeoutError) else f"connection failed ({cause})"
    raise Unavailable(f"{parts.netloc}: {reason}")


def _json(body: str) -> dict:
    try:
        answer = json.loads(body)
    except ValueError:
        answer = None
    if not isinstance(answer, dict):  # DBD's firewall answers with an HTML page
        raise Unavailable("the answer is not JSON")
    return answer


def _dig(value: Any, *keys: str) -> Any:
    for key in keys:
        value = value.get(key) if isinstance(value, dict) else None
    return value


def _soap(service: str, method: str, body: str, timeout: float, base_url: Optional[str]) -> ET.Element:
    xml = _request(
        f"https://rdws.rd.go.th/serviceRD3/{service}.asmx", timeout, base_url,
        '<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body>'
        f'<{method} xmlns="https://rdws.rd.go.th/serviceRD3/{service}"><username>anonymous</username><password>anonymous</password>{body}</{method}>'
        "</soap:Body></soap:Envelope>",
        "application/soap+xml; charset=utf-8",
    )
    try:
        result = ET.fromstring(xml).find(f".//{{*}}{method}Result")
    except ET.ParseError:
        result = None
    if result is None:
        raise Unavailable("rdws.rd.go.th: unexpected answer")
    message = (_values(result, "vmsgerr") + _values(result, "vMessageErr") + [""])[0]
    if message and "not found" not in message:
        raise Unavailable(f"rdws.rd.go.th: {message}")
    return result


def _values(result: ET.Element, name: str) -> list[str]:
    """The service sends one list per field: <vName><anyType>first</anyType><anyType>second</anyType></vName>."""
    return [e.text or "" for e in result.findall(f"{{*}}{name}/{{*}}anyType")]


def _rows(result: ET.Element) -> list[VatBranch]:
    names = {
        "id": "vNID", "title": "vtitleName", "name": "vName", "surname": "vSurname", "branch_title": "vBranchTitleName",
        "branch_name": "vBranchName", "branch": "vBranchNumber", "date": "vBusinessFirstDate",
    }
    parts = {
        "building": "vBuildingName", "room": "vRoomNumber", "floor": "vFloorNumber", "village": "vVillageName",
        "house_number": "vHouseNumber", "moo": "vMooNumber", "soi": "vSoiName", "yaek": "vYaek", "street": "vStreetName",
        "subdistrict": "vThambol", "district": "vAmphur", "province": "vProvince", "postcode": "vPostCode",
    }
    lists = {tag: _values(result, tag) for tag in (*names.values(), *parts.values())}

    def at(tag: str, i: int) -> Optional[str]:
        return _text(lists[tag][i]) if i < len(lists[tag]) else None

    def join(i: int, *keys: str) -> str:
        return " ".join(filter(None, (at(names[k], i) for k in keys)))

    return [
        VatBranch(
            tax_id=tax_id,
            name=join(i, "title", "name", "surname"),
            branch_name=join(i, "branch_title", "branch_name"),
            branch=int(lists["vBranchNumber"][i]),
            address=_address(**{key: at(tag, i) for key, tag in parts.items()}),
            # Buddhist year
            registered_on=re.sub(r"^\d{4}", lambda y: str(int(y[0]) - 543), at(names["date"], i) or "") or None,
        )
        for i, tax_id in enumerate(lists["vNID"])
    ]


def _text(value: Any) -> Optional[str]:
    """Both services write "nothing" as "-", an empty string or null."""
    s = " ".join(str("" if value is None else value).split())
    return None if s in ("", "-") else s


def _address(**raw: Any) -> Address:
    a = {key: _text(value) for key, value in raw.items()}
    a["subdistrict"] = re.sub(r"^(แขวง|ตำบล)", "", a["subdistrict"] or "") or None
    a["district"] = re.sub(r"^(เขต|อำเภอ)", "", a["district"] or "") or None
    bangkok = a["province"] == "กรุงเทพมหานคร"
    labels = [
        ("", "house_number"), ("หมู่ที่ ", "moo"), ("อาคาร", "building"), ("ห้อง ", "room"), ("ชั้น ", "floor"),
        ("หมู่บ้าน", "village"), ("ซอย", "soi"), ("แยก ", "yaek"), ("ถนน", "street"),
        ("แขวง" if bangkok else "ตำบล", "subdistrict"), ("เขต" if bangkok else "อำเภอ", "district"),
        ("" if bangkok else "จังหวัด", "province"), ("", "postcode"),
    ]
    return Address(**a, full=" ".join(label + a[key] for label, key in labels if a[key]))
