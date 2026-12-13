package recipes_test

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/recipes"
)

func TestPublicRecipes(t *testing.T) {
	e := newEnv(t)
	ctx := t.Context()
	pub := &recipes.Public{Pool: e.pool}
	author := uuid.New()
	if _, err := e.pool.Exec(ctx, `INSERT INTO app_user (id, display_name, status) VALUES ($1, 'AJ', 'active')`, author); err != nil {
		t.Fatal(err)
	}
	rid, _ := e.create(t, "Chicken curry", "For the sauce:", "2 onions", "1 tbsp cumin", "Rice:", "200 g rice")
	other := e.household(t)

	// Nobody sees it before it's published; the owner sees status.
	if list, err := pub.List(ctx, other, ""); err != nil || len(list) != 0 {
		t.Fatalf("list before publish = %v, %v", list, err)
	}
	if _, err := pub.Get(ctx, other, rid); !errors.Is(err, recipes.ErrRecipeNotFound) {
		t.Fatalf("get before publish: %v", err)
	}
	if _, err := pub.Publish(ctx, other, &author, rid); !errors.Is(err, recipes.ErrRecipeNotFound) {
		t.Fatalf("another household published it: %v", err)
	}

	st, err := pub.Publish(ctx, e.hh, &author, rid)
	if err != nil || !st.Published || st.PublishedAt == nil {
		t.Fatalf("publish = %+v, %v", st, err)
	}
	if _, err := pub.Publish(ctx, e.hh, &author, rid); err != nil {
		t.Fatalf("publish again: %v", err)
	}

	list, err := pub.List(ctx, other, "")
	if err != nil || len(list) != 1 {
		t.Fatalf("list = %v, %v", list, err)
	}
	if s := list[0]; s.ID != rid || s.Author != "AJ" || s.Mine || s.MyCopy != nil || s.Lines != 3 || s.Title != "Chicken curry" {
		t.Fatalf("summary = %+v", s)
	}
	for q, want := range map[string]int{"CURRY": 1, "chicken": 1, "dinner": 1, "pasta": 0, "%": 0} {
		if l, err := pub.List(ctx, other, q); err != nil || len(l) != want {
			t.Fatalf("list %q = %d, %v; want %d", q, len(l), err, want)
		}
	}
	if own, _ := pub.List(ctx, e.hh, ""); len(own) != 1 || !own[0].Mine {
		t.Fatalf("owner's list = %+v", own)
	}

	got, err := pub.Get(ctx, other, rid)
	if err != nil {
		t.Fatal(err)
	}
	wantLines := []string{"For the sauce:", "2 onions", "1 tbsp cumin", "Rice:", "200 g rice"}
	if b, _ := json.Marshal(got.Ingredients); string(b) != mustJSON(wantLines) {
		t.Fatalf("ingredients = %s", b)
	}
	if len(got.Steps) != 1 || got.Steps[0].Text != "Cook it." {
		t.Fatalf("steps = %+v", got.Steps)
	}

	// Another household adds a copy: an independent recipe pointing back at the source.
	copyID, copyV := uuid.New(), uuid.New()
	b, _ := json.Marshal(map[string]any{
		"id": copyID, "versionId": copyV, "title": got.Title, "ingredients": got.Ingredients,
		"steps": got.Steps, "copiedFrom": rid, "tags": got.Tags,
	})
	rs, err := e.svc.Apply(e.as(other), other, []commands.Command{{ID: uuid.New(), Type: "recipe.create", Payload: b, ClientTime: time.Now()}})
	if err != nil || rs[0].Status != commands.StatusApplied {
		t.Fatalf("copy: %+v %v", rs, err)
	}
	var from *uuid.UUID
	if err := e.pool.QueryRow(ctx, `SELECT copied_from FROM recipe WHERE id = $1`, copyID).Scan(&from); err != nil || from == nil || *from != rid {
		t.Fatalf("copied_from = %v, %v", from, err)
	}
	if v := e.version(t, copyV); len(v.Lines) != 3 || v.Lines[0].Group != "For the sauce" || v.Lines[2].Group != "Rice" {
		t.Fatalf("copy lines = %+v", v.Lines)
	}
	if l, _ := pub.List(ctx, other, ""); l[0].MyCopy == nil || *l[0].MyCopy != copyID {
		t.Fatalf("my copy = %+v", l[0])
	}
	if st, _ := pub.Status(ctx, e.hh, rid); st.Copies != 1 {
		t.Fatalf("copies = %+v", st)
	}

	// The author's edits don't touch the copy.
	e.mustDo(t, "recipe.version.create", map[string]any{
		"recipeId": rid, "versionId": uuid.New(), "origin": "manual", "title": "Chicken curry v2",
		"ingredients": []string{"1 chicken"}, "steps": []map[string]any{},
	})
	if v := e.version(t, copyV); v.Title != "Chicken curry" {
		t.Fatalf("copy changed: %+v", v)
	}
	if g, _ := pub.Get(ctx, other, rid); g.Title != "Chicken curry v2" {
		t.Fatalf("public shows %q, want the current version", g.Title)
	}

	// Unpublish: gone from the listing, the copy stays. copiedFrom is dropped once it isn't public.
	if st, err := pub.Unpublish(ctx, e.hh, rid); err != nil || st.Published {
		t.Fatalf("unpublish = %+v, %v", st, err)
	}
	if l, _ := pub.List(ctx, other, ""); len(l) != 0 {
		t.Fatalf("still listed: %+v", l)
	}
	late := uuid.New()
	b, _ = json.Marshal(map[string]any{"id": late, "versionId": uuid.New(), "title": "x", "ingredients": []string{}, "steps": []any{}, "copiedFrom": rid})
	if rs, err := e.svc.Apply(e.as(other), other, []commands.Command{{ID: uuid.New(), Type: "recipe.create", Payload: b, ClientTime: time.Now()}}); err != nil || rs[0].Status != commands.StatusApplied {
		t.Fatalf("late copy: %+v %v", rs, err)
	}
	if err := e.pool.QueryRow(ctx, `SELECT copied_from FROM recipe WHERE id = $1`, late).Scan(&from); err != nil || from != nil {
		t.Fatalf("late copied_from = %v, %v", from, err)
	}

	// Deleting a published recipe takes it out too.
	if _, err := pub.Publish(ctx, e.hh, &author, rid); err != nil {
		t.Fatal(err)
	}
	e.mustDo(t, "recipe.delete", map[string]any{"id": rid})
	if l, _ := pub.List(ctx, other, ""); len(l) != 0 {
		t.Fatalf("deleted recipe listed: %+v", l)
	}
}

func TestPublishIdeaRefused(t *testing.T) {
	e := newEnv(t)
	pub := &recipes.Public{Pool: e.pool}
	rid, _ := e.create(t, "Soup", "1 onion")
	if _, err := e.pool.Exec(t.Context(), `UPDATE recipe SET saved = false WHERE id = $1`, rid); err != nil {
		t.Fatal(err)
	}
	if _, err := pub.Publish(t.Context(), e.hh, nil, rid); !errors.Is(err, recipes.ErrNotPublishable) {
		t.Fatalf("publish idea: %v", err)
	}
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
