package io.github.nuttakulsv.thaitaxid;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.github.nuttakulsv.thaitaxid.TaxIdException.Code;
import java.io.IOException;
import java.io.StringReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.function.Function;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import javax.xml.parsers.DocumentBuilderFactory;
import javax.xml.parsers.ParserConfigurationException;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.xml.sax.InputSource;
import org.xml.sax.SAXException;

/** Looks up a Thai tax ID at the Revenue Department and DBD. Safe to share between threads. */
public final class ThaiTaxId {
    /** Fields are null when the source has no value. DBD has no postal codes. {@code full} is the whole address on one line. */
    public record Address(
            String building, String room, String floor, String village, String houseNumber, String moo, String soi, String yaek,
            String street, String subdistrict, String district, String province, String postcode, String full) {}

    /** Branch 0 is the head office. Dates are YYYY-MM-DD in the Gregorian calendar. */
    public record VatBranch(String taxId, String name, String branchName, int branch, Address address, String registeredOn) {}

    /** {@code status} is what DBD writes, for example "ยังดำเนินกิจการอยู่". */
    public record Company(
            String taxId, String name, String nameEn, String type, String status, String registeredOn,
            Double capital, Double paidUpCapital, String objective, Address address) {}

    /** {@code active}: whether e-Tax Invoice & e-Receipt approval is still in force. */
    public record ETax(String taxId, String name, boolean vat, boolean active, String registeredOn, String endedOn) {}

    /**
     * @param name null when no source knows this number
     * @param vat true: registered. false: every source answered and none lists it. null: a source was down, so ask again
     * @param errors sources that did not answer: vat, company, etax
     */
    public record Taxpayer(
            String taxId, String name, String nameEn, Address address, Boolean vat,
            VatBranch branch, Company company, ETax etax, Map<String, String> errors) {}

    private static final ObjectMapper JSON = new ObjectMapper();
    private final HttpClient http;
    private final Duration timeout;
    private final String baseUrl;

    public ThaiTaxId() {
        this(Duration.ofSeconds(10), null);
    }

    /** @param baseUrl send every request to this server instead, for example the mock; null for the real services */
    public ThaiTaxId(Duration timeout, String baseUrl) {
        this.timeout = timeout;
        this.baseUrl = baseUrl;
        this.http = HttpClient.newBuilder().connectTimeout(timeout).build();
    }

    /** Remove spaces and dashes and turn Thai digits into 0-9. */
    public static String normalize(String id) {
        return id.replaceAll("(?U)[\\s-]", "").chars()
                .map(c -> c >= '๐' && c <= '๙' ? c - '๐' + '0' : c)
                .collect(StringBuilder::new, StringBuilder::appendCodePoint, StringBuilder::append)
                .toString();
    }

    /** Check the length and the check digit. No network. */
    public static boolean isValid(String id) {
        String s = normalize(id);
        if (!s.matches("[0-9]{13}")) return false;
        int sum = 0;
        for (int i = 0; i < 12; i++) sum += (s.charAt(i) - '0') * (13 - i);
        return (11 - sum % 11) % 10 == s.charAt(12) - '0';
    }

    /** Ask all three sources at once and merge the answers. */
    public Taxpayer lookup(String id) {
        String taxId = clean(id);
        var vat = vatAsync(taxId, 0);
        var firm = companyAsync(taxId);
        var tax = etaxAsync(taxId);
        var errors = new LinkedHashMap<String, String>();
        VatBranch branch = settle("vat", vat, errors);
        Company company = settle("company", firm, errors);
        ETax etax = settle("etax", tax, errors);
        if (errors.size() == 3) throw new TaxIdException(Code.UNAVAILABLE, String.join("; ", errors.values()));
        boolean registered = branch != null || etax != null && etax.vat();
        boolean unknown = errors.containsKey("vat") || errors.containsKey("etax");
        return new Taxpayer(
                taxId,
                branch != null ? branch.name() : company != null ? company.name() : etax != null ? etax.name() : null,
                company == null ? null : company.nameEn(),
                branch != null ? branch.address() : company != null ? company.address() : null,
                registered ? Boolean.TRUE : unknown ? null : Boolean.FALSE,
                branch, company, etax, errors);
    }

