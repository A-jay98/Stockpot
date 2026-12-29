// Package plan is the meal plan (architecture-meal-planning): remembered
// meals, what is planned in each slot, and the household's preferences.
package plan

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
)

const (
	kindCook = "cook"
	kindNote = "note"

	noteFreezer = "freezer"

	maxTitle     = 200
	maxSpan      = 4
	maxPeople    = 12
	maxKeyStates = 100
	// dateWindow is how far from today an entry can be planned or moved.
	dateWindow = 60
	dateLayout = "2006-01-02"
)

var (
	slots         = []string{"breakfast", "lunch", "dinner"}
	leftoverSlots = []string{"lunch", "dinner"}
	noteKinds     = []string{"eating_out", "takeaway", noteFreezer, "leftovers_eaten"}
	keyStates     = []string{"have", "need"}
)

// Opt re-exports commands.Opt for payload structs.
type Opt[T any] = commands.Opt[T]

// EntryAdd is plan.entry.add.
type EntryAdd struct {
	ID           uuid.UUID  `json:"id"`
	Date         string     `json:"date"`
	Slot         string     `json:"slot"`
	Kind         string     `json:"kind"`
	Title        string     `json:"title"`
	MealID       *uuid.UUID `json:"mealId"`
	RecipeID     *uuid.UUID `json:"recipeId"`
	NoteKind     *string    `json:"noteKind"`
	StockItemID  *uuid.UUID `json:"stockItemId"`
	Span         int        `json:"span"`
	People       int        `json:"people"`
	LeftoverSlot *string    `json:"leftoverSlot"`
}

// EntryUpdate is plan.entry.update. A new MealID or RecipeID (with Title)
// swaps what is cooked.
type EntryUpdate struct {
	ID           uuid.UUID   `json:"id"`
	Span         *int        `json:"span"`
	People       *int        `json:"people"`
	LeftoverSlot Opt[string] `json:"leftoverSlot"`
	// KeyState is a merge patch: a null value clears that key item.
	KeyState map[uuid.UUID]*string `json:"keyState"`
	MealID   *uuid.UUID            `json:"mealId"`
	RecipeID *uuid.UUID            `json:"recipeId"`
	Title    *string               `json:"title"`
}

// EntryMove is plan.entry.move; SwapID's entry takes the slot left behind.
type EntryMove struct {
	ID     uuid.UUID  `json:"id"`
	Date   string     `json:"date"`
	Slot   string     `json:"slot"`
	SwapID *uuid.UUID `json:"swapId"`
}

// EntryRemove is plan.entry.remove.
type EntryRemove struct {
	ID uuid.UUID `json:"id"`
}

// PrefsSet is plan.prefs.set; absent fields stay as they are.
type PrefsSet struct {
	People     *int `json:"people"`
	DinnerSpan *int `json:"dinnerSpan"`
	// WeekdayMaxMinutes: null means any length.
	WeekdayMaxMinutes Opt[int] `json:"weekdayMaxMinutes"`
}

// Register adds the meal and plan commands to r.
func Register(r *commands.Registry) {
	commands.Register(r, "meal.create", mealCreate)
	commands.Register(r, "meal.item.add", mealItemAdd)
	commands.Register(r, "meal.item.remove", mealItemRemove)
	commands.Register(r, "meal.set_recipe", mealSetRecipe)
	commands.Register(r, "plan.entry.add", entryAdd)
	commands.Register(r, "plan.entry.update", entryUpdate)
	commands.Register(r, "plan.entry.move", entryMove)
	commands.Register(r, "plan.entry.remove", entryRemove)
	commands.Register(r, "plan.prefs.set", prefsSet)
}

func parseDate(s string) (time.Time, error) {
	d, err := time.Parse(dateLayout, s)
	if err != nil {
		return d, commands.Invalid("date is YYYY-MM-DD")
	}
	today := time.Now().UTC().Truncate(24 * time.Hour)
	// One day of slack: the client's date is local.
	if d.Before(today.AddDate(0, 0, -dateWindow-1)) || d.After(today.AddDate(0, 0, dateWindow+1)) {
		return d, commands.Invalid("date out of range")
	}
	return d, nil
}

func cleanTitle(s string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" || len([]rune(s)) > maxTitle {
		return "", commands.Invalid("title must be 1-%d characters", maxTitle)
	}
	return s, nil
}

func checkAmounts(span, people int) error {
	if span < 1 || span > maxSpan {
		return commands.Invalid("span must be 1-%d", maxSpan)
	}
	if people < 1 || people > maxPeople {
		return commands.Invalid("people must be 1-%d", maxPeople)
	}
	return nil
}

