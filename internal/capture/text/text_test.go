package text

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

type fixtureItem struct {
	Name       string `json:"name"`
	Qty        string `json:"qty"`
	Unit       string `json:"unit"`
	Count      int    `json:"count"`
	Level      string `json:"level"`
	ExpiresOn  string `json:"expiresOn"`
	ExpiryKind string `json:"expiryKind"`
	UnsureDate string `json:"unsureDate"`
	Location   string `json:"location"`
}

// The same fixture runs in web/src/features/capture/text/parse.test.ts.
func TestFixture(t *testing.T) {
	raw, err := os.ReadFile("testdata/parse.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Today string `json:"today"`
		Cases []struct {
			Text  string        `json:"text"`
			Pairs []string      `json:"pairs"`
			Items []fixtureItem `json:"items"`
		} `json:"cases"`
		Units map[string]string `json:"units"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Cases) < 40 {
		t.Fatalf("%d cases", len(f.Cases))
	}
	for _, c := range f.Cases {
		t.Run(c.Text, func(t *testing.T) {
			got := []fixtureItem{}
			for _, i := range Parse(c.Text, f.Today, c.Pairs) {
				got = append(got, fixtureItem(i))
			}
			if !reflect.DeepEqual(got, c.Items) {
				t.Errorf("got  %+v\nwant %+v", got, c.Items)
			}
		})
	}
	if !reflect.DeepEqual(unitWords, f.Units) {
		t.Errorf("unit words differ from the fixture's")
	}
}

func TestTotal(t *testing.T) {
	for want, i := range map[string]Item{
		"":     {},
		"2":    {Qty: "2"},
		"1000": {Qty: "500", Count: 2},
		"1.5":  {Qty: "0.5", Count: 3},
	} {
		if got := i.Total(); got != want {
			t.Errorf("%+v: %q, want %q", i, got, want)
		}
	}
}

// Anything at all may come in over the API.
func FuzzParse(f *testing.F) {
	for _, s := range []string{"2L milk, eggs and bread", "½ kg x", "exp 31/02", "\xff and \xfe", "x 1/0 1,5 . a", "شیر و نان"} {
		f.Add(s)
	}
	f.Fuzz(func(_ *testing.T, s string) {
		for _, i := range Parse(s, "2026-12-02", nil) {
			i.Total()
		}
	})
}
