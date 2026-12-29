package capture

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/barcode"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/media"
	"github.com/a-jay98/stockpot/internal/units"
)

// Opt re-exports commands.Opt for payload structs.
type Opt[T any] = commands.Opt[T]

// Split is a line's "split into portions": Parts items, in LocationID (else
// the line's location), sharing the amount equally or taking Amounts (one
// per part, in the line's unit or portions).
type Split struct {
	Parts      int        `json:"parts"`
	LocationID *uuid.UUID `json:"locationId"`
	Amounts    []string   `json:"amounts,omitempty"`
}

// splitJSON is how capture_line.split is stored (snake_case jsonb).
// Suggested is the receipt reader's proposal for a big meat or fish pack
// (Parts 1: not split until the user takes it).
type splitJSON struct {
	Parts      int        `json:"parts"`
	LocationID *uuid.UUID `json:"location_id,omitempty"`
	Amounts    []string   `json:"amounts,omitempty"`
	Suggested  int        `json:"suggested,omitempty"`
}

// Line is one line of a new capture (client-parsed text, voice, scans).
type Line struct {
	ID              uuid.UUID  `json:"id"`
	Raw             string     `json:"raw"`
	Name            *string    `json:"name"`
	Qty             *string    `json:"qty"`
	Unit            *string    `json:"unit"`
	Count           *int       `json:"count"`
	PriceCents      *int       `json:"priceCents"`
	Kind            *string    `json:"kind"`
	ProductID       *uuid.UUID `json:"productId"`
	IngredientID    *uuid.UUID `json:"ingredientId"`
	MatchSource     *string    `json:"matchSource"`
	MatchConfidence *float64   `json:"matchConfidence"`
	LocationID      *uuid.UUID `json:"locationId"`
	ExpiresOn       *string    `json:"expiresOn"`
	ExpiryKind      *string    `json:"expiryKind"`
	AmountKind      *string    `json:"amountKind"`
	Level           *string    `json:"level"`
	Split           *Split     `json:"split"`
	State           *string    `json:"state"`
	Barcode         *string    `json:"barcode"`
}

// Create is capture.create. A receipt carries photos and is read by the
// receipt job; the other kinds carry the lines the client parsed.
type Create struct {
	ID        uuid.UUID  `json:"id"`
	Kind      string     `json:"kind"`
	BlobRefs  []string   `json:"blobRefs"`
	InputText *string    `json:"inputText"`
	StoreID   *uuid.UUID `json:"storeId"`
	// TripID: a receipt snapped for a shopping trip, reviewed against what
	// was ticked in it (receipts only).
	TripID *uuid.UUID `json:"tripId"`
	Lines  []Line     `json:"lines"`
}

// LineUpdate is capture.line.update: last-writer-wins fix of one line.
type LineUpdate struct {
	ID           uuid.UUID      `json:"id"`
	Name         Opt[string]    `json:"name"`
	ProductID    Opt[uuid.UUID] `json:"productId"`
	IngredientID Opt[uuid.UUID] `json:"ingredientId"`
	Qty          Opt[string]    `json:"qty"`
	Unit         Opt[string]    `json:"unit"`
	Count        Opt[int]       `json:"count"`
	AmountKind   Opt[string]    `json:"amountKind"`
	Level        Opt[string]    `json:"level"`
	LocationID   Opt[uuid.UUID] `json:"locationId"`
	ExpiresOn    Opt[string]    `json:"expiresOn"`
	ExpiryKind   Opt[string]    `json:"expiryKind"`
	Split        Opt[Split]     `json:"split"`
	State        Opt[string]    `json:"state"`
}

// LineAdd is capture.line.add: a line the reader missed, or the next scan
// of a barcode capture (with the fields of a capture.create line).
type LineAdd struct {
	Line
	CaptureID uuid.UUID `json:"captureId"`
}

// Ref names a capture (cancel, delete, undo).
type Ref struct {
	ID uuid.UUID `json:"id"`
}

const (
	maxLines     = 200
	maxPhotos    = 3
	maxRaw       = 300
	maxName      = 200
	maxInputText = 5000
	maxParts     = 50
	maxCount     = 100
	maxBarcode   = 220 // store-local:… or a 200-character text key
	dateLayout   = "2006-01-02"
)