func checkMeal(ctx context.Context, tx pgx.Tx, hh, meal uuid.UUID) error {
	var ok bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM meal WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL)`, meal, hh).Scan(&ok); err != nil {
		return err
	}
	if !ok {
		return commands.Gone("meal no longer exists")
	}
	return nil
}

// validateAdd checks the fields that go with each kind, and drops the ones a
// note has no use for.
func validateAdd(p *EntryAdd) error {
	if !slices.Contains(slots, p.Slot) {
		return commands.Invalid("unknown slot")
	}
	if err := checkAmounts(p.Span, p.People); err != nil {
		return err
	}
	if p.LeftoverSlot != nil && !slices.Contains(leftoverSlots, *p.LeftoverSlot) {
		return commands.Invalid("leftovers go to lunch or dinner")
	}
	switch p.Kind {
	case kindCook:
		if (p.MealID == nil) == (p.RecipeID == nil) || p.NoteKind != nil || p.StockItemID != nil {
			return commands.Invalid("a cook entry has a meal or a recipe")
		}
	case kindNote:
		if p.MealID != nil || p.RecipeID != nil || p.NoteKind == nil || !slices.Contains(noteKinds, *p.NoteKind) {
			return commands.Invalid("a note entry has a noteKind")
		}
		if (*p.NoteKind == noteFreezer) != (p.StockItemID != nil) {
			return commands.Invalid("stockItemId goes with a freezer note")
		}
		p.Span, p.LeftoverSlot = 1, nil
	default:
		return commands.Invalid("unknown kind")
	}
	return nil
}

func entryAdd(ctx context.Context, tx pgx.Tx, p EntryAdd) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	var deleted bool
	err = tx.QueryRow(ctx, `SELECT deleted_at IS NOT NULL FROM plan_entry WHERE id = $1`, p.ID).Scan(&deleted)
	revive := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if revive {
		if err := commands.CheckOwned(ctx, tx, "plan_entry", p.ID, hh); err != nil {
			return err
		}
		if !deleted {
			return nil
		}
	}
	date, err := parseDate(p.Date)
	if err != nil {
		return err
	}
	title, err := cleanTitle(p.Title)
	if err != nil {
		return err
	}
	if err := validateAdd(&p); err != nil {
		return err
	}
	if p.MealID != nil {
		if err := checkMeal(ctx, tx, hh, *p.MealID); err != nil {
			return err
		}
	}
	if p.RecipeID != nil {
		if err := checkRecipe(ctx, tx, hh, *p.RecipeID, revive); err != nil {
			return err
		}
	}
	if p.StockItemID != nil {
		var ok bool
		// Used-up portions count: they may have been eaten on another phone.
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM stock_item WHERE id = $1 AND household_id = $2)`, *p.StockItemID, hh).Scan(&ok); err != nil {
			return err
		}
		if !ok {
			return commands.Gone("those portions no longer exist")
		}
	}
	args := []any{p.ID, hh, date, p.Slot, p.Kind, title, p.MealID, p.RecipeID, p.NoteKind, p.StockItemID, p.Span, p.LeftoverSlot, p.People}
	if revive {
		// Undo of a removal. What was tapped or declined stays unless it is
		// now something else.
		_, err = tx.Exec(ctx, `UPDATE plan_entry SET deleted_at = NULL, date = $3, slot = $4, kind = $5, title = $6,
			meal_id = $7, recipe_id = $8, note_kind = $9, stock_item_id = $10, span = $11, leftover_slot = $12, people = $13,
			key_state = CASE WHEN meal_id IS NOT DISTINCT FROM $7 AND recipe_id IS NOT DISTINCT FROM $8 THEN key_state ELSE '{}' END,
			declined_keys = CASE WHEN meal_id IS NOT DISTINCT FROM $7 AND recipe_id IS NOT DISTINCT FROM $8 THEN declined_keys ELSE '{}' END
			WHERE id = $1 AND household_id = $2`, args...)
		return err
	}
	var createdBy *uuid.UUID
	if u := identity.PrincipalFrom(ctx); u != nil {
		createdBy = &u.UserID
	}
	_, err = tx.Exec(ctx, `INSERT INTO plan_entry (id, household_id, date, slot, kind, title, meal_id, recipe_id, note_kind,
		stock_item_id, span, leftover_slot, people, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
		append(args, createdBy)...)
	return err
}

type entry struct {
	date             time.Time
	slot, kind       string
	title            string
	mealID, recipeID *uuid.UUID
	noteKind         *string
	stockItemID      *uuid.UUID
	span, people     int
	leftoverSlot     *string
	keyState         map[uuid.UUID]string
	declined         []string
}

// lockEntry reads a live entry of the household for update.
func lockEntry(ctx context.Context, tx pgx.Tx, hh, id uuid.UUID) (entry, error) {
	var e entry
	var state []byte
	err := tx.QueryRow(ctx, `SELECT date, slot, kind, title, meal_id, recipe_id, note_kind, stock_item_id, span, people,
		leftover_slot, key_state, declined_keys FROM plan_entry
		WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL FOR UPDATE`, id, hh).Scan(
		&e.date, &e.slot, &e.kind, &e.title, &e.mealID, &e.recipeID, &e.noteKind, &e.stockItemID, &e.span, &e.people,
		&e.leftoverSlot, &state, &e.declined)
	if errors.Is(err, pgx.ErrNoRows) {
		return e, commands.Gone("that is no longer planned")
	}
	if err != nil {
		return e, err
	}
	return e, json.Unmarshal(state, &e.keyState)
}

// swap puts another meal or recipe in the entry. What was tapped or declined
// goes even if it is the same one: the client can't tell when it replays.
func (e *entry) swap(ctx context.Context, tx pgx.Tx, hh uuid.UUID, p EntryUpdate) error {
	if p.MealID != nil && p.RecipeID != nil || p.Title == nil {
		return commands.Invalid("a swap is a meal or a recipe, with its title")
	}
	title, err := cleanTitle(*p.Title)
	if err != nil {
		return err
	}
	e.title = title
	if p.MealID != nil {
		if err := checkMeal(ctx, tx, hh, *p.MealID); err != nil {
			return err
		}
	} else if err := checkRecipe(ctx, tx, hh, *p.RecipeID, false); err != nil {
		return err
	}
	e.kind, e.mealID, e.recipeID = kindCook, p.MealID, p.RecipeID
	e.noteKind, e.stockItemID = nil, nil
	e.keyState, e.declined = map[uuid.UUID]string{}, []string{}
	return nil
}

func entryUpdate(ctx context.Context, tx pgx.Tx, p EntryUpdate) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	e, err := lockEntry(ctx, tx, hh, p.ID)
	if err != nil {
		return err
	}
	if p.MealID != nil || p.RecipeID != nil {
		if err := e.swap(ctx, tx, hh, p); err != nil {
			return err
		}
	} else if p.Title != nil {
		return commands.Invalid("title only changes with a swap")
	}
	if p.Span != nil {
		e.span = *p.Span
	}
	if p.People != nil {
		e.people = *p.People
	}
	if err := checkAmounts(e.span, e.people); err != nil {
		return err
	}
	if p.LeftoverSlot.Set {
		if v := p.LeftoverSlot.Value; v != nil && !slices.Contains(leftoverSlots, *v) {
			return commands.Invalid("leftovers go to lunch or dinner")
		}
		e.leftoverSlot = p.LeftoverSlot.Value
	}
	for item, v := range p.KeyState {
		switch {
		case v == nil:
			delete(e.keyState, item)
		case slices.Contains(keyStates, *v):
			e.keyState[item] = *v
		default:
			return commands.Invalid("a key item is have or need")
		}
	}
	if len(e.keyState) > maxKeyStates {
		return commands.Invalid("too many key items")
	}
	if e.kind == kindNote {
		e.span, e.leftoverSlot = 1, nil
	}
	state, err := json.Marshal(e.keyState)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE plan_entry SET kind = $2, title = $3, meal_id = $4, recipe_id = $5, note_kind = $6, stock_item_id = $7,
		span = $8, people = $9, leftover_slot = $10, key_state = $11, declined_keys = $12 WHERE id = $1`,
		p.ID, e.kind, e.title, e.mealID, e.recipeID, e.noteKind, e.stockItemID, e.span, e.people, e.leftoverSlot, state, e.declined)
	return err
}

