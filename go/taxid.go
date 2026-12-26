// Package taxid looks up a Thai tax ID at the Revenue Department and DBD.
package taxid

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	// ErrInvalidID means the number is not 13 digits or its check digit is wrong. Nothing was sent.
	ErrInvalidID = errors.New("not a valid 13-digit Thai tax ID")
	// ErrUnavailable means a service did not answer properly. It does not mean "not registered".
	ErrUnavailable = errors.New("service unavailable")
	// ErrBranch means the branch is not 0 to 99999.
	ErrBranch = errors.New("branch must be 0 to 99999")
)

// Address fields are empty when the source has no value. DBD has no postal codes.
type Address struct {
	Building    string `json:"building"`
	Room        string `json:"room"`
	Floor       string `json:"floor"`
	Village     string `json:"village"`
	HouseNumber string `json:"houseNumber"`
	Moo         string `json:"moo"`
	Soi         string `json:"soi"`
	Yaek        string `json:"yaek"`
	Street      string `json:"street"`
	Subdistrict string `json:"subdistrict"`
	District    string `json:"district"`
	Province    string `json:"province"`
	Postcode    string `json:"postcode"`
	Full        string `json:"full"` // the whole address on one line, ready for a tax invoice
}

// VatBranch is one VAT-registered place of business.
type VatBranch struct {
	TaxID        string  `json:"taxId"`
	Name         string  `json:"name"`
	BranchName   string  `json:"branchName"`
	Branch       int     `json:"branch"` // 0 is the head office
	Address      Address `json:"address"`
	RegisteredOn string  `json:"registeredOn"` // YYYY-MM-DD, Gregorian calendar
}

// Company is a juristic person registered at DBD.
type Company struct {
	TaxID         string  `json:"taxId"`
	Name          string  `json:"name"`
	NameEN        string  `json:"nameEn"`
	Type          string  `json:"type"`
	Status        string  `json:"status"` // as DBD writes it, for example "ยังดำเนินกิจการอยู่"
	RegisteredOn  string  `json:"registeredOn"`
	Capital       float64 `json:"capital"`
	PaidUpCapital float64 `json:"paidUpCapital"`
	Objective     string  `json:"objective"`
	Address       Address `json:"address"`
}

// ETax is an e-Tax Invoice & e-Receipt approval.
type ETax struct {
	TaxID        string `json:"taxId"`
	Name         string `json:"name"`
	VAT          bool   `json:"vat"`
	Active       bool   `json:"active"` // whether the approval is still in force
	RegisteredOn string `json:"registeredOn"`
	EndedOn      string `json:"endedOn"`
}

// Taxpayer is the merged answer of all three sources.
type Taxpayer struct {
	TaxID   string   `json:"taxId"`
	Name    string   `json:"name"` // empty when no source knows this number
	NameEN  string   `json:"nameEn"`
	Address *Address `json:"address"`
	// VAT is true when registered, false when every source answered and none lists it,
	// and nil when a source was down, so ask again.
	VAT     *bool      `json:"vat"`
	Branch  *VatBranch `json:"branch"`
	Company *Company   `json:"company"`
	ETax    *ETax      `json:"etax"`
	// Errors holds the sources that did not answer: vat, company, etax.
	Errors map[string]string `json:"errors"`
}

// Client is ready to use as its zero value.
type Client struct {
	HTTP    *http.Client // default: 10 second timeout
	BaseURL string       // send every request to this server instead, for example the mock
}

var defaultHTTP = &http.Client{Timeout: 10 * time.Second}

// Normalize removes spaces and dashes and turns Thai digits into 0-9.
func Normalize(id string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r == '-' || r == ' ' || r == '\t' || r == '\n' || r == '\r' || r == '\u00a0':
			return -1
		case r >= '๐' && r <= '๙':
			return r - '๐' + '0'
		}
		return r
	}, id)
}

