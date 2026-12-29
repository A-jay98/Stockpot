package plan

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"
)

func TestThawSharedFixture(t *testing.T) {
	raw, err := os.ReadFile("testdata/thaw.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Ingredients []struct{ ID, Parent, Category string }
		Cases       []struct {
			Name  string
			Entry struct {
				Kind, Date, NoteKind string
				Light, Cooked        bool
			}
			Lines []struct {
				Name, Ingredient, State string
				Optional, Staple        bool
			}
			Stock []struct {
				Name, Ingredient, ExpiresOn string
				Freezer, Empty, Leftover    bool
			}
			Want bool
		}
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			k := ThawKitchen{Ingredients: map[string]ThawIngredient{}, Products: map[string]ThawProduct{}, Categories: map[string]string{}}
			for _, i := range f.Ingredients {
				k.Ingredients[i.ID] = ThawIngredient{ParentID: i.Parent, CategoryID: i.Category}
				k.Categories[i.Category] = i.Category
			}
			for n, s := range c.Stock {
				id := fmt.Sprint(n)
				k.Products[id] = ThawProduct{Name: s.Name, IngredientID: s.Ingredient, Leftover: s.Leftover}
				if !s.Empty {
					k.Stock = append(k.Stock, ThawStock{ProductID: id, Frozen: s.Freezer, ExpiresOn: s.ExpiresOn})
				}
			}
			e := ThawEntry{Kind: c.Entry.Kind, NoteKind: c.Entry.NoteKind, Date: c.Entry.Date, Cooked: c.Entry.Cooked, Title: "Chili"}
			for _, l := range c.Lines {
				// What the loader leaves out before asking the rule.
				if (!c.Entry.Light && (l.Optional || l.Staple)) || (c.Entry.Light && l.State == "need") {
					continue
				}
				e.Lines = append(e.Lines, ThawWant{Name: l.Name, IngredientID: l.Ingredient})
			}
			if got := Thaw(k, e); (len(got) > 0) != c.Want {
				t.Fatalf("Thaw = %v, want %v", got, c.Want)
			}
		})
	}
}
