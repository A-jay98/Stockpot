package barcode

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
)

// Link is catalog.barcode.link: the household's code now means productId.
// code is the key the client computed (gs1.ts), or a raw scan; the server
// normalizes it the same way.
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

// NormalizeKey turns a scan or a key into the stored key.
func NormalizeKey(code string) (string, error) {
	code = strings.TrimSpace(code)
	if rest, ok := strings.CutPrefix(code, StoreLocalPrefix); ok {
		if (len(rest) != 6 && len(rest) != 7) || !digits(rest) || rest[0] != '2' {
			return "", commands.Invalid("bad store-local code")
		}
		return code, nil
	}
	c, err := Parse(code, "")
	if err != nil {
		return "", commands.Invalid("barcode: %v", err)
	}
	return c.Key, nil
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
	return put(ctx, tx, hh, p.ID, p.ProductID, key)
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
	_, err = tx.Exec(ctx, `UPDATE product_barcode SET deleted_at = now() WHERE id = $1`, p.ID)
	return err
}

// Learn records that a scanned code is product, for commands that link as
// part of their own work (capture commit). It is a no-op when the code
// already means that product. The caller holds the household lock.
func Learn(ctx context.Context, tx pgx.Tx, hh, product uuid.UUID, code string) error {
	key, err := NormalizeKey(code)
	if err != nil {
		return err
	}
	var id, cur uuid.UUID
	err = tx.QueryRow(ctx, `SELECT id, product_id FROM product_barcode WHERE household_id = $1 AND code = $2 AND deleted_at IS NULL`,
		hh, key).Scan(&id, &cur)
	switch {
	case err == nil && cur == product:
		return nil
	case err == nil:
		_, err = tx.Exec(ctx, `UPDATE product_barcode SET product_id = $2 WHERE id = $1`, id, product)
		return err
	case !errors.Is(err, pgx.ErrNoRows):
		return err
	}
	id, err = uuid.NewV7()
	if err != nil {
		return err
	}
	return put(ctx, tx, hh, id, product, key)
}