    /** One VAT branch from the Revenue Department. Branch 0 is the head office. */
    public Optional<VatBranch> vat(String id, int branch) {
        if (branch < 0 || branch > 99999) throw new IllegalArgumentException("branch must be 0 to 99999");
        return Optional.ofNullable(join(vatAsync(clean(id), branch)));
    }

    /** Every VAT branch. Large chains have thousands and take a while: use a longer timeout. */
    public List<VatBranch> branches(String id) {
        return join(soap("vatserviceRD3", "ServiceArr", "<TINs><string>" + clean(id) + "</string></TINs>")
                .thenApply(ThaiTaxId::rows)).stream().sorted(Comparator.comparingInt(VatBranch::branch)).toList();
    }

    /** Whether the Revenue Department has this number on file, VAT-registered or not. */
    public boolean exists(String id) {
        return join(soap("checktinpinservice", "ServiceTIN", "<TIN>" + clean(id) + "</TIN>")
                .thenApply(r -> "Yes".equals(at(values(r, "vIsExist"), 0))));
    }

    /** Company registration from the Department of Business Development (DBD). */
    public Optional<Company> company(String id) {
        return Optional.ofNullable(join(companyAsync(clean(id))));
    }

    /** e-Tax Invoice & e-Receipt approval from the Revenue Department. */
    public Optional<ETax> etax(String id) {
        return Optional.ofNullable(join(etaxAsync(clean(id))));
    }

    private CompletableFuture<VatBranch> vatAsync(String id, int branch) {
        // The service can answer with another branch, so keep only the one that was asked for.
        return soap("vatserviceRD3", "Service", "<TIN>" + id + "</TIN><Name></Name><ProvinceCode>0</ProvinceCode><BranchNumber>" + branch + "</BranchNumber><AmphurCode>0</AmphurCode>")
                .thenApply(r -> rows(r).stream().filter(b -> b.branch() == branch).findFirst().orElse(null));
    }

    private CompletableFuture<Company> companyAsync(String id) {
        if (id.charAt(0) != '0') return CompletableFuture.completedFuture(null); // DBD only has juristic persons, whose numbers start with 0
        return send("https://openapi.dbd.go.th/api/v1/juristic_person/" + id, null, null).thenApply(body -> {
            JsonNode answer = json(body);
            String code = answer.path("status").path("code").asText();
            if (code.equals("1004") || code.equals("1051")) return null; // no data, not a juristic person number
            JsonNode p = answer.path("data").path(0).path("cd:OrganizationJuristicPerson");
            if (!code.equals("1000") || p.isMissingNode()) throw new TaxIdException(Code.UNAVAILABLE, "DBD answered " + code);
            Function<String, String> get = key -> text(p.path("cd:OrganizationJuristic" + key));
            Function<String, Double> capital = key -> get.apply(key) == null ? null : Double.valueOf(get.apply(key));
            JsonNode a = p.path("cd:OrganizationJuristicAddress").path("cr:AddressType");
            String date = get.apply("RegisterDate");
            return new Company(
                    id, get.apply("NameTH"), get.apply("NameEN"), get.apply("Type"), get.apply("Status"),
                    date == null ? null : date.replaceFirst("^(\\d{4})(\\d\\d)(\\d\\d)$", "$1-$2-$3"),
                    capital.apply("RegisterCapital"), capital.apply("PaidUpCapital"),
                    text(p.path("cd:OrganizationJuristicObjective").path("td:JuristicObjective").path("td:JuristicObjectiveTextTH")),
                    address(
                            text(a.path("cd:Building")), text(a.path("cd:RoomNo")), text(a.path("cd:Floor")), text(a.path("cd:Village")),
                            text(a.path("cd:AddressNo")), text(a.path("cd:Moo")),
                            text(a.path(a.path("cd:Soi").isTextual() ? "cd:Soi" : "cd:Trok")),
                            text(a.path("cd:Yaek")), text(a.path("cd:Road")),
                            text(a.path("cd:CitySubDivision").path("cr:CitySubDivisionTextTH")), text(a.path("cd:City").path("cr:CityTextTH")),
                            text(a.path("cd:CountrySubDivision").path("cr:CountrySubDivisionTextTH")), null));
        });
    }

