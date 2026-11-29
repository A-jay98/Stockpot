package barcode

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
)

type gs1Case struct {
	Name   string `json:"name"`
	Input  string `json:"input"`
	Format string `json:"format"`
	Want   *Code  `json:"want"`
	Error  string `json:"error"`
}

func TestParseFixture(t *testing.T) {
	raw, err := os.ReadFile("testdata/gs1.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Cases []gs1Case `json:"cases"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			got, err := Parse(c.Input, c.Format)
			if c.Error != "" {
				if errCode(err) != c.Error {
					t.Fatalf("err = %v (%s), want %s", err, errCode(err), c.Error)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			want := *c.Want
			want.Raw = c.Input
			if got != want {
				t.Fatalf("got  %+v\nwant %+v", got, want)
			}
		})
	}
}

func errCode(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, ErrEmpty):
		return "empty"
	case errors.Is(err, ErrTooLong):
		return "too_long"
	case errors.Is(err, ErrCheckDigit):
		return "check_digit"
	case errors.Is(err, ErrInvalid):
		return "invalid"
	}
	return "unwrapped: " + err.Error()
}

func TestParseTooLong(t *testing.T) {
	if _, err := Parse(strings.Repeat("a", MaxRawLen+1), ""); !errors.Is(err, ErrTooLong) {
		t.Fatalf("err = %v", err)
	}
}

func TestLookupable(t *testing.T) {
	for in, want := range map[string]bool{"4006381333931": true, "212345012994": false, "hello": false, "(01)09501101530003": true} {
		c, err := Parse(in, "")
		if err != nil {
			t.Fatal(err)
		}
		if c.Lookupable() != want {
			t.Errorf("%s: Lookupable = %v", in, !want)
		}
	}
}

func TestParseQuantityText(t *testing.T) {
	for in, want := range map[string][2]string{
		"2 L": {"2", "l"}, "540 mL": {"540", "ml"}, "1,5 kg": {"1.5", "kg"}, "750g": {"750", "g"},
		"6 x 355 mL": {"", ""}, "": {"", ""}, "12 eggs": {"", ""}, "355 ml e": {"355", "ml"}, "1 lb": {"1", "lb"},
	} {
		q, u := ParseQuantityText(in)
		if q != want[0] || u != want[1] {
			t.Errorf("%q: got %q %q, want %q %q", in, q, u, want[0], want[1])
		}
	}
}