// Valid checks the length and the check digit. It does not use the network.
func Valid(id string) bool {
	s := Normalize(id)
	if len(s) != 13 {
		return false
	}
	sum := 0
	for i := range 13 {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
		if i < 12 {
			sum += int(s[i]-'0') * (13 - i)
		}
	}
	return (11-sum%11)%10 == int(s[12]-'0')
}

// Lookup asks all three sources at once and merges the answers.
func (c *Client) Lookup(ctx context.Context, id string) (*Taxpayer, error) {
	if !Valid(id) {
		return nil, ErrInvalidID
	}
	t := &Taxpayer{TaxID: Normalize(id), Errors: map[string]string{}}
	var wg sync.WaitGroup
	var errs [3]error
	wg.Add(3)
	go func() { defer wg.Done(); t.Branch, errs[0] = c.VAT(ctx, id, 0) }()
	go func() { defer wg.Done(); t.Company, errs[1] = c.Company(ctx, id) }()
	go func() { defer wg.Done(); t.ETax, errs[2] = c.ETax(ctx, id) }()
	wg.Wait()
	for i, source := range []string{"vat", "company", "etax"} {
		if errs[i] != nil {
			t.Errors[source] = errs[i].Error()
		}
	}
	if len(t.Errors) == 3 {
		return nil, errors.Join(errs[:]...)
	}
	if t.ETax != nil {
		t.Name = t.ETax.Name
	}
	if t.Company != nil {
		t.Name, t.NameEN, t.Address = t.Company.Name, t.Company.NameEN, &t.Company.Address
	}
	if t.Branch != nil {
		t.Name, t.Address = t.Branch.Name, &t.Branch.Address
	}
	registered := t.Branch != nil || t.ETax != nil && t.ETax.VAT
	if registered || errs[0] == nil && errs[2] == nil {
		t.VAT = &registered
	}
	return t, nil
}

// VAT returns one VAT branch from the Revenue Department, or nil when it is not listed. Branch 0 is the head office.
func (c *Client) VAT(ctx context.Context, id string, branch int) (*VatBranch, error) {
	if branch < 0 || branch > 99999 {
		return nil, ErrBranch
	}
	r, err := c.soap(ctx, "vatserviceRD3", "Service", id, fmt.Sprintf("<TIN>%s</TIN><Name></Name><ProvinceCode>0</ProvinceCode><BranchNumber>%d</BranchNumber><AmphurCode>0</AmphurCode>", Normalize(id), branch))
	if err != nil {
		return nil, err
	}
	for _, b := range r.rows() {
		if b.Branch == branch { // the service can answer with another branch
			return &b, nil
		}
	}
	return nil, nil
}

// Branches returns every VAT branch. Large chains have thousands and take a while: use an HTTP client with a longer timeout.
func (c *Client) Branches(ctx context.Context, id string) ([]VatBranch, error) {
	r, err := c.soap(ctx, "vatserviceRD3", "ServiceArr", id, "<TINs><string>"+Normalize(id)+"</string></TINs>")
	if err != nil {
		return nil, err
	}
	rows := r.rows()
	slices.SortFunc(rows, func(a, b VatBranch) int { return a.Branch - b.Branch })
	return rows, nil
}

// Exists tells whether the Revenue Department has this number on file, VAT-registered or not.
func (c *Client) Exists(ctx context.Context, id string) (bool, error) {
	r, err := c.soap(ctx, "checktinpinservice", "ServiceTIN", id, "<TIN>"+Normalize(id)+"</TIN>")
	return err == nil && at(r.Exists, 0) == "Yes", err
}

