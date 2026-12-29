package alerts

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/plan"
	"github.com/a-jay98/stockpot/internal/recipes/lines"
)

// KindPlanThaw is the kind of the thaw reminder.
const KindPlanThaw = "plan_thaw"

// thawDay reports the day whose meals a thaw reminder is about at now:
// tomorrow, from the user's digest time until midnight.
func thawDay(now time.Time, digestTime string) (day string, due bool) {
	loc := location()
	l := now.In(loc)
	h, m := hm(digestTime)
	due = !l.Before(time.Date(l.Year(), l.Month(), l.Day(), h, m, 0, 0, loc))
	return l.AddDate(0, 0, 1).Format(time.DateOnly), due
}

// thawTitle is the reminder's one line.
func thawTitle(names []string) string {
	if len(names) > 1 {
		return fmt.Sprintf("Take %d things out to thaw, for tomorrow", len(names))
	}
	r, n := utf8.DecodeRuneInString(names[0])
	return "Take the " + string(unicode.ToLower(r)) + names[0][n:] + " out to thaw, for tomorrow"
}

type thawReminder struct {
	entry       uuid.UUID
	slot, title string
	names       []string
}

type thawPayload struct {
	EntryID uuid.UUID `json:"entryId"`
	Date    string    `json:"date"`
	Names   []string  `json:"names"`
}

// remindThaw creates the thaw reminders that are due. It does not depend on
// the digest: a meal can be planned after it. The notification's dedupe key
// makes each entry and date remind a user once.
func (s *Service) remindThaw(ctx context.Context, now time.Time, rcs []recipient) error {
	if !plan.FlagMealPlanning.Get(s.d.Settings) {
		return nil
	}
	type at struct {
		household uuid.UUID
		day       string
	}
	found := map[at][]thawReminder{}
	for _, rc := range rcs {
		day, due := thawDay(now, rc.prefs.DigestTime)
		if !due || !rc.prefs.ThawAlerts {
			continue
		}
		key := at{rc.household, day}
		reminders, ok := found[key]
		if !ok {
			var err error
			if reminders, err = s.thawReminders(ctx, rc.household, day); err != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				slog.ErrorContext(ctx, "alerts: thaw check failed", "household", rc.household, "err", err)
			}
			found[key] = reminders
		}
		for _, r := range reminders {
			_, err := s.d.Pool.Exec(ctx, `
				INSERT INTO notification (user_id, household_id, kind, title, body, payload, dedupe_key, created_at)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
				ON CONFLICT (user_id, dedupe_key) DO NOTHING`,
				rc.user, rc.household, KindPlanThaw, thawTitle(r.names), r.title+", "+r.slot,
				thawPayload{EntryID: r.entry, Date: day, Names: r.names},
				"thaw:"+r.entry.String()+":"+day, now)
			if err != nil {
				return err
			}
		}
	}
	return nil
}

// thawReminders are the household's entries on day that need thawing.
func (s *Service) thawReminders(ctx context.Context, household uuid.UUID, day string) ([]thawReminder, error) {
	rows, err := s.d.Pool.Query(ctx, `
		SELECT e.id, e.slot, e.kind, coalesce(e.note_kind, ''), e.title, e.key_state,
		       EXISTS (SELECT 1 FROM cook_session c WHERE c.plan_entry_id = e.id AND c.undone_at IS NULL AND c.deleted_at IS NULL),
		       v.ingredients, coalesce(m.key_items, '[]')
		FROM plan_entry e
		LEFT JOIN meal m ON m.id = e.meal_id AND m.deleted_at IS NULL
		LEFT JOIN recipe r ON r.id = coalesce(e.recipe_id, m.recipe_id) AND r.deleted_at IS NULL
		LEFT JOIN recipe_version v ON v.id = r.current_version_id
		WHERE e.household_id = $1 AND e.date = $2::date AND e.deleted_at IS NULL
		ORDER BY e.slot, e.created_at, e.id`, household, day)
	if err != nil {
		return nil, err
	}
	type planned struct {
		id    uuid.UUID
		slot  string
		entry plan.ThawEntry
	}
	entries, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (p planned, err error) {
		var keyState map[string]string
		var version, keyItems []byte
		if err = r.Scan(&p.id, &p.slot, &p.entry.Kind, &p.entry.NoteKind, &p.entry.Title, &keyState,
			&p.entry.Cooked, &version, &keyItems); err != nil {
			return
		}
		p.entry.Date = day
		p.entry.Lines, err = thawLines(version, keyItems, keyState)
		return
	})
	if err != nil || len(entries) == 0 {
		return nil, err
	}
	k, err := s.thawKitchen(ctx, household)
	if err != nil {
		return nil, err
	}
	var out []thawReminder
	for _, p := range entries {
		if names := plan.Thaw(k, p.entry); len(names) > 0 {
			out = append(out, thawReminder{entry: p.id, slot: p.slot, title: p.entry.Title, names: names})
		}
	}
	return out, nil
}

