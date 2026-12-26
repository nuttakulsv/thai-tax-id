package taxid

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"testing"
)

var c = &Client{}
var ctx = context.Background()

// The same mock server is used by the tests of every language. It needs Node 24.
func TestMain(m *testing.M) {
	cmd := exec.Command("node", "../test/mock.ts", "0")
	cmd.Stderr = os.Stderr
	out, err := cmd.StdoutPipe()
	if err != nil {
		panic(err)
	}
	if err := cmd.Start(); err != nil {
		panic(err)
	}
	line, err := bufio.NewReader(out).ReadString('\n')
	url, ok := strings.CutPrefix(strings.TrimSpace(line), "Mock: ")
	if err != nil || !ok {
		panic("mock server did not start: " + line)
	}
	c.BaseURL = url
	code := m.Run()
	_ = cmd.Process.Kill()
	os.Exit(code)
}

func TestValid(t *testing.T) {
	for _, id := range []string{"0107542000011", "0-1075-42000-01-1", "๐๑๐๗๕๔๒๐๐๐๐๑๑"} {
		if !Valid(id) {
			t.Error(id)
		}
	}
	for _, id := range []string{"0107542000012", "010754200001", "", "abc", "0107542000011x"} {
		if Valid(id) {
			t.Error(id)
		}
	}
	if _, err := (&Client{BaseURL: "http://127.0.0.1:1"}).Lookup(ctx, "0107542000012"); !errors.Is(err, ErrInvalidID) {
		t.Error(err)
	}
}

func TestSameAnswersAsEveryLanguage(t *testing.T) {
	b, err := os.ReadFile("../test/expected.json")
	if err != nil {
		t.Fatal(err)
	}
	var want []*Taxpayer
	if err := json.Unmarshal(b, &want); err != nil {
		t.Fatal(err)
	}
	if len(want) == 0 {
		t.Fatal("no cases")
	}
	for _, w := range want {
		got, err := c.Lookup(ctx, w.TaxID)
		if err != nil || !reflect.DeepEqual(got, w) {
			g, _ := json.Marshal(got)
			t.Errorf("%s: %v %s", w.TaxID, err, g)
		}
	}
}

func TestUnknownIsNotUnregistered(t *testing.T) {
	half, err := c.Lookup(ctx, "0999999999923")
	if err != nil || half.VAT != nil || len(half.Errors) != 2 || half.Errors["vat"] != "" {
		t.Error(half, err)
	}
	if _, err := c.Lookup(ctx, "0999999999915"); !errors.Is(err, ErrUnavailable) {
		t.Error(err)
	}
	if _, err := (&Client{BaseURL: "http://127.0.0.1:1"}).VAT(ctx, "0107542000011", 0); !errors.Is(err, ErrUnavailable) {
		t.Error(err)
	}
}

func TestSingleServices(t *testing.T) {
	if b, err := c.VAT(ctx, "0107542000011", 1); err != nil || b.Address.Building != "พัฒน์พงศ์" {
		t.Error(b, err)
	}
	if b, err := c.VAT(ctx, "0107542000011", 99999); b != nil || err != nil {
		t.Error(b, err)
	}
	if _, err := c.VAT(ctx, "0107542000011", -1); !errors.Is(err, ErrBranch) {
		t.Error(err)
	}
	bs, err := c.Branches(ctx, "0107536000102")
	if err != nil || len(bs) != 3 || bs[0].Address.Postcode != "10900" || bs[2].Branch != 2 {
		t.Error(bs, err)
	}
	if bs, err := c.Branches(ctx, "0000000000019"); len(bs) != 0 || err != nil {
		t.Error(bs, err)
	}
	for id, want := range map[string]bool{"0107542000011": true, "0000000000019": false} {
		if got, err := c.Exists(ctx, id); got != want || err != nil {
			t.Error(id, got, err)
		}
	}
}
