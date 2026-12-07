package inventory_test

import (
	"testing"

	"github.com/google/uuid"
)

func TestNoExpiryItems(t *testing.T) {
	e := newEnv(t)
	// Detergent doesn't expire: moving it to the freezer or opening it changes nothing.
	soap := uuid.New()
	e.ok(t, "inventory.stock.add", map[string]any{
		"id": soap, "newProduct": map[string]any{"id": uuid.New(), "name": "Tide", "ingredientId": e.ingredient(t, "laundry-detergent")},
		"locationId": e.loc["pantry"], "amountKind": "exact", "quantity": "1", "unit": "ea", "source": "manual", "on": today(),
	})
	check := func(when string) {
		t.Helper()
		if s := e.stock(t, soap); s.Expires != nil || s.ExpiryKind == nil || *s.ExpiryKind != "none" {
			t.Fatalf("%s: expires %v kind %v", when, s.Expires, s.ExpiryKind)
		}
	}
	check("added")
	e.ok(t, "inventory.stock.open", map[string]any{"id": soap, "on": today()})
	if s := e.stock(t, soap); s.OpenedOn == nil {
		t.Fatal("open didn't set opened_on")
	}
	check("opened")
	e.ok(t, "inventory.stock.move", map[string]any{"id": soap, "locationId": e.loc["freezer"], "on": today()})
	check("moved to the freezer")

	// Saying a mandarin doesn't expire sticks to the item and teaches the product.
	item, product := e.addMandarins(t, "fridge", nil)
	e.ok(t, "inventory.stock.update", map[string]any{"id": item, "expiryKind": "none"})
	if s := e.stock(t, item); s.Expires != nil || *s.ExpiryKind != "none" {
		t.Fatalf("after update: %v %v", s.Expires, s.ExpiryKind)
	}
	more := uuid.New()
	e.ok(t, "inventory.stock.add", map[string]any{"id": more, "productId": product, "locationId": e.loc["fridge"], "amountKind": "exact", "quantity": "1", "unit": "lb", "source": "manual", "on": today()})
	if s := e.stock(t, more); s.Expires != nil || *s.ExpiryKind != "none" {
		t.Fatalf("the product didn't learn: %v %v", s.Expires, s.ExpiryKind)
	}
	// A date given later means it does expire after all.
	e.ok(t, "inventory.stock.update", map[string]any{"id": more, "expiresOn": plus(5)})
	if s := e.stock(t, more); *s.Expires != plus(5) || *s.ExpiryKind != "best_before" {
		t.Fatalf("after a date: %v %v", s.Expires, s.ExpiryKind)
	}
	again := uuid.New()
	e.ok(t, "inventory.stock.add", map[string]any{"id": again, "productId": product, "locationId": e.loc["fridge"], "amountKind": "exact", "quantity": "1", "unit": "lb", "source": "manual", "on": today()})
	if s := e.stock(t, again); s.Expires == nil || *s.ExpiryKind != "estimated" {
		t.Fatalf("product still thinks it keeps: %v %v", s.Expires, s.ExpiryKind)
	}
	// Switching "doesn't expire" off without a date: it does expire, estimate it.
	e.ok(t, "inventory.stock.update", map[string]any{"id": again, "expiryKind": "none"})
	e.ok(t, "inventory.stock.update", map[string]any{"id": again, "expiresOn": nil})
	fourth := uuid.New()
	e.ok(t, "inventory.stock.add", map[string]any{"id": fourth, "productId": product, "locationId": e.loc["fridge"], "amountKind": "exact", "quantity": "1", "unit": "lb", "source": "manual", "on": today()})
	if s := e.stock(t, fourth); s.Expires == nil || *s.ExpiryKind != "estimated" {
		t.Fatalf("clearing no-expiry didn't unlearn: %v %v", s.Expires, s.ExpiryKind)
	}
	tide2 := uuid.New()
	e.ok(t, "inventory.stock.add", map[string]any{
		"id": tide2, "newProduct": map[string]any{"id": uuid.New(), "name": "Gain", "ingredientId": e.ingredient(t, "laundry-detergent")},
		"locationId": e.loc["pantry"], "amountKind": "exact", "quantity": "1", "unit": "ea", "source": "manual", "on": today(), "expiryKind": "estimated",
	})
	if s := e.stock(t, tide2); s.ExpiryKind != nil && *s.ExpiryKind == "none" {
		t.Fatal("expiryKind estimated still stored none")
	}
	e.rejected(t, "inventory.stock.add", map[string]any{"id": uuid.New(), "productId": product, "locationId": e.loc["fridge"], "amountKind": "exact", "quantity": "1", "unit": "lb", "source": "manual", "expiresOn": plus(1), "expiryKind": "none"}, "invalid")
}