var (
	kinds        = map[string]bool{KindReceipt: true, KindText: true, KindVoice: true, KindBarcode: true}
	lineKinds    = map[string]bool{"food": true, "not_food": true, "unclear": true}
	matchSources = map[string]bool{"memory": true, "barcode": true, "rule": true, "llm": true, "user": true, "none": true}
	amountKinds  = map[string]bool{"exact": true, "portions": true, "level": true}
	levels       = map[string]bool{"full": true, "most": true, "half": true, "low": true, "almost_out": true}
	expiryKinds  = map[string]bool{"use_by": true, "best_before": true}
	userStates   = map[string]bool{StateProposed: true, StateNeedsYou: true, StateSkipped: true}
)

func exists(ctx context.Context, tx pgx.Tx, q string, args ...any) (bool, error) {
	var ok bool
	err := tx.QueryRow(ctx, "SELECT EXISTS ("+q+")", args...).Scan(&ok)
	return ok, err
}

func trimTo(s string, limit int) string {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) > limit {
		s = string([]rune(s)[:limit])
	}
	return s
}

// cleanText trims s; empty becomes nil. Longer than limit is invalid.
func cleanText(field string, s *string, limit int) (*string, error) {
	if s == nil {
		return nil, nil
	}
	t := strings.TrimSpace(*s)
	if utf8.RuneCountInString(t) > limit {
		return nil, commands.Invalid("%s is longer than %d characters", field, limit)
	}
	if t == "" {
		return nil, nil
	}
	return &t, nil
}

func checkQty(q *string) (*string, error) {
	if q == nil {
		return nil, nil
	}
	v, err := units.ParseQuantity(*q)
	if err != nil {
		return nil, commands.Invalid("%v", err)
	}
	return &v, nil
}

func checkUnit(u *string) error {
	if u != nil && !units.Valid(*u) {
		return commands.Invalid("unknown unit %q", *u)
	}
	return nil
}

func checkDate(s *string) error {
	if s == nil {
		return nil
	}
	d, err := time.Parse(dateLayout, *s)
	if err != nil || d.Year() < 2000 || d.Year() > 2100 {
		return commands.Invalid("dates are YYYY-MM-DD")
	}
	return nil
}

func checkOwned(ctx context.Context, tx pgx.Tx, hh uuid.UUID, table string, id *uuid.UUID, what string) error {
	if id == nil {
		return nil
	}
	ok, err := exists(ctx, tx, "SELECT 1 FROM "+table+" WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL", *id, hh)
	if err != nil {
		return err
	}
	if !ok {
		return commands.Invalid("unknown %s", what)
	}
	return nil
}

func checkSplit(sp *Split) error {
	if sp == nil {
		return nil
	}
	if sp.Parts < 1 || sp.Parts > maxParts {
		return commands.Invalid("split into 1-%d parts", maxParts)
	}
	if len(sp.Amounts) > 0 && len(sp.Amounts) != sp.Parts {
		return commands.Invalid("give one amount per part")
	}
	for i, a := range sp.Amounts {
		q, err := units.ParseQuantity(a)
		if err != nil {
			return commands.Invalid("%v", err)
		}
		sp.Amounts[i] = q
	}
	return nil
}

func (sp *Split) stored() ([]byte, error) {
	if sp == nil {
		return nil, nil
	}
	return json.Marshal(splitJSON{Parts: sp.Parts, LocationID: sp.LocationID, Amounts: sp.Amounts})
}

