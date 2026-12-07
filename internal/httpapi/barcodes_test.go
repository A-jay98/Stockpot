package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/barcode"
	"github.com/a-jay98/stockpot/internal/identity"
)

type fakeBarcodes struct {
	hh          uuid.UUID
	raw, format string
}

func (f *fakeBarcodes) Lookup(_ context.Context, hh uuid.UUID, raw, format string) (barcode.Result, error) {
	f.hh, f.raw, f.format = hh, raw, format
	c, err := barcode.Parse(raw, format)
	if err != nil {
		return barcode.Result{}, err
	}
	ing, name, ref, qty, unit := uuid.New(), "Milk", "r", "2", "l"
	return barcode.Result{
		Code: c, Source: barcode.SourceOFF, Status: barcode.StatusFound,
		Info:       &barcode.Info{Name: "Partly skimmed milk 2%", ImageRef: &ref},
		Suggestion: &barcode.Suggestion{Name: "Partly skimmed milk 2%", IngredientID: &ing, Ingredient: &name, Confidence: 0.9, DefaultQty: &qty, DefaultUnit: &unit},
	}, nil
}

func (f *fakeBarcodes) Stats(context.Context) (barcode.Stats, error) {
	return barcode.Stats{Lookups: 10, Memory: 6, OFF: 3, Cache: 1, Found: 9, NotFound: 1, CachedOFF: 4}, nil
}

func (f *fakeBarcodes) Votes(_ context.Context, limit int) ([]barcode.CodeVotes, error) {
	ing, st := "Laundry detergent", "found"
	return []barcode.CodeVotes{{
		Code: "00037000127864", Households: limit, InfoStatus: &st,
		Answers: []barcode.VoteAnswer{{Name: "Gain detergent", IngredientName: &ing, Votes: 2}, {Name: "Soap", Votes: 1}},
	}}, nil
}

func TestBarcodeLookup(t *testing.T) {
	p := &identity.Principal{UserID: uuid.New(), Status: identity.StatusActive, HouseholdID: uuid.New()}
	f := &fakeBarcodes{}
	h := newHandler(t, NewServer(Deps{Barcodes: f}), Options{PublicURL: testOrigin, Authorizer: allowAll{}, Session: func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(identity.WithPrincipal(r.Context(), p)))
		})
	}})
	rec := do(h, llmRequest(t, http.MethodGet, "/api/v1/barcodes/00068700115202?format=upc_a", ""))
	var out BarcodeLookup
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &out) != nil {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if f.hh != p.HouseholdID || f.format != "upc_a" || out.Code.Key != "00068700115202" || out.Info.Name != "Partly skimmed milk 2%" ||
		*out.Suggestion.DefaultUnit != "l" || out.Info.Categories == nil {
		t.Fatalf("%+v", out)
	}
	if rec := do(h, llmRequest(t, http.MethodGet, "/api/v1/barcodes/068700115205", "")); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("bad check digit: %d", rec.Code)
	}
	if rec := do(h, llmRequest(t, http.MethodGet, "/api/v1/barcodes/%2800%29106141411234567897", "")); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("element string without a GTIN: %d", rec.Code)
	}
	rec = do(h, llmRequest(t, http.MethodGet, "/api/v1/admin/barcodes", ""))
	var st AdminBarcodes
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &st) != nil || st.Lookups != 10 || st.Off != 3 {
		t.Fatalf("admin: %d %s", rec.Code, rec.Body)
	}
	rec = do(h, llmRequest(t, http.MethodGet, "/api/v1/admin/barcodes/votes?limit=3", ""))
	var vs AdminBarcodeVotes
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &vs) != nil || len(vs.Codes) != 1 {
		t.Fatalf("votes: %d %s", rec.Code, rec.Body)
	}
	if c := vs.Codes[0]; c.Display != "0 37000 12786 4" || c.Households != 3 || len(c.Answers) != 2 || *c.LookupStatus != "found" {
		t.Fatalf("votes: %s", rec.Body)
	}
}
