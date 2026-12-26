//go:build integration

package accountsec

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	appErrors "ipv6ftp/internal/errors"
	"ipv6ftp/internal/repository"
	"ipv6ftp/internal/service"
	"ipv6ftp/internal/testutil"
	"ipv6ftp/internal/transport/http/contracts"
)

func TestPostgresUsernameAvailabilityAndRegistrationRace(t *testing.T) {
	if os.Getenv("IPV6FTP_ISOLATED_TEST_DATABASE_URL") == "" {
		t.Skip("requires an explicitly configured isolated PostgreSQL target")
	}
	dsn := testutil.RequirePostgresDSN(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal("could not initialize test database pool")
	}
	t.Cleanup(pool.Close)

	repo := New(pool)
	serverKey, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth, err := service.NewAuthV2Service(repo, &repository.PgIdentityRepo{Pool: pool}, service.AuthV2Config{
		Pepper: []byte("integration-test-pepper"), JWTSecret: []byte("integration-test-jwt-secret"), ServerKey: serverKey, KeyID: "integration-test",
	})
	if err != nil {
		t.Fatal(err)
	}
	lifecycle, err := service.NewAccountLifecycleService(repo, integrationFreshAuth{}, true)
	if err != nil {
		t.Fatal(err)
	}
	var suffix [8]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		t.Fatal(err)
	}
	username := fmt.Sprintf("u1_claim_%x", suffix)
	reserved := fmt.Sprintf("u1_retired_%x", suffix)
	createdPrincipals := make([]string, 0, 1)
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		for _, principal := range createdPrincipals {
			if _, err := pool.Exec(cleanup, "DELETE FROM iam.principals WHERE id = $1::uuid", principal); err != nil {
				t.Errorf("test account cleanup failed: %v", err)
			}
		}
		if _, err := pool.Exec(cleanup, "DELETE FROM iam.username_reservations WHERE canonical = $1 AND kind = 'retired'", reserved); err != nil {
			t.Errorf("test reservation cleanup failed: %v", err)
		}
	})

	if available, err := lifecycle.UsernameAvailable(ctx, username); err != nil || !available {
		t.Fatalf("new username should be available: %v %v", available, err)
	}
	first, err := auth.BeginRegistered(ctx, username, "correct horse battery staple")
	if err != nil || first.SetupGrant == "" {
		t.Fatalf("initial registered begin failed: %v", err)
	}
	principal, _, _, err := repo.FindEnrollmentLogin(ctx, username)
	if err != nil {
		t.Fatal(err)
	}
	createdPrincipals = append(createdPrincipals, principal)

	if available, err := lifecycle.UsernameAvailable(ctx, strings.ToUpper(username)); err != nil || available {
		t.Fatalf("current username should be unavailable after claim: %v %v", available, err)
	}
	resumed, err := auth.ResumeSetup(ctx, username, "correct horse battery staple")
	if err != nil || resumed.SetupGrant == "" {
		t.Fatalf("registered setup did not resume: %v", err)
	}
	if _, err := auth.BeginRegistered(ctx, username, "correct horse battery staple"); err == nil {
		t.Fatal("authoritative registered begin accepted a name claimed after availability check")
	} else {
		var appErr *appErrors.AppError
		if !errors.As(err, &appErr) || appErr.Code != contracts.CodeConflict {
			t.Fatalf("duplicate registered begin did not return conflict: %v", err)
		}
	}

	if _, err := pool.Exec(ctx, "INSERT INTO iam.username_reservations(canonical, kind) VALUES ($1, 'retired')", reserved); err != nil {
		t.Fatal(err)
	}
	if available, err := lifecycle.UsernameAvailable(ctx, reserved); err != nil || available {
		t.Fatalf("retired username should be unavailable: %v %v", available, err)
	}
	if _, err := auth.BeginRegistered(ctx, reserved, "correct horse battery staple"); err == nil {
		t.Fatal("authoritative registered begin accepted a retired username")
	}
}