func entryMove(ctx context.Context, tx pgx.Tx, p EntryMove) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	if !slices.Contains(slots, p.Slot) {
		return commands.Invalid("unknown slot")
	}
	date, err := parseDate(p.Date)
	if err != nil {
		return err
	}
	from, err := lockEntry(ctx, tx, hh, p.ID)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE plan_entry SET date = $2, slot = $3 WHERE id = $1`, p.ID, date, p.Slot); err != nil {
		return err
	}
	if p.SwapID == nil || *p.SwapID == p.ID {
		return nil
	}
	// A swap target that is gone changes nothing.
	_, err = tx.Exec(ctx, `UPDATE plan_entry SET date = $3, slot = $4 WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL`,
		*p.SwapID, hh, from.date, from.slot)
	return err
}

func entryRemove(ctx context.Context, tx pgx.Tx, p EntryRemove) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE plan_entry SET deleted_at = now() WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL`, p.ID, hh)
	return err
}

func prefsSet(ctx context.Context, tx pgx.Tx, p PrefsSet) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	if v := p.People; v != nil && (*v < 1 || *v > maxPeople) {
		return commands.Invalid("people must be 1-%d", maxPeople)
	}
	if v := p.DinnerSpan; v != nil && (*v < 1 || *v > maxSpan) {
		return commands.Invalid("a dinner covers 1-%d", maxSpan)
	}
	if v := p.WeekdayMaxMinutes.Value; v != nil && (*v < 5 || *v > 600) {
		return commands.Invalid("minutes must be 5-600")
	}
	if _, err := tx.Exec(ctx, `INSERT INTO plan_pref (id, household_id) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING`, hh); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE plan_pref SET people = COALESCE($2, people), dinner_span = COALESCE($3, dinner_span),
		weekday_max_minutes = CASE WHEN $4 THEN $5 ELSE weekday_max_minutes END WHERE id = $1`,
		hh, p.People, p.DinnerSpan, p.WeekdayMaxMinutes.Set, p.WeekdayMaxMinutes.Value)
	return err
}
