package publicapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/a-jay98/stockpot/internal/capture/text"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/llm"
)

// fakeLLM answers with reply, after the checks the router makes.
type fakeLLM struct {
	reply string
	err   error
	asked []llm.Request
}

func (f *fakeLLM) Complete(_ context.Context, req llm.Request) (llm.Response, error) {
	f.asked = append(f.asked, req)
	if f.err != nil {
		return llm.Response{}, f.err
	}
	if err := req.Check(json.RawMessage(f.reply)); err != nil {
		return llm.Response{}, fmt.Errorf("%w: %w", llm.ErrBadOutput, err)
	}
	return llm.Response{JSON: json.RawMessage(f.reply)}, nil
}

// ctx is the person's, without going through HTTP.
func (h *home) ctx() context.Context {
	return identity.WithPrincipal(h.t.Context(), &identity.Principal{UserID: h.sam.ID, Status: identity.StatusActive, HouseholdID: h.sam.Household})
}

func parts(p ...string) string {
	b, _ := json.Marshal(map[string]any{"items": []any{map[string]any{"ref": "t1", "parts": p}}})
	return string(b)
}

func TestDictationWithoutCommas(t *testing.T) {
	h := newHome(t)
	ai := &fakeLLM{reply: parts("milk", "eggs")}
	h.api.LLM = ai
	h.add(`{"text": "milk"}`)
	got := h.add(`{"text": "milk eggs and bread"}`)
	equal(t, "say", got.Say, "Added eggs and bread. Milk was already on the list.")
	if len(ai.asked) != 1 {
		t.Fatalf("asked %d times, want once", len(ai.asked))
	}
	q := ai.asked[0]
	equal(t, "ask", q.Ask, "Is this one thing to buy, or several?\nMilk eggs")
	equal(t, "names", q.Names, map[string]string{"t1": "Milk eggs"})
	equal(t, "feature", q.Feature.Name, "api_split_text")
	equal(t, "priority", q.Priority, llm.Interactive)

	// The Kitchen reads text the same way; where it goes counts for each part.
	ai.reply = parts("Milk", "eggs")
	h.stock(`{"text": "milk eggs in the freezer"}`)
	for _, name := range []string{"Milk", "Eggs"} {
		if i := h.kitchenItem(name); i.Place == nil || *i.Place != PlaceFreezer {
			t.Errorf("%s is in %v, want the freezer", name, i.Place)
		}
	}
}

// Whatever goes wrong, the add works and the name stays whole.
func TestDictationKeptWhole(t *testing.T) {
	h := newHome(t)
	for name, ai := range map[string]*fakeLLM{
		"one thing":     {reply: parts("milk eggs")},
		"no provider":   {err: llm.ErrUnavailable},
		"broken":        {err: errors.New("boom")},
		"word dropped":  {reply: parts("milk")},
		"word added":    {reply: parts("milk", "eggs", "beer")},
		"word changed":  {reply: parts("milk", "egg")},
		"cut in a word": {reply: parts("mil", "k eggs")},
		"other order":   {reply: parts("eggs", "milk")},
		"empty part":    {reply: parts("milk", "", "eggs")},
		"nothing":       {reply: `{"items": []}`},
		"unknown ref":   {reply: `{"items": [{"ref": "t9", "parts": ["milk"]}]}`},
	} {
		t.Run(name, func(t *testing.T) {
			h.api.LLM = ai
			items, err := h.api.readText(h.ctx(), "milk eggs")
			if err != nil || len(items) != 1 || items[0].Name != "Milk eggs" {
				t.Errorf("read %+v, %v", items, err)
			}
			if len(ai.asked) != 1 {
				t.Errorf("asked %d times", len(ai.asked))
			}
		})
	}
}

func TestDictationNotAsked(t *testing.T) {
	h := newHome(t)
	h.product("Milk bread", "")
	ai := &fakeLLM{err: errors.New("should not be asked")}
	h.api.LLM = ai
	for _, s := range []string{
		"milk",                        // one word
		"milk, eggs",                  // commas
		"peanut butter",               // a known ingredient
		"milk bread",                  // a product of theirs
		"Milk Breads",                 // the same but for case and plural
		"2 kg milk eggs",              // an amount
		"milk eggs use by 2027-02-01", // a date
		"milk flurbs",                 // a word nobody knows
	} {
		if _, err := h.api.readText(h.ctx(), s); err != nil {
			t.Fatal(err)
		}
		if len(ai.asked) > 0 {
			t.Errorf("%q: asked %q", s, ai.asked[0].Ask)
			ai.asked = nil
		}
	}
}

