package plan

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
)

const (
	maxName     = 120
	maxKeyItems = 30
)

// KeyItemInput is one of a meal's key items in a payload.
type KeyItemInput struct {
	ID           uuid.UUID  `json:"id"`
	Name         string     `json:"name"`
	IngredientID *uuid.UUID `json:"ingredientId"`
	ProductID    *uuid.UUID `json:"productId"`
}

// keyItem is one entry of meal.key_items (snake_case jsonb).
type keyItem struct {
	ID           uuid.UUID  `json:"id"`
	Name         string     `json:"name"`
	IngredientID *uuid.UUID `json:"ingredient_id,omitempty"`
	ProductID    *uuid.UUID `json:"product_id,omitempty"`
}

// MealCreate is meal.create. The client derives ID from the name, so two
// phones that type the same meal make the same row.
type MealCreate struct {
	ID       uuid.UUID      `json:"id"`
	Name     string         `json:"name"`
	KeyItems []KeyItemInput `json:"keyItems"`
}

// MealItemAdd is meal.item.add: it adds the item, or replaces the one with
// its id.
type MealItemAdd struct {
	MealID uuid.UUID    `json:"mealId"`
	Item   KeyItemInput `json:"item"`
}

// MealItemRemove is meal.item.remove.
type MealItemRemove struct {
	MealID uuid.UUID `json:"mealId"`
	ItemID uuid.UUID `json:"itemId"`
}

// MealSetRecipe is meal.set_recipe; a null RecipeID detaches.
type MealSetRecipe struct {
	MealID   uuid.UUID  `json:"mealId"`
	RecipeID *uuid.UUID `json:"recipeId"`
}

func toKeyItem(ctx context.Context, tx pgx.Tx, hh uuid.UUID, p KeyItemInput) (keyItem, error) {
	name := strings.TrimSpace(p.Name)
	if name == "" || len([]rune(name)) > maxName {
		return keyItem{}, commands.Invalid("item name must be 1-%d characters", maxName)
	}
	// Deleted rows count: the item may have been removed on another phone.
	for _, ref := range []struct {
		id    *uuid.UUID
		query string
	}{
		{p.IngredientID, `SELECT EXISTS (SELECT 1 FROM ingredient WHERE id = $1 AND (household_id IS NULL OR household_id = $2))`},
		{p.ProductID, `SELECT EXISTS (SELECT 1 FROM product WHERE id = $1 AND household_id = $2)`},
	} {
		if ref.id == nil {
			continue
		}
		var ok bool
		if err := tx.QueryRow(ctx, ref.query, *ref.id, hh).Scan(&ok); err != nil {
			return keyItem{}, err
		}
		if !ok {
			return keyItem{}, commands.Invalid("unknown ingredient or product")
		}
	}
	return keyItem{ID: p.ID, Name: name, IngredientID: p.IngredientID, ProductID: p.ProductID}, nil
}

func capitalise(s string) string {
	r := []rune(s)
	if len(r) > 0 {
		r[0] = unicode.ToUpper(r[0])
	}
	return string(r)
}

func mealCreate(ctx context.Context, tx pgx.Tx, p MealCreate) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	name := capitalise(strings.TrimSpace(p.Name))
	if name == "" || len([]rune(name)) > maxName {
		return commands.Invalid("name must be 1-%d characters", maxName)
	}
	var exists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM meal WHERE id = $1)`, p.ID).Scan(&exists); err != nil {
		return err
	}
	if exists {
		return commands.CheckOwned(ctx, tx, "meal", p.ID, hh)
	}
	if len(p.KeyItems) > maxKeyItems {
		return commands.Invalid("at most %d key items", maxKeyItems)
	}
	items := []keyItem{}
	for _, in := range p.KeyItems {
		it, err := toKeyItem(ctx, tx, hh, in)
		if err != nil {
			return err
		}
		items = append(items, it)
	}
	raw, err := json.Marshal(items)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO meal (id, household_id, name, key_items) VALUES ($1, $2, $3, $4)`, p.ID, hh, name, raw)
	return err
}

// editItems locks a live meal and rewrites its key items.
func editItems(ctx context.Context, tx pgx.Tx, hh, meal uuid.UUID, edit func([]keyItem) ([]keyItem, error)) error {
	var raw []byte
	err := tx.QueryRow(ctx, `SELECT key_items FROM meal WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL FOR UPDATE`, meal, hh).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return commands.Gone("meal no longer exists")
	}
	if err != nil {
		return err
	}
	var items []keyItem
	if err := json.Unmarshal(raw, &items); err != nil {
		return err
	}
	if items, err = edit(items); err != nil {
		return err
	}
	if items == nil {
		items = []keyItem{}
	}
	if raw, err = json.Marshal(items); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE meal SET key_items = $2 WHERE id = $1`, meal, raw)
	return err
}

func mealItemAdd(ctx context.Context, tx pgx.Tx, p MealItemAdd) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	it, err := toKeyItem(ctx, tx, hh, p.Item)
	if err != nil {
		return err
	}
	return editItems(ctx, tx, hh, p.MealID, func(items []keyItem) ([]keyItem, error) {
		if i := slices.IndexFunc(items, func(x keyItem) bool { return x.ID == it.ID }); i >= 0 {
			items[i] = it
			return items, nil
		}
		if len(items) >= maxKeyItems {
			return nil, commands.Invalid("at most %d key items", maxKeyItems)
		}
		return append(items, it), nil
	})
}

func mealItemRemove(ctx context.Context, tx pgx.Tx, p MealItemRemove) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	return editItems(ctx, tx, hh, p.MealID, func(items []keyItem) ([]keyItem, error) {
		return slices.DeleteFunc(items, func(x keyItem) bool { return x.ID == p.ItemID }), nil
	})
}

func mealSetRecipe(ctx context.Context, tx pgx.Tx, p MealSetRecipe) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	if p.RecipeID != nil {
		if err := checkRecipe(ctx, tx, hh, *p.RecipeID, false); err != nil {
			return err
		}
	}
	tag, err := tx.Exec(ctx, `UPDATE meal SET recipe_id = $3 WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL`, p.MealID, hh, p.RecipeID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return commands.Gone("meal no longer exists")
	}
	return nil
}

// checkRecipe rejects a recipe that isn't the household's. deletedOK accepts
// one deleted since: the plan keeps the entry under its title.
func checkRecipe(ctx context.Context, tx pgx.Tx, hh, recipe uuid.UUID, deletedOK bool) error {
	var ok bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM recipe WHERE id = $1 AND household_id = $2 AND (deleted_at IS NULL OR $3))`,
		recipe, hh, deletedOK).Scan(&ok)
	if err != nil {
		return err
	}
	if !ok {
		return commands.Gone("recipe no longer exists")
	}
	return nil
}
