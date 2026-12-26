<?php

declare(strict_types=1);

namespace Nuttakulsv\ThaiTaxId;

final class Address
{
    public function __construct(
        public readonly ?string $building,
        public readonly ?string $room,
        public readonly ?string $floor,
        public readonly ?string $village,
        public readonly ?string $houseNumber,
        public readonly ?string $moo,
        public readonly ?string $soi,
        public readonly ?string $yaek,
        public readonly ?string $street,
        public readonly ?string $subdistrict,
        public readonly ?string $district,
        public readonly ?string $province,
        /** null when the source is DBD, which has no postal codes */
        public readonly ?string $postcode,
        /** the whole address on one line, ready for a tax invoice */
        public readonly string $full,
    ) {
    }
}

final class VatBranch
{
    public function __construct(
        public readonly string $taxId,
        public readonly string $name,
        public readonly string $branchName,
        /** 0 is the head office */
        public readonly int $branch,
        public readonly Address $address,
        /** YYYY-MM-DD, Gregorian calendar */
        public readonly ?string $registeredOn,
    ) {
    }
}

final class Company
{
    public function __construct(
        public readonly string $taxId,
        public readonly string $name,
        public readonly ?string $nameEn,
        public readonly ?string $type,
        /** as DBD writes it, for example "ยังดำเนินกิจการอยู่" */
        public readonly ?string $status,
        public readonly ?string $registeredOn,
        public readonly ?float $capital,
        public readonly ?float $paidUpCapital,
        public readonly ?string $objective,
        public readonly Address $address,
    ) {
    }
}

final class ETax
{
    public function __construct(
        public readonly string $taxId,
        public readonly string $name,
        public readonly bool $vat,
        /** whether e-Tax Invoice & e-Receipt approval is still in force */
        public readonly bool $active,
        public readonly ?string $registeredOn,
        public readonly ?string $endedOn,
    ) {
    }
}

final class Taxpayer
{
    public function __construct(
        public readonly string $taxId,
        /** null when no source knows this number */
        public readonly ?string $name,
        public readonly ?string $nameEn,
        public readonly ?Address $address,
        /** true: registered. false: nobody lists it. null: a source was down, ask again */
        public readonly ?bool $vat,
        public readonly ?VatBranch $branch,
        public readonly ?Company $company,
        public readonly ?ETax $etax,
        /** @var array<string, string> sources that did not answer: vat, company, etax */
        public readonly array $errors,
    ) {
    }
}

/** Not 13 digits, or the check digit is wrong. Nothing was sent. */
final class InvalidTaxId extends \InvalidArgumentException
{
}

/** The service did not answer properly. This does not mean "not registered". */
final class Unavailable extends \RuntimeException
{
}
