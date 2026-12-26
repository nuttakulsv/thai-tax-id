<?php
// php php/test.php   (uses the shared mock server, so it needs Node 24)
declare(strict_types=1);

use Nuttakulsv\ThaiTaxId\{InvalidTaxId, ThaiTaxId, Unavailable};

require __DIR__ . '/src/types.php';
require __DIR__ . '/src/ThaiTaxId.php';
$mock = proc_open(['node', __DIR__ . '/../test/mock.ts', '0'], [1 => ['pipe', 'w'], 2 => STDERR], $pipes);
register_shutdown_function(fn () => proc_terminate($mock));
$t = new ThaiTaxId(baseUrl: trim(str_replace('Mock: ', '', (string) fgets($pipes[1]))));
$count = 0;

function ok(bool $yes, string $what): void
{
    global $count;
    if (!$yes) {
        fwrite(STDERR, "FAILED: $what\n");
        exit(1);
    }
    $count++;
}
function refused(string $class, callable $run): void
{
    try {
        $run();
    } catch (Throwable $e) {
        ok($e instanceof $class, "$class, got " . $e::class . ": {$e->getMessage()}");
        return;
    }
    ok(false, "$class was not thrown");
}

foreach (['0107542000011', '0-1075-42000-01-1', '๐๑๐๗๕๔๒๐๐๐๐๑๑'] as $good) {
    ok(ThaiTaxId::isValid($good), $good);
}
foreach (['0107542000012', '010754200001', '', 'abc', '0107542000011x'] as $bad) {
    ok(!ThaiTaxId::isValid($bad), "$bad is invalid");
}
foreach (json_decode((string) file_get_contents(__DIR__ . '/../test/expected.json'), true) as $want) {
    $got = json_decode((string) json_encode($t->lookup($want['taxId'])), true);
    ok($got === $want, "lookup $want[taxId]\n" . json_encode($got, JSON_UNESCAPED_UNICODE));
}
$half = $t->lookup('0999999999923');
ok($half->vat === null && array_keys($half->errors) === ['company', 'etax'], 'unknown is not unregistered');
refused(Unavailable::class, fn () => $t->lookup('0999999999915'));
refused(Unavailable::class, fn () => (new ThaiTaxId(baseUrl: 'http://127.0.0.1:1'))->vat('0107542000011'));
refused(InvalidTaxId::class, fn () => $t->lookup('0107542000012'));
refused(RangeException::class, fn () => $t->vat('0107542000011', -1));
ok($t->vat('0107542000011', 1)?->address->building === 'พัฒน์พงศ์', 'branch 1');
ok($t->vat('0107542000011', 99999) === null, 'no such branch');
ok(array_map(fn ($b) => $b->address->postcode, $t->branches('0107536000102')) === ['10900', '10200', '10500'], 'branches');
ok($t->branches('0000000000019') === [], 'no branches');
ok($t->exists('0107542000011') && !$t->exists('0000000000019'), 'exists');
echo "$count checks ok\n";