// validLine checks a client line and normalizes it in place.
func validLine(ctx context.Context, tx pgx.Tx, hh uuid.UUID, l *Line) error {
	l.Raw = trimTo(l.Raw, maxRaw)
	var err error
	if l.Name, err = cleanText("name", l.Name, maxName); err != nil {
		return err
	}
	if l.Raw == "" && l.Name == nil {
		return commands.Invalid("a line needs its text or a name")
	}
	if l.Qty, err = checkQty(l.Qty); err != nil {
		return err
	}
	if err := checkUnit(l.Unit); err != nil {
		return err
	}
	if l.Count != nil && (*l.Count < 1 || *l.Count > maxCount) {
		return commands.Invalid("count must be 1-%d", maxCount)
	}
	if l.PriceCents != nil && (*l.PriceCents < -1_000_000 || *l.PriceCents > 1_000_000) {
		return commands.Invalid("price out of range")
	}
	for _, c := range []struct {
		v    *string
		ok   map[string]bool
		name string
	}{{l.Kind, lineKinds, "kind"}, {l.MatchSource, matchSources, "matchSource"}, {l.AmountKind, amountKinds, "amountKind"}, {l.Level, levels, "level"}, {l.ExpiryKind, expiryKinds, "expiryKind"}, {l.State, userStates, "state"}} {
		if c.v != nil && !c.ok[*c.v] {
			return commands.Invalid("unknown %s %q", c.name, *c.v)
		}
	}
	if l.MatchConfidence != nil && (*l.MatchConfidence < 0 || *l.MatchConfidence > 1) {
		return commands.Invalid("matchConfidence is 0-1")
	}
	if err := checkDate(l.ExpiresOn); err != nil {
		return err
	}
	if l.ExpiryKind != nil && l.ExpiresOn == nil {
		return commands.Invalid("expiryKind needs expiresOn")
	}
	if err := checkSplit(l.Split); err != nil {
		return err
	}
	if l.Barcode, err = cleanText("barcode", l.Barcode, maxBarcode); err != nil {
		return err
	}
	if l.Barcode != nil { // the memory key, as barcode.Learn stores it on commit
		key, err := barcode.NormalizeKey(*l.Barcode)
		if err != nil {
			return err
		}
		l.Barcode = &key
	}
	if err := checkOwned(ctx, tx, hh, "product", l.ProductID, "product"); err != nil {
		return err
	}
	if err := checkOwned(ctx, tx, hh, "location", l.LocationID, "location"); err != nil {
		return err
	}
	if l.Split != nil {
		if err := checkOwned(ctx, tx, hh, "location", l.Split.LocationID, "location"); err != nil {
			return err
		}
	}
	if l.IngredientID != nil {
		return catalog.CheckIngredient(ctx, tx, hh, *l.IngredientID)
	}
	return nil
}

func or[T any](p *T, def T) T {
	if p == nil {
		return def
	}
	return *p
}

func insertLine(ctx context.Context, tx pgx.Tx, hh, capture uuid.UUID, n int, l Line) error {
	split, err := l.Split.stored()
	if err != nil {
		return err
	}
	state := or(l.State, StateProposed)
	if l.State == nil && l.ProductID == nil && l.Name == nil {
		state = StateNeedsYou
	}
	tag, err := tx.Exec(ctx, `INSERT INTO capture_line (id, household_id, capture_id, n, raw, name, qty, unit, count, price_cents, kind,
			product_id, ingredient_id, match_source, match_confidence, location_id, expires_on, expiry_kind, amount_kind, split, state, barcode, level)
		VALUES ($1, $2, $3, $4, $5, $6, $7::text::numeric, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text::date, $18, $19, $20, $21, $22, $23)
		ON CONFLICT (id) DO NOTHING`,
		l.ID, hh, capture, n, l.Raw, l.Name, l.Qty, l.Unit, or(l.Count, 1), l.PriceCents, or(l.Kind, "food"),
		l.ProductID, l.IngredientID, or(l.MatchSource, "none"), l.MatchConfidence, l.LocationID, l.ExpiresOn, l.ExpiryKind,
		or(l.AmountKind, "exact"), split, state, l.Barcode, l.Level)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return commands.Invalid("line id already in use")
	}
	return nil
}

// RefreshSummary recounts a capture's lines into its summary (in tx).
func RefreshSummary(ctx context.Context, tx pgx.Tx, capture uuid.UUID) error {
	return refreshSummary(ctx, tx, capture)
}

// refreshSummary recounts a capture's lines into summary, keeping the keys
// other writers own (total_cents from the receipt, gone and kept from commit
// and undo).
func refreshSummary(ctx context.Context, tx pgx.Tx, capture uuid.UUID) error {
	_, err := tx.Exec(ctx, `UPDATE capture c SET summary = c.summary || jsonb_build_object(
			'lines', s.n, 'matched', s.matched, 'needs_you', s.needs_you, 'skipped', s.skipped, 'added', s.added)
		FROM (SELECT count(*) AS n,
		             count(*) FILTER (WHERE state IN ('proposed', 'added', 'recorded') AND kind = 'food' AND (product_id IS NOT NULL OR ingredient_id IS NOT NULL)) AS matched,
		             count(*) FILTER (WHERE state = 'needs_you') AS needs_you,
		             count(*) FILTER (WHERE state = 'skipped') AS skipped,
		             count(*) FILTER (WHERE state = 'added') AS added
		      FROM capture_line WHERE capture_id = $1 AND deleted_at IS NULL) s
		WHERE c.id = $1`, capture)
	return err
}