// Company returns the registration at the Department of Business Development, or nil when there is none.
func (c *Client) Company(ctx context.Context, id string) (*Company, error) {
	if !Valid(id) {
		return nil, ErrInvalidID
	}
	id = Normalize(id)
	if id[0] != '0' { // DBD only has juristic persons, whose numbers start with 0
		return nil, nil
	}
	type named struct {
		Subdistrict string `json:"cr:CitySubDivisionTextTH"`
		District    string `json:"cr:CityTextTH"`
		Province    string `json:"cr:CountrySubDivisionTextTH"`
	}
	var answer struct {
		Status struct {
			Code string `json:"code"`
		} `json:"status"`
		Data []struct {
			Person struct {
				NameTH    string `json:"cd:OrganizationJuristicNameTH"`
				NameEN    string `json:"cd:OrganizationJuristicNameEN"`
				Type      string `json:"cd:OrganizationJuristicType"`
				Status    string `json:"cd:OrganizationJuristicStatus"`
				Date      string `json:"cd:OrganizationJuristicRegisterDate"`
				Capital   string `json:"cd:OrganizationJuristicRegisterCapital"`
				PaidUp    string `json:"cd:OrganizationJuristicPaidUpCapital"`
				Objective struct {
					Item struct {
						Text string `json:"td:JuristicObjectiveTextTH"`
					} `json:"td:JuristicObjective"`
				} `json:"cd:OrganizationJuristicObjective"`
				Address struct {
					Item struct {
						Building    string `json:"cd:Building"`
						Room        string `json:"cd:RoomNo"`
						Floor       string `json:"cd:Floor"`
						Village     string `json:"cd:Village"`
						HouseNumber string `json:"cd:AddressNo"`
						Moo         string `json:"cd:Moo"`
						Soi         string `json:"cd:Soi"`
						Trok        string `json:"cd:Trok"`
						Yaek        string `json:"cd:Yaek"`
						Street      string `json:"cd:Road"`
						Subdistrict named  `json:"cd:CitySubDivision"`
						District    named  `json:"cd:City"`
						Province    named  `json:"cd:CountrySubDivision"`
					} `json:"cr:AddressType"`
				} `json:"cd:OrganizationJuristicAddress"`
			} `json:"cd:OrganizationJuristicPerson"`
		} `json:"data"`
	}
	if err := c.json(ctx, http.MethodGet, "https://openapi.dbd.go.th/api/v1/juristic_person/"+id, nil, &answer); err != nil {
		return nil, err
	}
	switch code := answer.Status.Code; {
	case code == "1004" || code == "1051": // no data, not a juristic person number
		return nil, nil
	case code != "1000" || len(answer.Data) == 0:
		return nil, fmt.Errorf("%w: DBD answered %q", ErrUnavailable, code)
	}
	p := answer.Data[0].Person
	a := p.Address.Item
	soi := a.Soi
	if soi == "" {
		soi = a.Trok
	}
	capital, _ := strconv.ParseFloat(p.Capital, 64)
	paidUp, _ := strconv.ParseFloat(p.PaidUp, 64)
	return &Company{
		TaxID: id, Name: text(p.NameTH), NameEN: text(p.NameEN), Type: text(p.Type), Status: text(p.Status),
		RegisteredOn: compactDate.ReplaceAllString(p.Date, "$1-$2-$3"), Capital: capital, PaidUpCapital: paidUp,
		Objective: text(p.Objective.Item.Text),
		Address: Address{
			Building: a.Building, Room: a.Room, Floor: a.Floor, Village: a.Village, HouseNumber: a.HouseNumber, Moo: a.Moo, Soi: soi,
			Yaek: a.Yaek, Street: a.Street, Subdistrict: a.Subdistrict.Subdistrict, District: a.District.District, Province: a.Province.Province,
		}.finish(),
	}, nil
}