// After a day's worth of questions names stay whole.
func TestDictationDailyLimit(t *testing.T) {
	h := newHome(t)
	ai := &fakeLLM{reply: parts("milk", "eggs")}
	h.api.LLM = ai
	ask := func(n int, household any, cached bool, age string) {
		h.exec(`INSERT INTO llm_log (time, feature, ask, status, problem, background, latency_ms, tokens_in, tokens_out, household_id, cached, request)
			SELECT now() - $4::interval, 'api_split_text', '', 'ok', false, false, 0, 0, 0, $2, $3, '{}' FROM generate_series(1, $1)`, n, household, cached, age)
	}
	ask(maxSplitsADay-1, h.sam.Household, false, "1 hour")
	ask(maxSplitsADay, h.sam.Household, true, "1 hour")
	ask(maxSplitsADay, h.sam.Household, false, "25 hours")
	ask(maxSplitsADay, nil, false, "1 hour")
	for _, want := range []int{2, 1} {
		items, err := h.api.readText(h.ctx(), "milk eggs")
		if err != nil || len(items) != want {
			t.Errorf("%d items, %v, want %d", len(items), err, want)
		}
		ask(1, h.sam.Household, false, "1 minute")
	}
}

// A name that stayed whole during an outage can still be split after it; one
// that a person put on the List is theirs.
func TestDictationAfterAnOutage(t *testing.T) {
	h := newHome(t)
	h.api.LLM = &fakeLLM{err: llm.ErrUnavailable}
	h.add(`{"text": "milk eggs"}`)
	h.api.LLM = &fakeLLM{reply: parts("milk", "eggs")}
	if got := h.add(`{"text": "milk eggs"}`); got.Say != "Added milk and eggs." {
		t.Errorf("after the outage: %s", got.Say)
	}
	h.exec(`UPDATE shopping_item SET added_via = NULL WHERE text = 'Milk eggs'`)
	if items, err := h.api.readText(h.ctx(), "milk eggs"); err != nil || len(items) != 1 {
		t.Errorf("their own name: %+v, %v", items, err)
	}
}

// Splitting never pushes a list over the limit, which would refuse it.
func TestDictationWithinTheLimit(t *testing.T) {
	h := newHome(t)
	h.api.LLM = &fakeLLM{reply: `{"items": [{"ref": "t1", "parts": ["milk", "eggs"]}, {"ref": "t2", "parts": ["butter", "cheese"]}]}`}
	var b strings.Builder
	b.WriteString("milk eggs, butter cheese")
	for i := range maxItems - 3 {
		fmt.Fprintf(&b, "\nthing%d", i)
	}
	items, err := h.api.readText(h.ctx(), b.String())
	if err != nil || len(items) != maxItems-1 || items[0].Name != "Milk eggs" {
		t.Errorf("%d items, %v", len(items), err)
	}
}

type slowLLM struct{}

func (slowLLM) Complete(ctx context.Context, _ llm.Request) (llm.Response, error) {
	<-ctx.Done()
	return llm.Response{}, ctx.Err()
}

func TestDictationWaitsThreeSeconds(t *testing.T) {
	h := newHome(t)
	h.api.LLM = slowLLM{}
	start := time.Now()
	rec := h.do(http.MethodPost, "/list/items", `{"text": "milk eggs"}`, "")
	if took := time.Since(start); rec.Code != http.StatusOK || took < splitWait || took > splitWait+2*time.Second {
		t.Errorf("%d %s after %s", rec.Code, rec.Body, took)
	}
	if got := h.list(""); len(got) != 1 || got[0].Name != "Milk eggs" {
		t.Errorf("list %v", lines(got))
	}
}

func TestRunOn(t *testing.T) {
	known := nameSet{}
	for _, n := range []string{"Milk", "Eggs", "Olive oil", "Oil", "Rice", "Chicken breasts"} {
		known[sameName(n)] = true
	}
	for name, want := range map[string]bool{
		"Milk eggs": true, "olive oil rice": true, "Rice chicken breast milk": true,
		"Olive oil": false, "olive rice": false, "milk chicken": false, "milk": false,
	} {
		if got := known.runOn(name); got != want {
			t.Errorf("runOn(%q) = %v", name, got)
		}
	}
	if mayRunOn(text.Item{Name: strings.Repeat("milk ", maxSplitWords+1)}) {
		t.Error("asks about a text without an end")
	}
}