func (s *Service) create(ctx context.Context, tx pgx.Tx, p Create) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	seen, err := exists(ctx, tx, `SELECT 1 FROM capture WHERE id = $1`, p.ID)
	if err != nil {
		return err
	}
	if seen { // a replay under a new command id
		return commands.CheckOwned(ctx, tx, "capture", p.ID, hh)
	}
	if !kinds[p.Kind] {
		return commands.Invalid("kind must be receipt, text, voice or barcode")
	}
	input, err := cleanText("inputText", p.InputText, maxInputText)
	if err != nil {
		return err
	}
	if err := checkOwned(ctx, tx, hh, "store", p.StoreID, "store"); err != nil {
		return err
	}
	if p.TripID != nil {
		if p.Kind != KindReceipt {
			return commands.Invalid("only receipts belong to a trip")
		}
		var tripStore *uuid.UUID
		err := tx.QueryRow(ctx, `SELECT store_id FROM shopping_trip WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL`,
			*p.TripID, hh).Scan(&tripStore)
		if errors.Is(err, pgx.ErrNoRows) {
			return commands.Invalid("unknown trip")
		}
		if err != nil {
			return err
		}
		if p.StoreID == nil {
			p.StoreID = tripStore
		}
	}
	refs := p.BlobRefs
	if refs == nil {
		refs = []string{}
	}
	status := StatusReview
	if p.Kind == KindReceipt {
		if len(p.Lines) > 0 {
			return commands.Invalid("a receipt is read on the server; send its photos, not lines")
		}
		if len(refs) < 1 || len(refs) > maxPhotos {
			return commands.Invalid("a receipt takes 1-%d photos", maxPhotos)
		}
		status = StatusQueued
	} else {
		if len(refs) > 0 {
			return commands.Invalid("only receipts take photos")
		}
		if len(p.Lines) < 1 || len(p.Lines) > maxLines {
			return commands.Invalid("a capture has 1-%d lines", maxLines)
		}
	}
	for _, ref := range refs {
		ok, err := media.Owned(ctx, tx, hh, ref)
		if err != nil {
			return err
		}
		if !ok {
			return commands.Invalid("unknown photo")
		}
	}
	ids := map[uuid.UUID]bool{}
	for i := range p.Lines {
		if ids[p.Lines[i].ID] {
			return commands.Invalid("duplicate line id")
		}
		ids[p.Lines[i].ID] = true
		if err := validLine(ctx, tx, hh, &p.Lines[i]); err != nil {
			return err
		}
	}
	var errJSON []byte
	if p.Kind == KindReceipt && !FlagReceipt.Get(s.d.Settings) {
		status = StatusNeedsInput
		errJSON, _ = json.Marshal(receiptOff)
	}
	var by *uuid.UUID
	if pr := identity.PrincipalFrom(ctx); pr != nil {
		by = &pr.UserID
	}
	if _, err := tx.Exec(ctx, `INSERT INTO capture (id, household_id, kind, status, blob_refs, input_text, store_id, purchased_at, error, created_by, trip_id)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
		p.ID, hh, p.Kind, status, refs, input, p.StoreID, commands.ClientTime(ctx), errJSON, by, p.TripID); err != nil {
		return err
	}
	for i, l := range p.Lines {
		if err := insertLine(ctx, tx, hh, p.ID, i+1, l); err != nil {
			return err
		}
	}
	if err := refreshSummary(ctx, tx, p.ID); err != nil {
		return err
	}
	if status == StatusQueued {
		return s.enqueue(ctx, tx, p.ID)
	}
	return nil
}

// loadOpen locks a live capture of the household that can still change.
func loadOpen(ctx context.Context, tx pgx.Tx, hh, id uuid.UUID) (status string, err error) {
	err = tx.QueryRow(ctx, `SELECT status FROM capture WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL FOR UPDATE`, id, hh).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", commands.Gone("capture no longer exists")
	}
	if err != nil {
		return "", err
	}
	switch status {
	case StatusCommitted:
		return status, commands.Invalid("these items were already added")
	case StatusCancelled:
		return status, commands.Gone("capture was cancelled")
	}
	return status, nil
}

func (s *Service) lineUpdate(ctx context.Context, tx pgx.Tx, p LineUpdate) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	var capture uuid.UUID
	var state string
	err = tx.QueryRow(ctx, `SELECT capture_id, state FROM capture_line WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL`, p.ID, hh).Scan(&capture, &state)
	if errors.Is(err, pgx.ErrNoRows) {
		return commands.Gone("line no longer exists")
	}
	if err != nil {
		return err
	}
	if _, err := loadOpen(ctx, tx, hh, capture); err != nil {
		return err
	}
	if state == StateAdded {
		return commands.Invalid("this line was already added")
	}

	var cols []string
	var args []any
	set := func(col string, v any) {
		args = append(args, v)
		cols = append(cols, fmt.Sprintf("%s = $%d", col, len(args)+1))
	}
	if p.Name.Set {
		name, err := cleanText("name", p.Name.Value, maxName)
		if err != nil {
			return err
		}
		set("name", name)
	}
	picked := false
	if p.ProductID.Set {
		if err := checkOwned(ctx, tx, hh, "product", p.ProductID.Value, "product"); err != nil {
			return err
		}
		set("product_id", p.ProductID.Value)
		picked = true
	}
	if p.IngredientID.Set {
		if p.IngredientID.Value != nil {
			if err := catalog.CheckIngredient(ctx, tx, hh, *p.IngredientID.Value); err != nil {
				return err
			}
		}
		set("ingredient_id", p.IngredientID.Value)
	}
	if picked || p.Name.Set {
		// The user named it: their pick is the match.
		set("match_source", "user")
		set("match_confidence", float32(1))
	}
	if p.Qty.Set {
		q, err := checkQty(p.Qty.Value)
		if err != nil {
			return err
		}
		set("qty", q)
		cols[len(cols)-1] = fmt.Sprintf("qty = $%d::text::numeric", len(args)+1)
	}
	if p.Unit.Set {
		if err := checkUnit(p.Unit.Value); err != nil {
			return err
		}
		set("unit", p.Unit.Value)
	}
	if p.Count.Set {
		c := or(p.Count.Value, 1)
		if c < 1 || c > maxCount {
			return commands.Invalid("count must be 1-%d", maxCount)
		}
		set("count", c)
	}
	if p.AmountKind.Set {
		if p.AmountKind.Value == nil || !amountKinds[*p.AmountKind.Value] {
			return commands.Invalid("amountKind must be exact, portions or level")
		}
		set("amount_kind", *p.AmountKind.Value)
	}
	if p.Level.Set {
		if p.Level.Value != nil && !levels[*p.Level.Value] {
			return commands.Invalid("level must be full, most, half, low or almost_out")
		}
		set("level", p.Level.Value)
	}
	if p.LocationID.Set {
		if err := checkOwned(ctx, tx, hh, "location", p.LocationID.Value, "location"); err != nil {
			return err
		}
		set("location_id", p.LocationID.Value)
	}
	if p.ExpiresOn.Set {
		if err := checkDate(p.ExpiresOn.Value); err != nil {
			return err
		}
		set("expires_on", p.ExpiresOn.Value)
		cols[len(cols)-1] = fmt.Sprintf("expires_on = $%d::text::date", len(args)+1)
		if p.ExpiresOn.Value == nil && !p.ExpiryKind.Set {
			set("expiry_kind", nil)
		}
	}
	if p.ExpiryKind.Set {
		if p.ExpiryKind.Value != nil && !expiryKinds[*p.ExpiryKind.Value] {
			return commands.Invalid("expiryKind must be use_by or best_before")
		}
		set("expiry_kind", p.ExpiryKind.Value)
	}
	if p.Split.Set {
		if p.Split.Value != nil {
			if err := checkSplit(p.Split.Value); err != nil {
				return err
			}
			if err := checkOwned(ctx, tx, hh, "location", p.Split.Value.LocationID, "location"); err != nil {
				return err
			}
		}
		raw, err := p.Split.Value.stored()
		if err != nil {
			return err
		}
		set("split", raw)
	}
	if (picked && p.ProductID.Value != nil) || (p.Name.Set && p.Name.Value != nil) ||
		(p.State.Set && p.State.Value != nil && *p.State.Value == StateProposed) {
		set("kind", "food") // named or kept by the user: it is food, whatever the reader thought
	}
	switch {
	case p.State.Set:
		if p.State.Value == nil || !userStates[*p.State.Value] {
			return commands.Invalid("state must be proposed, needs_you or skipped")
		}
		set("state", *p.State.Value)
	case (picked && p.ProductID.Value != nil || p.Name.Set && p.Name.Value != nil) && state == StateNeedsYou:
		set("state", StateProposed) // fixed: no longer needs the user
	}
	if len(cols) == 0 {
		return nil
	}
	if _, err := tx.Exec(ctx, "UPDATE capture_line SET "+strings.Join(cols, ", ")+" WHERE id = $1", append([]any{p.ID}, args...)...); err != nil {
		return err
	}
	if picked || p.IngredientID.Set || p.State.Set {
		// A receipt line that now names another product may pair with
		// another ticked item.
		if err := Reconcile(ctx, tx, hh, capture); err != nil {
			return err
		}
	}
	return refreshSummary(ctx, tx, capture)
}

func (s *Service) lineAdd(ctx context.Context, tx pgx.Tx, p LineAdd) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	seen, err := exists(ctx, tx, `SELECT 1 FROM capture_line WHERE id = $1`, p.ID)
	if err != nil {
		return err
	}
	if seen { // a replay under a new command id
		return commands.CheckOwned(ctx, tx, "capture_line", p.ID, hh)
	}
	if _, err := loadOpen(ctx, tx, hh, p.CaptureID); err != nil {
		return err
	}
	l := p.Line
	if err := validLine(ctx, tx, hh, &l); err != nil {
		return err
	}
	var n int
	if err := tx.QueryRow(ctx, `SELECT coalesce(max(n), 0) + 1 FROM capture_line WHERE capture_id = $1`, p.CaptureID).Scan(&n); err != nil {
		return err
	}
	if n > maxLines {
		return commands.Invalid("a capture has at most %d lines", maxLines)
	}
	if err := insertLine(ctx, tx, hh, p.CaptureID, n, l); err != nil {
		return err
	}
	return refreshSummary(ctx, tx, p.CaptureID)
}

func (s *Service) cancel(ctx context.Context, tx pgx.Tx, p Ref) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	status, err := loadOpen(ctx, tx, hh, p.ID)
	var rej *commands.Error
	if errors.As(err, &rej) && status == StatusCancelled {
		return nil // already cancelled on another device
	}
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE capture SET status = 'cancelled' WHERE id = $1`, p.ID)
	return err
}