    private CompletableFuture<ETax> etaxAsync(String id) {
        return send("https://etaxws.rd.go.th/etaxapi/services/checkRegstration", "{\"taxNo\":\"" + id + "\"}", "application/json").thenApply(body -> {
            JsonNode answer = json(body);
            String code = answer.path("code").asText();
            if (code.equals("T002")) return null;
            JsonNode d = answer.path("data");
            if (!code.equals("T001") || !d.isObject()) throw new TaxIdException(Code.UNAVAILABLE, "e-Tax service answered " + code);
            String ended = day(d.path("endDatetime"));
            String today = LocalDate.now(ZoneId.of("Asia/Bangkok")).toString();
            return new ETax(id, d.path("taxName").asText(), d.path("isVat").asText().equals("Y"), ended == null || ended.compareTo(today) >= 0, day(d.path("registerDatetime")), ended);
        });
    }

    private CompletableFuture<Element> soap(String service, String method, String inner) {
        String body = "<soap:Envelope xmlns:soap=\"http://www.w3.org/2003/05/soap-envelope\"><soap:Body><" + method
                + " xmlns=\"https://rdws.rd.go.th/serviceRD3/" + service + "\"><username>anonymous</username><password>anonymous</password>"
                + inner + "</" + method + "></soap:Body></soap:Envelope>";
        return send("https://rdws.rd.go.th/serviceRD3/" + service + ".asmx", body, "application/soap+xml; charset=utf-8").thenApply(xml -> {
            Element result = parse(xml, method + "Result");
            var messages = Stream.of("vmsgerr", "vMessageErr").flatMap(f -> values(result, f).stream()).toList();
            String message = at(messages, 0);
            if (message != null && !message.contains("not found")) throw new TaxIdException(Code.UNAVAILABLE, "rdws.rd.go.th: " + message);
            return result;
        });
    }

    private CompletableFuture<String> send(String url, String body, String contentType) {
        URI uri = URI.create(url);
        var request = HttpRequest.newBuilder(baseUrl == null ? uri : URI.create(baseUrl + uri.getPath())).timeout(timeout);
        if (body != null) request.header("Content-Type", contentType).POST(HttpRequest.BodyPublishers.ofString(body));
        return http.sendAsync(request.build(), HttpResponse.BodyHandlers.ofString()).handle((response, error) -> {
            if (error != null) {
                Throwable cause = error instanceof CompletionException && error.getCause() != null ? error.getCause() : error;
                throw new TaxIdException(Code.UNAVAILABLE, uri.getHost() + ": " + (cause instanceof HttpTimeoutException ? "no answer in " + timeout.toMillis() + " ms" : "connection failed"));
            }
            if (response.statusCode() != 200) throw new TaxIdException(Code.UNAVAILABLE, uri.getHost() + ": HTTP " + response.statusCode());
            return response.body();
        });
    }

    private static <T> T settle(String source, CompletableFuture<T> answer, Map<String, String> errors) {
        try {
            return join(answer);
        } catch (TaxIdException e) {
            errors.put(source, e.getMessage());
            return null;
        }
    }

    private static <T> T join(CompletableFuture<T> answer) {
        try {
            return answer.join();
        } catch (CompletionException e) {
            throw e.getCause() instanceof TaxIdException t ? t : e;
        }
    }

    private static String clean(String id) {
        if (!isValid(id)) throw new TaxIdException(Code.INVALID_ID, "not a valid 13-digit Thai tax ID");
        return normalize(id);
    }

    private static JsonNode json(String body) {
        try {
            return JSON.readTree(body);
        } catch (JsonProcessingException e) { // DBD's firewall answers with an HTML page
            throw new TaxIdException(Code.UNAVAILABLE, "the answer is not JSON");
        }
    }

