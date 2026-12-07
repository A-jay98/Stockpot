package httpapi

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	"github.com/a-jay98/stockpot/internal/barcode"
	"github.com/a-jay98/stockpot/internal/identity"
)

// BarcodeService serves /v1/barcodes/{code} and the admin counts.
type BarcodeService interface {
	Lookup(ctx context.Context, hh uuid.UUID, raw, format string) (barcode.Result, error)
	Stats(ctx context.Context) (barcode.Stats, error)
	Votes(ctx context.Context, limit int) ([]barcode.CodeVotes, error)
}

var _ BarcodeService = (*barcode.Service)(nil)

// LookupBarcode implements StrictServerInterface.
func (s *Server) LookupBarcode(ctx context.Context, req LookupBarcodeRequestObject) (LookupBarcodeResponseObject, error) {
	if s.barcodes == nil {
		return nil, errNotWired
	}
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	format := ""
	if req.Params.Format != nil {
		format = *req.Params.Format
	}
	r, err := s.barcodes.Lookup(ctx, hh, req.Code, format)
	if errors.Is(err, barcode.ErrEmpty) || errors.Is(err, barcode.ErrTooLong) || errors.Is(err, barcode.ErrCheckDigit) ||
		errors.Is(err, barcode.ErrInvalid) {
		p := problemCtx(ctx, http.StatusUnprocessableEntity, CodeInvalidValue, "Not a valid barcode: "+err.Error()+".")
		return LookupBarcodedefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	if err != nil {
		return nil, err
	}
	return LookupBarcode200JSONResponse(barcodeLookup(r)), nil
}

func barcodeLookup(r barcode.Result) BarcodeLookup {
	c := r.Code
	out := BarcodeLookup{
		Code: BarcodeCode{
			Raw: c.Raw, Kind: BarcodeCodeKind(c.Kind), Key: c.Key, Display: c.Display,
			Gtin: optString(c.GTIN), Qty: optString(c.Qty), Unit: optString(c.Unit), Lot: optString(c.Lot),
		},
		Source: BarcodeLookupSource(r.Source),
		Status: BarcodeLookupStatus(r.Status),
	}
	if r.Provider != nil {
		p := BarcodeProvider(*r.Provider)
		out.Provider = &p
	}
	if c.ExpiresOn != "" {
		if t, err := time.Parse(time.DateOnly, c.ExpiresOn); err == nil {
			out.Code.ExpiresOn = &openapi_types.Date{Time: t}
			k := BarcodeCodeExpiryKind(c.ExpiryKind)
			out.Code.ExpiryKind = &k
		}
	}
	if p := r.Product; p != nil {
		out.HouseholdProduct = &BarcodeProduct{Id: p.ID, Name: p.Name, Brand: p.Brand}
	}
	if in := r.Info; in != nil {
		out.Info = &BarcodeInfo{
			Name: in.Name, Brand: in.Brand, QuantityText: in.QuantityText, Qty: in.Qty, Unit: in.Unit,
			Categories: in.Categories, ImageRef: in.ImageRef,
		}
		if in.Provider != nil {
			p := BarcodeProvider(*in.Provider)
			out.Info.Provider = &p
		}
		if out.Info.Categories == nil {
			out.Info.Categories = []string{}
		}
	}
	if sg := r.Suggestion; sg != nil {
		out.Suggestion = &BarcodeSuggestion{
			Name: sg.Name, Brand: sg.Brand, IngredientId: sg.IngredientID, IngredientName: sg.Ingredient,
			CategoryId: sg.CategoryID, Confidence: sg.Confidence, DefaultQty: sg.DefaultQty, DefaultUnit: sg.DefaultUnit,
		}
		if sg.LocationHint != nil {
			h := BarcodeSuggestionLocationHint(*sg.LocationHint)
			out.Suggestion.LocationHint = &h
		}
	}
	return out
}

// GetAdminBarcodes implements StrictServerInterface.
func (s *Server) GetAdminBarcodes(ctx context.Context, _ GetAdminBarcodesRequestObject) (GetAdminBarcodesResponseObject, error) {
	if s.barcodes == nil {
		return nil, errNotWired
	}
	st, err := s.barcodes.Stats(ctx)
	if err != nil {
		return nil, err
	}
	if st.Providers == nil {
		st.Providers = map[string]int64{}
	}
	return GetAdminBarcodes200JSONResponse(AdminBarcodes{
		Lookups: st.Lookups, Memory: st.Memory, Cache: st.Cache, Off: st.OFF, Found: st.Found, NotFound: st.NotFound,
		Errors: st.Errors, OffCalls24h: st.OFFCalls, Cached: st.CachedOFF,
		Providers: st.Providers, VotedCodes: st.VotedCodes, DisputedCodes: st.Disputed,
	}), nil
}

// GetAdminBarcodeVotes implements StrictServerInterface.
func (s *Server) GetAdminBarcodeVotes(ctx context.Context, req GetAdminBarcodeVotesRequestObject) (GetAdminBarcodeVotesResponseObject, error) {
	if s.barcodes == nil {
		return nil, errNotWired
	}
	limit := 100
	if req.Params.Limit != nil {
		limit = *req.Params.Limit
	}
	vs, err := s.barcodes.Votes(ctx, limit)
	if err != nil {
		return nil, err
	}
	out := AdminBarcodeVotes{Codes: make([]AdminBarcodeVote, 0, len(vs))}
	for _, v := range vs {
		c := AdminBarcodeVote{Code: v.Code, Display: v.Code, Households: v.Households, LastVotedAt: v.LastVotedAt, LookupName: v.InfoName}
		if pc, err := barcode.Parse(v.Code, ""); err == nil {
			c.Display = pc.Display
		}
		if v.InfoStatus != nil {
			st := AdminBarcodeVoteLookupStatus(*v.InfoStatus)
			c.LookupStatus = &st
		}
		if v.InfoProvider != nil {
			p := BarcodeProvider(*v.InfoProvider)
			c.Provider = &p
		}
		for _, a := range v.Answers {
			c.Answers = append(c.Answers, AdminBarcodeVoteAnswer{
				Name: a.Name, Brand: a.Brand, IngredientId: a.IngredientID, IngredientName: a.IngredientName, Votes: a.Votes,
			})
		}
		out.Codes = append(out.Codes, c)
	}
	return GetAdminBarcodeVotes200JSONResponse(out), nil
}