// delete removes a capture that added nothing to the kitchen: anything not
// committed, committed and then undone, or a receipt saved for its prices
// alone. Other committed captures stay as the record of what was added. Deleting what is already gone is a no-op.
func (s *Service) delete(ctx context.Context, tx pgx.Tx, p Ref) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	var status string
	var undone, added bool
	err = tx.QueryRow(ctx, `SELECT status, undone_at IS NOT NULL,
			EXISTS (SELECT 1 FROM capture_line l WHERE l.capture_id = capture.id AND l.state = 'added') FROM capture
		WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL FOR UPDATE`, p.ID, hh).Scan(&status, &undone, &added)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if status == StatusCommitted && !undone && added {
		return commands.Invalid("these items were added; undo them first")
	}
	if _, err := tx.Exec(ctx, `UPDATE capture_line SET deleted_at = now() WHERE capture_id = $1 AND deleted_at IS NULL`, p.ID); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE capture SET deleted_at = now() WHERE id = $1`, p.ID)
	return err
}

// StoreSet is capture.store.set: the store the capture was bought at.
type StoreSet struct {
	ID      uuid.UUID  `json:"id"`
	StoreID *uuid.UUID `json:"storeId"`
}

func (s *Service) storeSet(ctx context.Context, tx pgx.Tx, p StoreSet) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	if _, err := loadOpen(ctx, tx, hh, p.ID); err != nil {
		return err
	}
	if err := checkOwned(ctx, tx, hh, "store", p.StoreID, "store"); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE capture SET store_id = $2 WHERE id = $1 AND store_id IS DISTINCT FROM $2`, p.ID, p.StoreID)
	return err
}