    private static Element parse(String xml, String name) {
        try {
            var factory = DocumentBuilderFactory.newInstance();
            factory.setNamespaceAware(true);
            factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
            var builder = factory.newDocumentBuilder();
            builder.setErrorHandler(null);
            if (builder.parse(new InputSource(new StringReader(xml))).getElementsByTagNameNS("*", name).item(0) instanceof Element e) return e;
        } catch (SAXException | IOException | ParserConfigurationException e) {
            // falls through: not the XML we expect
        }
        throw new TaxIdException(Code.UNAVAILABLE, "rdws.rd.go.th: unexpected answer");
    }

    /** The service sends one list per field: {@code <vName><anyType>first</anyType><anyType>second</anyType></vName>}. */
    private static List<String> values(Element result, String field) {
        var list = new ArrayList<String>();
        for (Node f = result.getFirstChild(); f != null; f = f.getNextSibling()) {
            if (!field.equals(f.getLocalName())) continue;
            for (Node v = f.getFirstChild(); v != null; v = v.getNextSibling()) if ("anyType".equals(v.getLocalName())) list.add(v.getTextContent());
        }
        return list;
    }

    private static List<VatBranch> rows(Element r) {
        var lists = new LinkedHashMap<String, List<String>>();
        var ids = values(r, "vNID");
        var rows = new ArrayList<VatBranch>();
        for (int i = 0; i < ids.size(); i++) {
            int row = i;
            Function<String, String> get = field -> at(lists.computeIfAbsent(field, f -> values(r, f)), row);
            String date = get.apply("vBusinessFirstDate");
            rows.add(new VatBranch(
                    ids.get(i),
                    words(get.apply("vtitleName"), get.apply("vName"), get.apply("vSurname")),
                    words(get.apply("vBranchTitleName"), get.apply("vBranchName")),
                    Integer.parseInt(get.apply("vBranchNumber")),
                    address(
                            get.apply("vBuildingName"), get.apply("vRoomNumber"), get.apply("vFloorNumber"), get.apply("vVillageName"),
                            get.apply("vHouseNumber"), get.apply("vMooNumber"), get.apply("vSoiName"), get.apply("vYaek"), get.apply("vStreetName"),
                            get.apply("vThambol"), get.apply("vAmphur"), get.apply("vProvince"), get.apply("vPostCode")),
                    date == null ? null : Integer.parseInt(date.substring(0, 4)) - 543 + date.substring(4))); // Buddhist year
        }
        return rows;
    }

    private static String at(List<String> list, int i) {
        return i < list.size() ? text(list.get(i)) : null;
    }

    private static String text(JsonNode node) {
        return node.isValueNode() && !node.isNull() ? text(node.asText()) : null;
    }

    /** Both services write "nothing" as "-", an empty string or null. */
    private static String text(String value) {
        String s = value.replaceAll("(?U)\\s+", " ").strip();
        return s.isEmpty() || s.equals("-") ? null : s;
    }

    private static String day(JsonNode node) {
        String s = text(node);
        return s == null ? null : s.substring(0, 10);
    }

    private static String words(String... parts) {
        return Stream.of(parts).filter(Objects::nonNull).collect(Collectors.joining(" "));
    }

    private static Address address(
            String building, String room, String floor, String village, String houseNumber, String moo, String soi, String yaek,
            String street, String subdistrict, String district, String province, String postcode) {
        boolean bangkok = "กรุงเทพมหานคร".equals(province);
        String sub = subdistrict == null ? null : subdistrict.replaceFirst("^(แขวง|ตำบล)", "");
        String dis = district == null ? null : district.replaceFirst("^(เขต|อำเภอ)", "");
        String full = words(
                houseNumber, label("หมู่ที่ ", moo), label("อาคาร", building), label("ห้อง ", room), label("ชั้น ", floor),
                label("หมู่บ้าน", village), label("ซอย", soi), label("แยก ", yaek), label("ถนน", street),
                label(bangkok ? "แขวง" : "ตำบล", sub), label(bangkok ? "เขต" : "อำเภอ", dis), label(bangkok ? "" : "จังหวัด", province), postcode);
        return new Address(building, room, floor, village, houseNumber, moo, soi, yaek, street, sub, dis, province, postcode, full);
    }

    private static String label(String label, String value) {
        return value == null ? null : label + value;
    }
}