// ETax returns the e-Tax Invoice & e-Receipt approval, or nil when there is none.
func (c *Client) ETax(ctx context.Context, id string) (*ETax, error) {
	if !Valid(id) {
		return nil, ErrInvalidID
	}
	id = Normalize(id)
	var answer struct {
		Code string
		Data *struct {
			TaxName          string
			IsVat            string
			RegisterDatetime string
			EndDatetime      string
		}
	}
	if err := c.json(ctx, http.MethodPost, "https://etaxws.rd.go.th/etaxapi/services/checkRegstration", []byte(`{"taxNo":"`+id+`"}`), &answer); err != nil {
		return nil, err
	}
	if answer.Code == "T002" {
		return nil, nil
	}
	if answer.Code != "T001" || answer.Data == nil {
		return nil, fmt.Errorf("%w: e-Tax service answered %q", ErrUnavailable, answer.Code)
	}
	d := answer.Data
	registered, _, _ := strings.Cut(d.RegisterDatetime, " ")
	ended, _, _ := strings.Cut(d.EndDatetime, " ")
	today := time.Now().In(time.FixedZone("ICT", 7*3600)).Format(time.DateOnly)
	return &ETax{TaxID: id, Name: d.TaxName, VAT: d.IsVat == "Y", Active: ended == "" || ended >= today, RegisteredOn: registered, EndedOn: ended}, nil
}

var compactDate = regexp.MustCompile(`^(\d{4})(\d\d)(\d\d)$`)

