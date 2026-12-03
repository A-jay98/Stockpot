package receipt

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

var update = flag.Bool("update", false, "rewrite testdata/receipts/*.json from the splitter")

var fixtureNow = time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

// The splitter on real-format receipts: each testdata/receipts/<name>.txt
// has the expected read in <name>.json (go test -run TestSplitFixtures -update).
func TestSplitFixtures(t *testing.T) {
	files, _ := filepath.Glob("testdata/receipts/*.txt")
	if len(files) < 6 {
		t.Fatalf("want at least 6 receipt fixtures, have %d", len(files))
	}
	for _, f := range files {
		t.Run(filepath.Base(f), func(t *testing.T) {
			text, err := os.ReadFile(f)
			if err != nil {
				t.Fatal(err)
			}
			got := Split(string(text), fixtureNow)
			want := strings.TrimSuffix(f, ".txt") + ".json"
			if *update {
				b, _ := json.MarshalIndent(got, "", "  ")
				if err := os.WriteFile(want, append(b, '\n'), 0o644); err != nil {
					t.Fatal(err)
				}
				return
			}
			b, err := os.ReadFile(want)
			if err != nil {
				t.Fatal(err)
			}
			var exp Receipt
			if err := json.Unmarshal(b, &exp); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, exp) {
				gb, _ := json.MarshalIndent(got, "", "  ")
				t.Errorf("split differs from %s:\n%s", want, gb)
			}
			for _, l := range got.Lines {
				if IsPayment(l.Raw) || cardNumber.MatchString(l.Raw) {
					t.Errorf("payment data kept: %q", l.Raw)
				}
			}
		})
	}
}

func TestIsPayment(t *testing.T) {
	for _, s := range []string{
		"VISA 49.10", "CARD NUMBER: ************4821", "PC OPTIMUM 603207******1234", "Member 111234567890",
		"XXXXXXXXXXXX5110 CHIP Read", "VISA       **** **** **** 4821 I 0", "4500 1234 5678 9012", "AUTH #: 083321",
		"CARTE ************3344", "APPROUVE  NO 004421", "INTERAC 48,41", "Change 0.00",
	} {
		if !IsPayment(s) {
			t.Errorf("IsPayment(%q) = false", s)
		}
	}
	for _, s := range []string{"PC BLK BEANS 540ML 1.99", "CASHEWS 300G 6.99", "CHOC CHIP CKS 3.47", "06038318640 PC BLK BEANS", "REFRIED BEANS 1.49"} {
		if IsPayment(s) {
			t.Errorf("IsPayment(%q) = true", s)
		}
	}
}

func TestExpand(t *testing.T) {
	for raw, want := range map[string]Expanded{
		"PC BLK BEANS 540ML":            {Name: "Black beans", Brand: "President's Choice", Qty: "540", Unit: "ml"},
		"06038318640 LN GRND BEEF 2 KG": {Name: "Lean ground beef", Qty: "2", Unit: "kg"},
		"KS BUTTER UNSLT 4X454G":        {Name: "Butter unslt", Brand: "Kirkland Signature", Qty: "454", Unit: "g", Count: 4},
		"GRK YOG PLAIN 750G 4.99 MRJ":   {Name: "Greek yogurt plain", Qty: "750", Unit: "g"},
		"NN 2% MLK 4L":                  {Name: "2% milk", Brand: "No Name", Qty: "4", Unit: "l"},
		"CHKN BRST BNLS SKNLS":          {Name: "Chicken breast boneless skinless"},
	} {
		if got := Expand(raw); got != want {
			t.Errorf("Expand(%q) = %+v, want %+v", raw, got, want)
		}
	}
}

func TestAliasKey(t *testing.T) {
	a := AliasKey("06038318640 PC BLK BEANS 540ML 1.99 HMRJ")
	if a != "pc blk beans 540ml" || AliasKey("PC BLK BEANS 540ML") != a || AliasKey("pc blk. beans 540ml") != a {
		t.Errorf("alias keys differ: %q", a)
	}
	if AliasKey("4011") != "" {
		t.Error("a bare item code has no key")
	}
}

func TestFindDate(t *testing.T) {
	for s, want := range map[string]string{
		"11/28/26 18:42 0144": "2026-11-28", "2026/11/30 12:07:55": "2026-11-30", "Date: 28/11/26": "2026-11-28",
		"11/29/2026 14:22": "2026-11-29", "2026-11-29  10:14": "2026-11-29", "12/02/26": "2026-12-02",
		"01/02/26": "2026-02-01", "nothing": "", "99/99/99": "",
	} {
		if got := findDate(s, fixtureNow.Add(24*time.Hour)); got != want {
			t.Errorf("findDate(%q) = %q, want %q", s, got, want)
		}
	}
}

func TestDropPayment(t *testing.T) {
	raw, _ := json.Marshal(Receipt{IsReceipt: true, Store: "VISA ****1234", Lines: []Line{
		{Raw: "BANANAS", Name: "Bananas"}, {Raw: "VISA ************1234"}, {Raw: "x", Name: "AUTH CODE 004211"},
	}})
	got := string(dropPayment(raw))
	if strings.Contains(got, "1234") || strings.Contains(got, "AUTH") || !strings.Contains(got, "BANANAS") {
		t.Fatalf("dropPayment = %s", got)
	}
	if err := checkReceipt(json.RawMessage(got)); err != nil {
		t.Fatalf("sanitized reply refused: %v", err)
	}
}

func TestScrub(t *testing.T) {
	r := scrub(Receipt{
		IsReceipt: true, Store: "NO FRILLS", PurchasedAt: "2031-01-01", TotalCents: 4910,
		Lines: []Line{
			{Raw: "PC BLK BEANS 540ML", Name: "Black beans", Qty: "540", Unit: "ml", Count: 2, Kind: "food"},
			{Raw: "VISA ************4821", Kind: "not_food"},
			{Raw: "", Name: "Milk", Qty: "two", Unit: "gallon", Count: 0, Kind: "drink"},
			{Raw: "", Name: ""},
		},
	}, fixtureNow)
	if r.PurchasedAt != "" {
		t.Error("future date kept")
	}
	want := []Line{
		{Raw: "PC BLK BEANS 540ML", Name: "Black beans", Qty: "540", Unit: "ml", Count: 2, Kind: "food"},
		{Raw: "Milk", Name: "Milk", Count: 1, Kind: "unclear"},
	}
	if !reflect.DeepEqual(r.Lines, want) {
		t.Errorf("scrub lines = %+v", r.Lines)
	}
	if got := redact("PC BLK BEANS 1.99\nVISA 1.99\n****1234\nTOTAL 1.99"); got != "PC BLK BEANS 1.99\nTOTAL 1.99" {
		t.Errorf("redact = %q", got)
	}
}

// The store brand table is the web's (web/src/features/stores/brands.ts).
func TestStoreBrands(t *testing.T) {
	b, err := os.ReadFile("testdata/store_brands.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		Brands []StoreBrand `json:"brands"`
		Cases  []struct {
			Name  string  `json:"name"`
			Brand *string `json:"brand"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(b, &fx); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(StoreBrands, fx.Brands) {
		t.Error("StoreBrands differs from testdata/store_brands.json")
	}
	for _, c := range fx.Cases {
		want := ""
		if c.Brand != nil {
			want = *c.Brand
		}
		if got := BrandOf(c.Name); got != want {
			t.Errorf("BrandOf(%q) = %q, want %q", c.Name, got, want)
		}
	}
	if got := brandIn([]string{"METRO PLUS DU FORT"}); got != "Metro" {
		t.Errorf("brandIn = %q", got)
	}
}
