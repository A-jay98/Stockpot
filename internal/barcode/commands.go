package barcode

import (
	"context"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
)

// Link is catalog.barcode.link: the household's code now means productId.
// code is the key the client computed (gs1.ts parseCode(raw, format).key).
type Link struct {
	ID        uuid.UUID `json:"id"`
	ProductID uuid.UUID `json:"productId"`
	Code      string    `json:"code"`
}

// Unlink is catalog.barcode.unlink.
type Unlink struct {
	ID uuid.UUID `json:"id"`
}

// Register adds the barcode commands.
func Register(r *commands.Registry) {
	commands.Register(r, "catalog.barcode.link", link)
	commands.Register(r, "catalog.barcode.unlink", unlink)
}

// NormalizeKey checks a memory key: what Parse put in Code.Key (the
// client's gs1.ts computes the same). Keys are never re-parsed, because the
// scanner format that shaped them is gone: a GTIN (8 to 14 digits, padded
// to 14), a store-local key, or any other text up to 200 characters.
func NormalizeKey(code string) (string, error) {
	code = strings.TrimSpace(code)
	if rest, ok := strings.CutPrefix(code, StoreLocalPrefix); ok {
		if (len(rest) != 6 && len(rest) != 7) || !digits(rest) || rest[0] != '2' {
			return "", commands.Invalid("bad store-local code")
		}
		return code, nil
	}
	switch n := len(code); {
	case digits(code) && (n == 8 || n == 12 || n == 13 || n == 14):
		g, err := gtin14(code)
		if err != nil {
			return "", commands.Invalid("barcode: %v", err)
		}
		return g, nil
	case code == "" || utf8.RuneCountInString(code) > maxOtherKey:
		return "", commands.Invalid("barcode key must be 1 to %d characters", maxOtherKey)
	}
	return code, nil
}

func link(ctx context.Context, tx pgx.Tx, p Link) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	key, err := NormalizeKey(p.Code)
	if err != nil {
		return err
	}
	if err := checkProduct(ctx, tx, hh, p.ProductID); err != nil {
		return err
	}
	if err := commands.CheckOwned(ctx, tx, "product_barcode", p.ID, hh); err != nil {
		return err
	}
	if err := put(ctx, tx, hh, p.ID, p.ProductID, key); err != nil {
		return err
	}
	if err := vote(ctx, tx, hh, key, p.ProductID); err != nil {
		return err
	}
	return fill(ctx, tx, hh, p.ProductID, key)
}

// put links key to product under row id: other live links of the same code
// are removed (relinking moves the code), then the row is written.
func put(ctx context.Context, tx pgx.Tx, hh, id, product uuid.UUID, key string) error {
	if _, err := tx.Exec(ctx, `UPDATE product_barcode SET deleted_at = now()
		WHERE household_id = $1 AND code = $2 AND id <> $3 AND deleted_at IS NULL`, hh, key, id); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `INSERT INTO product_barcode (id, household_id, product_id, code) VALUES ($1, $2, $3, $4)
		ON CONFLICT (id) DO UPDATE SET product_id = excluded.product_id, code = excluded.code, deleted_at = NULL`,
		id, hh, product, key)
	return err
}

func checkProduct(ctx context.Context, tx pgx.Tx, hh, id uuid.UUID) error {
	var ok bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM product WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL)`,
		id, hh).Scan(&ok); err != nil {
		return err
	}
	if !ok {
		return commands.Gone("product no longer exists")
	}
	return nil
}

func unlink(ctx context.Context, tx pgx.Tx, p Unlink) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	var deleted *bool
	err = tx.QueryRow(ctx, `SELECT deleted_at IS NOT NULL FROM product_barcode WHERE id = $1 AND household_id = $2`, p.ID, hh).Scan(&deleted)
	if errors.Is(err, pgx.ErrNoRows) {
		return commands.Gone("barcode link no longer exists")
	}
	if err != nil || *deleted {
		return err
	}
	if err := unvote(ctx, tx, hh, p.ID); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE product_barcode SET deleted_at = now() WHERE id = $1`, p.ID)
	return err
}

// Learn records that key (Parse(raw, format).Key) is product, for commands
// that link as part of their own work (capture commit), and fills the
// product's empty fields from the lookup answer for that code (see fill).
// id names the link row when one is created (a derived id, so the client's
// optimistic row is the same). The caller holds the household lock.
func Learn(ctx context.Context, tx pgx.Tx, hh, id, product uuid.UUID, key string) error {
	key, err := NormalizeKey(key)
	if err != nil {
		return err
	}
	if err := remember(ctx, tx, hh, id, product, key); err != nil {
		return err
	}
	if err := vote(ctx, tx, hh, key, product); err != nil {
		return err
	}
	return fill(ctx, tx, hh, product, key)
}

// fill gives product the details it lacks from the product database's answer
// for key (a normalized key): front image (when the household holds the
// blob, granted at lookup), brand, package size and off_code. A product made
// from a scan (Quick add, the shopping list) gets its picture this way.
func fill(ctx context.Context, tx pgx.Tx, hh, product uuid.UUID, key string) error {
	if len(key) != 14 { // store-local and other keys never reach OFF
		return nil
	}
	_, err := tx.Exec(ctx, `UPDATE product p SET
			image_blob = coalesce(p.image_blob, (SELECT o.ref FROM blob_owner o WHERE o.ref = bi.image_ref AND o.household_id = $2)),
			brand = coalesce(p.brand, CASE WHEN NOT EXISTS (SELECT 1 FROM product q WHERE q.household_id = $2 AND q.id <> p.id
				AND q.deleted_at IS NULL AND lower(q.name) = lower(p.name) AND lower(coalesce(q.brand, '')) = lower(bi.brand)) THEN bi.brand END),
			package = coalesce(p.package, bi.quantity_text),
			default_qty = CASE WHEN p.default_qty IS NULL AND p.default_unit IS NULL THEN bi.qty ELSE p.default_qty END,
			default_unit = CASE WHEN p.default_qty IS NULL AND p.default_unit IS NULL AND bi.qty IS NOT NULL THEN bi.unit ELSE p.default_unit END,
			off_code = coalesce(p.off_code, bi.code)
		FROM barcode_info bi
		WHERE p.id = $1 AND p.household_id = $2 AND bi.code = $3 AND bi.status = 'found'
			AND (p.image_blob IS NULL OR p.brand IS NULL OR p.package IS NULL OR p.off_code IS NULL
				OR (p.default_qty IS NULL AND p.default_unit IS NULL AND bi.qty IS NOT NULL))`, product, hh, key)
	return err
}

// remember links key to product: the live link moves, else row id is made.
func remember(ctx context.Context, tx pgx.Tx, hh, id, product uuid.UUID, key string) error {
	var live, cur uuid.UUID
	err := tx.QueryRow(ctx, `SELECT id, product_id FROM product_barcode WHERE household_id = $1 AND code = $2 AND deleted_at IS NULL`,
		hh, key).Scan(&live, &cur)
	switch {
	case err == nil && cur == product:
		return nil
	case err == nil:
		_, err = tx.Exec(ctx, `UPDATE product_barcode SET product_id = $2 WHERE id = $1`, live, product)
		return err
	case !errors.Is(err, pgx.ErrNoRows):
		return err
	}
	if err := commands.CheckOwned(ctx, tx, "product_barcode", id, hh); err != nil {
		return err
	}
	return put(ctx, tx, hh, id, product, key)
}