func (c *Client) do(ctx context.Context, method, address, contentType string, body []byte) ([]byte, error) {
	u, err := url.Parse(address)
	if err != nil {
		return nil, err
	}
	if c.BaseURL != "" {
		address = c.BaseURL + u.Path
	}
	req, err := http.NewRequestWithContext(ctx, method, address, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	client := c.HTTP
	if client == nil {
		client = defaultHTTP
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%w: %s: HTTP %d", ErrUnavailable, u.Host, res.StatusCode)
	}
	b, err := io.ReadAll(res.Body)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	return b, nil
}

func (c *Client) json(ctx context.Context, method, address string, body []byte, out any) error {
	contentType := ""
	if body != nil {
		contentType = "application/json"
	}
	b, err := c.do(ctx, method, address, contentType, body)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(b, out); err != nil { // DBD's firewall answers with an HTML page
		return fmt.Errorf("%w: the answer is not JSON", ErrUnavailable)
	}
	return nil
}

// The service sends one list per field: <vName><anyType>first</anyType><anyType>second</anyType></vName>.
type result struct {
	XMLName     xml.Name
	ID          []string `xml:"vNID>anyType"`
	Title       []string `xml:"vtitleName>anyType"`
	Name        []string `xml:"vName>anyType"`
	Surname     []string `xml:"vSurname>anyType"`
	BranchTitle []string `xml:"vBranchTitleName>anyType"`
	BranchName  []string `xml:"vBranchName>anyType"`
	Branch      []string `xml:"vBranchNumber>anyType"`
	Building    []string `xml:"vBuildingName>anyType"`
	Room        []string `xml:"vRoomNumber>anyType"`
	Floor       []string `xml:"vFloorNumber>anyType"`
	Village     []string `xml:"vVillageName>anyType"`
	HouseNumber []string `xml:"vHouseNumber>anyType"`
	Moo         []string `xml:"vMooNumber>anyType"`
	Soi         []string `xml:"vSoiName>anyType"`
	Yaek        []string `xml:"vYaek>anyType"`
	Street      []string `xml:"vStreetName>anyType"`
	Subdistrict []string `xml:"vThambol>anyType"`
	District    []string `xml:"vAmphur>anyType"`
	Province    []string `xml:"vProvince>anyType"`
	Postcode    []string `xml:"vPostCode>anyType"`
	Date        []string `xml:"vBusinessFirstDate>anyType"`
	Exists      []string `xml:"vIsExist>anyType"`
	VATMessage  []string `xml:"vmsgerr>anyType"`
	TINMessage  []string `xml:"vMessageErr>anyType"`
}

func (c *Client) soap(ctx context.Context, service, method, id, inner string) (result, error) {
	if !Valid(id) {
		return result{}, ErrInvalidID
	}
	body := `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><` + method + ` xmlns="https://rdws.rd.go.th/serviceRD3/` + service + `"><username>anonymous</username><password>anonymous</password>` + inner + `</` + method + `></soap:Body></soap:Envelope>`
	b, err := c.do(ctx, http.MethodPost, "https://rdws.rd.go.th/serviceRD3/"+service+".asmx", "application/soap+xml; charset=utf-8", []byte(body))
	if err != nil {
		return result{}, err
	}
	var envelope struct {
		Body struct {
			Response struct {
				Result result `xml:",any"`
			} `xml:",any"`
		}
	}
	err = xml.Unmarshal(b, &envelope)
	r := envelope.Body.Response.Result
	if err != nil || r.XMLName.Local != method+"Result" {
		return result{}, fmt.Errorf("%w: unexpected answer from rdws.rd.go.th", ErrUnavailable)
	}
	if m := at(append(r.VATMessage, r.TINMessage...), 0); m != "" && !strings.Contains(m, "not found") {
		return result{}, fmt.Errorf("%w: rdws.rd.go.th: %s", ErrUnavailable, m)
	}
	return r, nil
}

func (r result) rows() []VatBranch {
	rows := make([]VatBranch, 0, len(r.ID))
	for i, id := range r.ID {
		branch, err := strconv.Atoi(at(r.Branch, i))
		if err != nil {
			continue
		}
		date := at(r.Date, i)
		if len(date) == 10 {
			if year, err := strconv.Atoi(date[:4]); err == nil {
				date = strconv.Itoa(year-543) + date[4:] // Buddhist year
			}
		}
		rows = append(rows, VatBranch{
			TaxID: id, Branch: branch, RegisteredOn: date,
			Name:       join(at(r.Title, i), at(r.Name, i), at(r.Surname, i)),
			BranchName: join(at(r.BranchTitle, i), at(r.BranchName, i)),
			Address: Address{
				Building: at(r.Building, i), Room: at(r.Room, i), Floor: at(r.Floor, i), Village: at(r.Village, i), HouseNumber: at(r.HouseNumber, i),
				Moo: at(r.Moo, i), Soi: at(r.Soi, i), Yaek: at(r.Yaek, i), Street: at(r.Street, i), Subdistrict: at(r.Subdistrict, i),
				District: at(r.District, i), Province: at(r.Province, i), Postcode: at(r.Postcode, i),
			}.finish(),
		})
	}
	return rows
}

func at(list []string, i int) string {
	if i >= len(list) {
		return ""
	}
	return text(list[i])
}

// text drops the "-" that both services write for "nothing".
func text(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if s == "-" {
		return ""
	}
	return s
}

func join(parts ...string) string {
	return strings.Join(slices.DeleteFunc(parts, func(s string) bool { return s == "" }), " ")
}

func (a Address) finish() Address {
	for _, f := range []*string{&a.Building, &a.Room, &a.Floor, &a.Village, &a.HouseNumber, &a.Moo, &a.Soi, &a.Yaek, &a.Street, &a.Subdistrict, &a.District, &a.Province, &a.Postcode} {
		*f = text(*f)
	}
	a.Subdistrict = strings.TrimPrefix(strings.TrimPrefix(a.Subdistrict, "แขวง"), "ตำบล")
	a.District = strings.TrimPrefix(strings.TrimPrefix(a.District, "เขต"), "อำเภอ")
	subdistrict, district, province := "ตำบล", "อำเภอ", "จังหวัด"
	if a.Province == "กรุงเทพมหานคร" {
		subdistrict, district, province = "แขวง", "เขต", ""
	}
	label := func(l, v string) string {
		if v == "" {
			return ""
		}
		return l + v
	}
	a.Full = join(a.HouseNumber, label("หมู่ที่ ", a.Moo), label("อาคาร", a.Building), label("ห้อง ", a.Room), label("ชั้น ", a.Floor),
		label("หมู่บ้าน", a.Village), label("ซอย", a.Soi), label("แยก ", a.Yaek), label("ถนน", a.Street), label(subdistrict, a.Subdistrict),
		label(district, a.District), label(province, a.Province), a.Postcode)
	return a
}
