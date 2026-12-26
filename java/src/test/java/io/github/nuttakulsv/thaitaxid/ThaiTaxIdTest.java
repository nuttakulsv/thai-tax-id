package io.github.nuttakulsv.thaitaxid;

import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.nuttakulsv.thaitaxid.TaxIdException.Code;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;

/** Runs against the same mock server as the tests of the other languages. It needs Node 24. */
class ThaiTaxIdTest {
    static Process mock;
    static ThaiTaxId t;
    static final ThaiTaxId OFFLINE = new ThaiTaxId(Duration.ofSeconds(2), "http://127.0.0.1:1");

    @BeforeAll
    static void start() throws Exception {
        mock = new ProcessBuilder("node", "../test/mock.ts", "0").redirectError(ProcessBuilder.Redirect.INHERIT).start();
        t = new ThaiTaxId(Duration.ofSeconds(10), mock.inputReader(StandardCharsets.UTF_8).readLine().replace("Mock: ", "").trim());
    }

    @AfterAll
    static void stop() {
        mock.destroy();
    }

    static void refused(Code code, Executable run) {
        assertEquals(code, assertThrows(TaxIdException.class, run).code);
    }

    @Test
    void checkDigit() {
        for (String id : List.of("0107542000011", "0-1075-42000-01-1", "๐๑๐๗๕๔๒๐๐๐๐๑๑")) assertTrue(ThaiTaxId.isValid(id), id);
        for (String id : List.of("0107542000012", "010754200001", "", "abc", "0107542000011x")) assertFalse(ThaiTaxId.isValid(id), id);
        refused(Code.INVALID_ID, () -> OFFLINE.lookup("0107542000012"));
    }

    @Test
    void sameAnswersAsEveryLanguage() throws Exception {
        var cases = new ObjectMapper().readValue(new File("../test/expected.json"), ThaiTaxId.Taxpayer[].class);
        assertTrue(cases.length > 0);
        for (var want : cases) assertEquals(want, t.lookup(want.taxId()));
    }

    @Test
    void unknownIsNotUnregistered() {
        var half = t.lookup("0999999999923");
        assertNull(half.vat());
        assertEquals(Set.of("company", "etax"), half.errors().keySet());
        refused(Code.UNAVAILABLE, () -> t.lookup("0999999999915"));
        refused(Code.UNAVAILABLE, () -> OFFLINE.vat("0107542000011", 0));
    }

    @Test
    void singleServices() {
        assertEquals("พัฒน์พงศ์", t.vat("0107542000011", 1).orElseThrow().address().building());
        assertTrue(t.vat("0107542000011", 99999).isEmpty());
        assertThrows(IllegalArgumentException.class, () -> t.vat("0107542000011", -1));
        assertEquals(List.of("10900", "10200", "10500"), t.branches("0107536000102").stream().map(b -> b.address().postcode()).toList());
        assertTrue(t.branches("0000000000019").isEmpty());
        assertTrue(t.exists("0107542000011"));
        assertFalse(t.exists("0000000000019"));
    }
}
