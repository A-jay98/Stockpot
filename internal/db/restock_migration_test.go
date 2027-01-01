package db_test

import (
	"slices"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/db"
	"github.com/a-jay98/stockpot/internal/testdb"
)

// 00045 fixes stock bought before restocking cleared "running low".
func TestRestockMigrationFixesExistingStock(t *testing.T) {
	ctx := t.Context()
	pool := testdb.New(t)
	if _, err := pool.Exec(ctx, `
		ALTER TABLE stock_item DROP COLUMN merged_into;
		-- Later migrations run again too.
		DROP TABLE api_access, photo_cleanup_run, blob_unused;
		ALTER TABLE applied_command DROP COLUMN result;
		ALTER TABLE shopping_item DROP COLUMN added_via;
		ALTER TABLE access_log DROP COLUMN api_access_id;
		ALTER TABLE audit_event DROP COLUMN api_access_id;
		ALTER TABLE capture_line DROP COLUMN paid_cents, DROP COLUMN price_state;
		ALTER TABLE product DROP COLUMN price_apart;
		DELETE FROM goose_db_version WHERE version_id >= 45;
		INSERT INTO household (id, name) VALUES ('00000000-0000-0000-0000-0000000000aa', 'Home');
		CREATE TEMP TABLE s (product text, qty numeric, unit text, low boolean, age int, source text, expires date, opened date);
		INSERT INTO s VALUES
			('toothpaste', 1, NULL, true, 9, 'manual', NULL, NULL), ('toothpaste', 4, 'ea', false, 1, 'shopping', NULL, NULL),
			('milk', 1, 'l', true, 9, 'manual', '2027-01-01', NULL), ('milk', 2, 'l', false, 1, 'shopping', '2027-01-09', NULL),
			('soap', 1, 'ea', false, 9, 'shopping', NULL, NULL), ('soap', 3, 'ea', true, 1, 'manual', NULL, NULL),
			('rice', 1, 'kg', false, 9, 'manual', NULL, NULL), ('rice', 2, 'kg', false, 1, 'manual', NULL, NULL),
			('tea', 1, 'box', false, 9, 'shopping', NULL, '2026-12-01'), ('tea', 2, 'box', false, 1, 'shopping', NULL, NULL),
			('salt', 1, 'ea', false, 9, 'split', NULL, NULL), ('salt', 2, 'ea', false, 1, 'shopping', NULL, NULL);
		INSERT INTO product (id, household_id, name)
			SELECT gen_random_uuid(), '00000000-0000-0000-0000-0000000000aa', product FROM s GROUP BY product;
		INSERT INTO stock_item (id, household_id, product_id, quantity, unit, low, created_at, source, expires_on, opened_on)
			SELECT gen_random_uuid(), p.household_id, p.id, qty, unit, low, now() - age * interval '1 day', s.source, expires, opened
			FROM s JOIN product p ON p.name = s.product;
	`); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	rows, err := pool.Query(ctx, `SELECT p.name || ' ' || i.quantity || CASE WHEN i.low THEN ' low' ELSE '' END
		FROM stock_item i JOIN product p ON p.id = i.product_id WHERE i.deleted_at IS NULL ORDER BY 1`)
	if err != nil {
		t.Fatal(err)
	}
	got, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"milk 1", "milk 2", "rice 1", "rice 2", "salt 1", "salt 2", "soap 1", "soap 3 low", "tea 1", "tea 2", "toothpaste 5"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}