// thawLines are a recipe's required lines, or else the meal's key items that
// are not marked to buy.
func thawLines(version, keyItems []byte, keyState map[string]string) ([]plan.ThawWant, error) {
	var out []plan.ThawWant
	if version != nil {
		var ls []lines.Line
		if err := json.Unmarshal(version, &ls); err != nil {
			return nil, err
		}
		for _, l := range ls {
			if l.Optional || l.Staple {
				continue
			}
			w := plan.ThawWant{Name: l.Name}
			if l.IngredientID != nil {
				w.IngredientID = l.IngredientID.String()
			}
			out = append(out, w)
		}
		return out, nil
	}
	var items []struct {
		ID           string `json:"id"`
		Name         string `json:"name"`
		IngredientID string `json:"ingredient_id"`
		ProductID    string `json:"product_id"`
	}
	if err := json.Unmarshal(keyItems, &items); err != nil {
		return nil, err
	}
	for _, i := range items {
		if keyState[i.ID] != "need" {
			out = append(out, plan.ThawWant{Name: i.Name, IngredientID: i.IngredientID, ProductID: i.ProductID})
		}
	}
	return out, nil
}

func (s *Service) thawKitchen(ctx context.Context, household uuid.UUID) (plan.ThawKitchen, error) {
	k := plan.ThawKitchen{
		Ingredients: map[string]plan.ThawIngredient{},
		Products:    map[string]plan.ThawProduct{},
		Categories:  map[string]string{},
	}
	each := func(query string, scan func(pgx.Rows) error) error {
		rows, err := s.d.Pool.Query(ctx, query, household)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			if err := scan(rows); err != nil {
				return err
			}
		}
		return rows.Err()
	}
	if err := each(`SELECT id::text, coalesce(parent_id::text, ''), coalesce(category_id::text, '') FROM ingredient
		WHERE deleted_at IS NULL AND (household_id = $1 OR household_id IS NULL)`, func(r pgx.Rows) error {
		var id string
		var i plan.ThawIngredient
		err := r.Scan(&id, &i.ParentID, &i.CategoryID)
		k.Ingredients[id] = i
		return err
	}); err != nil {
		return k, err
	}
	if err := each(`SELECT id::text, slug FROM category
		WHERE deleted_at IS NULL AND (household_id = $1 OR household_id IS NULL)`, func(r pgx.Rows) error {
		var id, slug string
		err := r.Scan(&id, &slug)
		k.Categories[id] = slug
		return err
	}); err != nil {
		return k, err
	}
	// Stock that is not used up, with its product.
	err := each(`SELECT p.id::text, p.name, coalesce(p.ingredient_id::text, ''), p.extra_ingredient_ids::text[],
			coalesce(p.category_id::text, ''), p.recipe_id IS NOT NULL OR p.meal_id IS NOT NULL,
			coalesce(l.kind = 'freezer', false), coalesce(s.expires_on::text, '')
		FROM stock_item s
		JOIN product p ON p.id = s.product_id AND p.deleted_at IS NULL
		LEFT JOIN location l ON l.id = s.location_id AND l.deleted_at IS NULL
		WHERE s.household_id = $1 AND s.deleted_at IS NULL
		  AND CASE s.amount_kind WHEN 'portions' THEN coalesce(s.portions, 0) > 0
		      WHEN 'exact' THEN coalesce(s.quantity, 1) > 0 ELSE true END`, func(r pgx.Rows) error {
		var p plan.ThawProduct
		var st plan.ThawStock
		var own string
		var extra []string
		err := r.Scan(&st.ProductID, &p.Name, &own, &extra, &p.CategoryID, &p.Leftover, &st.Frozen, &st.ExpiresOn)
		if own != "" {
			p.IngredientIDs = append(p.IngredientIDs, own)
		}
		p.IngredientIDs = append(p.IngredientIDs, extra...)
		k.Products[st.ProductID] = p
		k.Stock = append(k.Stock, st)
		return err
	})
	return k, err
}
