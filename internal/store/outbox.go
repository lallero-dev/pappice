package store

import (
	"cmp"
	"database/sql"
	"slices"
	"time"
)

const dueNotificationsSQL = `
	WHERE (status = 'pending' AND next_attempt_at <= ?)
	   OR (status = 'sending' AND locked_until <= ?)
	ORDER BY created_at, id
	LIMIT ?`

// Claim a batch in one UPDATE, rolling back the lease if a row cannot be read.
func claimNotifications[T any](db *sql.DB, limit int, leaseFor time.Duration, query string,
	scan func(scanner) (T, error), order func(T) (time.Time, int64),
) ([]T, error) {
	if limit < 1 || limit > 50 {
		limit = 10
	}
	if leaseFor <= 0 {
		leaseFor = time.Minute
	}
	tx, err := db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	now := time.Now().UTC()
	rows, err := tx.Query(query, formatTime(now.Add(leaseFor)), formatTime(now), formatTime(now), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	batch := make([]T, 0)
	for rows.Next() {
		n, err := scan(rows)
		if err != nil {
			return nil, err
		}
		batch = append(batch, n)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	// SQLite does not guarantee that RETURNING follows the subquery's order.
	slices.SortFunc(batch, func(a, b T) int {
		at, aID := order(a)
		bt, bID := order(b)
		return cmp.Or(at.Compare(bt), cmp.Compare(aID, bID))
	})
	return batch, nil
}
