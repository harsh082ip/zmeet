// Package store is the Postgres-backed persistence layer (user profiles).
package store

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

type User struct {
	ID        string    `json:"id"`
	GoogleSub string    `json:"-"`
	Email     string    `json:"email"`
	Name      string    `json:"name"`
	Picture   string    `json:"picture"`
	CreatedAt time.Time `json:"-"`
}

type Store struct {
	pool *pgxpool.Pool
}

const schema = `
CREATE TABLE IF NOT EXISTS users (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    google_sub  TEXT UNIQUE NOT NULL,
    email       TEXT NOT NULL DEFAULT '',
    name        TEXT NOT NULL DEFAULT '',
    picture     TEXT NOT NULL DEFAULT '',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS invite_requests (
    email       TEXT PRIMARY KEY,
    name        TEXT NOT NULL DEFAULT '',
    picture     TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'pending',
    requests    INT  NOT NULL DEFAULT 1,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);`

// New connects to Postgres and applies the schema.
func New(ctx context.Context, dsn string) (*Store, error) {
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return nil, fmt.Errorf("connect postgres: %w", err)
	}
	pingCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := pool.Ping(pingCtx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("ping postgres: %w", err)
	}
	if _, err := pool.Exec(ctx, schema); err != nil {
		pool.Close()
		return nil, fmt.Errorf("migrate: %w", err)
	}
	return &Store{pool: pool}, nil
}

func (s *Store) Close() {
	s.pool.Close()
}

// UpsertGoogleUser inserts or updates a user by their Google subject id and
// returns the stored row.
func (s *Store) UpsertGoogleUser(ctx context.Context, sub, email, name, picture string) (User, error) {
	var u User
	err := s.pool.QueryRow(ctx, `
		INSERT INTO users (google_sub, email, name, picture)
		VALUES ($1, $2, $3, $4)
		ON CONFLICT (google_sub) DO UPDATE
		    SET email = EXCLUDED.email,
		        name = EXCLUDED.name,
		        picture = EXCLUDED.picture,
		        last_login = now()
		RETURNING id, google_sub, email, name, picture, created_at`,
		sub, email, name, picture,
	).Scan(&u.ID, &u.GoogleSub, &u.Email, &u.Name, &u.Picture, &u.CreatedAt)
	return u, err
}

// RequestInvite records (or bumps) an access request for a non-member.
// Reviewed manually; the operator then adds the email to config user_emails.
func (s *Store) RequestInvite(ctx context.Context, email, name, picture string) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO invite_requests (email, name, picture)
		VALUES ($1, $2, $3)
		ON CONFLICT (email) DO UPDATE
		    SET name = EXCLUDED.name,
		        picture = EXCLUDED.picture,
		        requests = invite_requests.requests + 1,
		        updated_at = now()`,
		email, name, picture,
	)
	return err
}

// GetUser fetches a user by id.
func (s *Store) GetUser(ctx context.Context, id string) (User, error) {
	var u User
	err := s.pool.QueryRow(ctx,
		`SELECT id, google_sub, email, name, picture, created_at FROM users WHERE id = $1`, id,
	).Scan(&u.ID, &u.GoogleSub, &u.Email, &u.Name, &u.Picture, &u.CreatedAt)
	return u, err
}
