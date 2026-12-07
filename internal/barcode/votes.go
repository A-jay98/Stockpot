package barcode

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/identity"
)

// vote records that household hh says GTIN key is product (one vote per
// household and code; the latest link wins). Store-local and other keys
// mean nothing outside the household and aren't counted.
func vote(ctx context.Context, tx pgx.Tx, hh uuid.UUID, key string, product uuid.UUID) error {
	if len(key) != 14 || !digits(key) {
		return nil
	}
	var user *uuid.UUID
	if p := identity.PrincipalFrom(ctx); p != nil && p.UserID != uuid.Nil {
		user = &p.UserID
	}
	_, err := tx.Exec(ctx, `INSERT INTO barcode_vote (code, household_id, user_id, product_id, name, brand, ingredient_id)
		SELECT $1, $2, (SELECT u.id FROM app_user u WHERE u.id = $3), p.id, p.name, p.brand, p.ingredient_id
		FROM product p WHERE p.id = $4 AND p.household_id = $2 AND p.deleted_at IS NULL
		ON CONFLICT (code, household_id) DO UPDATE SET user_id = excluded.user_id, product_id = excluded.product_id,
			name = excluded.name, brand = excluded.brand, ingredient_id = excluded.ingredient_id, updated_at = now()`,
		key, hh, user, product)
	return err
}

// unvote takes back the household's vote for the code of link row id, when
// it still names the unlinked product.
func unvote(ctx context.Context, tx pgx.Tx, hh, id uuid.UUID) error {
	_, err := tx.Exec(ctx, `DELETE FROM barcode_vote v USING product_barcode b
		WHERE b.id = $1 AND b.household_id = $2 AND v.household_id = b.household_id AND v.code = b.code AND v.product_id = b.product_id`, id, hh)
	return err
}

// VoteAnswer is one answer households gave for a code.
type VoteAnswer struct {
	Name           string
	Brand          *string
	IngredientID   *uuid.UUID
	IngredientName *string
	Votes          int
}

// CodeVotes is the tally for one code, answers by votes (most first).
type CodeVotes struct {
	Code        string
	Households  int
	LastVotedAt time.Time
	Answers     []VoteAnswer
	// What the online lookup knows (nil: never looked up or cache gone).
	InfoStatus   *string
	InfoName     *string
	InfoProvider *string
}

// Votes lists the most recently voted codes (at most limit) with their
// tally (votes for deleted products don't count). Answers are grouped by ingredient when the product has one, else
// by product name (case folded).
func (s *Service) Votes(ctx context.Context, limit int) ([]CodeVotes, error) {
	rows, err := s.d.Pool.Query(ctx, `WITH codes AS (
			SELECT v.code, count(*) AS households, max(v.updated_at) AS last FROM barcode_vote v
			JOIN product p ON p.id = v.product_id AND p.deleted_at IS NULL
			GROUP BY v.code ORDER BY max(v.updated_at) DESC LIMIT $1
		), answers AS (
			SELECT v.code, coalesce(v.ingredient_id::text, lower(v.name)) AS answer, count(*) AS votes,
				(array_agg(v.name ORDER BY v.updated_at DESC))[1] AS name,
				(array_agg(v.brand ORDER BY v.updated_at DESC))[1] AS brand,
				(array_agg(v.ingredient_id))[1] AS ingredient_id
			FROM barcode_vote v JOIN codes c USING (code)
			JOIN product p ON p.id = v.product_id AND p.deleted_at IS NULL
			GROUP BY 1, 2
		)
		SELECT c.code, c.households, c.last, a.name, a.brand, a.ingredient_id, i.name, a.votes,
			bi.status, bi.name, bi.provider
		FROM codes c JOIN answers a USING (code)
		LEFT JOIN ingredient i ON i.id = a.ingredient_id
		LEFT JOIN barcode_info bi ON bi.code = c.code
		ORDER BY c.last DESC, c.code, a.votes DESC, a.name`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []CodeVotes
	for rows.Next() {
		var cv CodeVotes
		var a VoteAnswer
		if err := rows.Scan(&cv.Code, &cv.Households, &cv.LastVotedAt, &a.Name, &a.Brand, &a.IngredientID, &a.IngredientName, &a.Votes,
			&cv.InfoStatus, &cv.InfoName, &cv.InfoProvider); err != nil {
			return nil, err
		}
		if n := len(out); n > 0 && out[n-1].Code == cv.Code {
			out[n-1].Answers = append(out[n-1].Answers, a)
			continue
		}
		cv.Answers = []VoteAnswer{a}
		out = append(out, cv)
	}
	return out, rows.Err()
}
