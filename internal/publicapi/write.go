package publicapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/access"
	"github.com/a-jay98/stockpot/internal/capture/text"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/shopping"
	"github.com/a-jay98/stockpot/internal/units"
)

// Codes of refusals that only this API has (see problem.go for the answers).
const (
	codeNothingToAdd = "nothing_to_add"
	codeTooMuch      = "payload_too_large"
	codeUnknownStore = "unknown_store"
	codeNoPlace      = "no_place"
	codeNoList       = "no_list"
	codeAlreadyUsed  = "already_used"
)

// maxItems is how many items one request may add.
const maxItems = 50

// payload is a command's payload. A map, not the command's struct: an absent
// field means "leave it", and the structs would send it as null ("clear it").
type payload = map[string]any

func refused(code, format string, a ...any) error {
	return &commands.Error{Code: code, Detail: fmt.Sprintf(format, a...)}
}

// do runs fn as one write of typ, all or nothing. key is the caller's
// Idempotency-Key ("" for none): the same key from the same app or key gets
// the first answer again, and is commands.ErrReused when request differs.
// request is also what the audit event shows. names are the items it may
// have to create products for.
func do[T any](ctx context.Context, s *Service, key, typ string, request any, names []string, fn func(ctx context.Context, tx pgx.Tx, w writer) (T, error)) (T, error) {
	var out T
	g := access.GrantFrom(ctx)
	if g == nil {
		return out, identity.ErrUnauthenticated
	}
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return out, err
	}
	raw, err := json.Marshal(request)
	if err != nil {
		return out, err
	}
	if nul.Match(raw) { // Postgres can't store it
		return out, commands.Invalid("a text has a character that can't be saved")
	}
	done, err := s.turn(ctx, hh)
	if err != nil {
		return out, err
	}
	defer done()
	known, err := s.resolveNames(ctx, hh, names)
	if err != nil {
		return out, err
	}
	w := writer{s, hh, known}
	hash := sha256.Sum256(append([]byte(typ+"\n"), raw...))
	a := commands.Action{ID: uuid.New(), Type: typ, Request: hex.EncodeToString(hash[:]), Audit: request}
	if key != "" {
		a.ID = uuid.NewSHA1(g.ID, []byte(key))
	}
	res, err := s.Commands.Do(ctx, a, func(ctx context.Context, tx pgx.Tx) (any, error) { return fn(ctx, tx, w) })
	if err != nil {
		return out, err
	}
	if res.Problem != nil {
		return out, res.Problem
	}
	return out, json.Unmarshal(res.Value, &out)
}

// nul finds an escaped NUL in JSON.
var nul = regexp.MustCompile(`(^|[^\\])(\\\\)*\\u0000`)

// writer is what a write works with, besides its transaction.
type writer struct {
	*Service
	household uuid.UUID
	names     resolved
}

// turn waits until no other write through this API is busy for the
// household. They would wait for its lock anyway, but each with a database
// connection in hand, which the whole server shares.
func (s *Service) turn(ctx context.Context, hh uuid.UUID) (done func(), err error) {
	slot, _ := s.writing.LoadOrStore(hh, make(chan struct{}, 1))
	busy := slot.(chan struct{})
	select {
	case busy <- struct{}{}:
		return func() { <-busy }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// nothing is the result of a write with no answer.
type nothing struct{}

// today is the household's date.
func today() string { return time.Now().In(shopping.HouseholdZone).Format(time.DateOnly) }

// readText reads the items of a typed or dictated list. Names of ingredients
// with "and" in them stay one item, and names run together in dictation are
// cut (see split.go).
func (s *Service) readText(ctx context.Context, list string) ([]text.Item, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := s.Pool.Query(ctx, `SELECT DISTINCT n FROM ingredient i, unnest(ARRAY[i.name, coalesce(i.plural, '')] || i.aliases) n
		WHERE i.deleted_at IS NULL AND (i.household_id = $1 OR i.household_id IS NULL) AND n ILIKE '% and %'`, hh)
	if err != nil {
		return nil, err
	}
	pairs, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	var out []text.Item
	for _, i := range text.Parse(list, today(), append(pairs, text.KnownPairs...)) {
		if i.Name != "" {
			out = append(out, i)
		}
	}
	return s.splitRunOns(ctx, hh, out), nil
}

// itemsOf checks the two ways to add: text or items, not both. It returns
// items, or what read makes of each item in the text.
func itemsOf[T any](ctx context.Context, s *Service, list *string, items []T, read func(text.Item) T) ([]T, error) {
	if (list == nil) == (len(items) == 0) {
		return nil, commands.Invalid("send either text or items")
	}
	if list != nil {
		found, err := s.readText(ctx, *list)
		if err != nil {
			return nil, err
		}
		for _, i := range found {
			items = append(items, read(i))
		}
	}
	if len(items) == 0 {
		return nil, refused(codeNothingToAdd, "there is no item in the text")
	}
	if len(items) > maxItems {
		return nil, refused(codeTooMuch, "at most %d items at once", maxItems)
	}
	return items, nil
}

// readAmount is the amount said in the text; one that can't be stored is left out.
func readAmount(i text.Item) (amount, unit string) {
	q, err := units.ParseQuantity(i.Total())
	if err != nil || zero(q) {
		return "", ""
	}
	return q, i.Unit
}

func zero(amount string) bool { return strings.Trim(amount, "0.") == "" }

// cleanName checks the name of an item.
func cleanName(name string) (string, error) {
	name = strings.Join(strings.Fields(name), " ")
	if name == "" {
		return "", commands.Invalid("every item needs a name")
	}
	if len([]rune(name)) > 200 {
		return "", commands.Invalid("a name has at most 200 characters")
	}
	return name, nil
}

// unitCode reads a unit sent as a code or a word ("litres"); "" stays "".
func unitCode(s string) (string, error) {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" || units.Valid(s) {
		return s, nil
	}
	if u := text.Unit(s); u != "" {
		return u, nil
	}
	return "", commands.Invalid("unknown unit %q", s)
}

// orNull is the value of a nullable payload field where "" clears it.
func orNull(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// one reads a single row's values, and reports false when there is none.
func one(row pgx.Row, into ...any) (bool, error) {
	err := row.Scan(into...)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}
