package bootstrap

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"ipv6ftp/internal/config"
	"ipv6ftp/internal/repository"
)

const goodKey = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=" // base64 of 32 bytes

func TestAccountSecurityDisabledReturnsUntypedNil(t *testing.T) {
	api, err := buildAccountSecurity(config.Config{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	// A typed nil pointer inside the interface would make this comparison false
	// and the handler would panic instead of answering "unavailable".
	if api != nil {
		t.Fatalf("want untyped nil interface, got %#v", api)
	}
}

func TestAccountSecurityEnabledWithValidSecrets(t *testing.T) {
	api, err := buildAccountSecurity(config.Config{RecoveryPepper: "0123456789abcdef0123", EmailPayloadKey: goodKey, EmailPayloadKeyVersion: 1}, nil)
	if err != nil || api == nil {
		t.Fatalf("%v %v", api, err)
	}
}

func TestAccountSecurityRejectsBadSecrets(t *testing.T) {
	for name, cfg := range map[string]config.Config{
		"short pepper": {RecoveryPepper: "short", EmailPayloadKey: goodKey},
		"bad base64":   {RecoveryPepper: "0123456789abcdef0123", EmailPayloadKey: "!!!"},
		"short key":    {RecoveryPepper: "0123456789abcdef0123", EmailPayloadKey: "c2hvcnQ="},
	} {
		if api, err := buildAccountSecurity(cfg, nil); err == nil || api != nil {
			t.Errorf("%s accepted", name)
		}
	}
}

func TestAccountLifecycleFollowsAccountSecurity(t *testing.T) {
	api, err := buildAccountLifecycle(config.Config{}, nil, nil)
	if err != nil || api != nil {
		t.Fatalf("expected untyped nil when account security is off, got %#v %v", api, err)
	}
	sec, err := buildAccountSecurity(config.Config{RecoveryPepper: "0123456789abcdef0123", EmailPayloadKey: goodKey, EmailPayloadKeyVersion: 1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	api, err = buildAccountLifecycle(config.Config{}, sec, nil)
	if err != nil || api == nil {
		t.Fatalf("expected a service, got %#v %v", api, err)
	}
}

func TestAuthV2DisabledWithoutNoiseKey(t *testing.T) {
	api, err := buildAuthV2(config.Config{}, nil, nil)
	if err != nil || api != nil {
		t.Fatalf("expected untyped nil, got %#v %v", api, err)
	}
}

func TestAuthV2RejectsBadKeyAndBuildsWithGoodOne(t *testing.T) {
	cfg := config.Config{RecoveryPepper: "0123456789abcdef0123", JWTSecret: "jwt-secret", NoiseKeyID: "k1"}
	for _, bad := range []string{"!!!", "c2hvcnQ="} {
		cfg.NoiseStaticKey = bad
		if api, err := buildAuthV2(cfg, nil, &repository.PgIdentityRepo{}); err == nil || api != nil {
			t.Errorf("accepted %q", bad)
		}
	}
	cfg.NoiseStaticKey = goodKey
	api, err := buildAuthV2(cfg, nil, &repository.PgIdentityRepo{})
	if err != nil || api == nil {
		t.Fatalf("good key: %v", err)
	}
	if k := api.ServerKey(false); k.KeyID != "k1" || len(k.PublicKey) == 0 {
		t.Fatalf("%+v", k)
	}
}

func TestAccountPurgerRunsOnlyWhenDeletionIsConfiguredAndActivated(t *testing.T) {
	cfg := config.Config{RecoveryPepper: "0123456789abcdef0123", EmailPayloadKey: goodKey, EmailPayloadKeyVersion: 1}
	security, err := buildAccountSecurity(cfg, nil)
	if err != nil {
		t.Fatal(err)
	}
	lifecycle, err := buildAccountLifecycle(config.Config{}, security, nil)
	if err != nil || lifecycle == nil {
		t.Fatalf("lifecycle: %v", err)
	}
	if accountPurger(cfg, lifecycle, nil) != nil {
		t.Fatal("purge ran without being activated")
	}
	cfg.AccountPurgeEnabled = true
	if accountPurger(cfg, lifecycle, nil) == nil {
		t.Fatal("activated purge did not run")
	}
	if accountPurger(cfg, nil, nil) != nil {
		t.Fatal("purge ran without account deletion configured")
	}
}

type recordingPurger struct {
	passes int
	budget time.Duration
	stop   context.CancelFunc
}

func (p *recordingPurger) PurgeExpired(ctx context.Context, limit int) (int, error) {
	p.passes++
	if deadline, ok := ctx.Deadline(); ok && limit == accountPurgeBatch {
		p.budget = time.Until(deadline)
	}
	if p.passes == 2 {
		p.stop()
	}
	return 0, errors.New("still failing")
}

func TestAccountPurgeLoopBoundsEachPassAndSurvivesFailures(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ticks := make(chan time.Time, 2)
	ticks <- time.Now()
	ticks <- time.Now()
	purger := &recordingPurger{stop: cancel}
	runAccountPurge(ctx, ticks, purger, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if purger.passes != 2 || purger.budget <= 0 || purger.budget > accountPurgeBudget || accountPurgeBudget >= time.Minute {
		t.Fatalf("passes %d, budget %v", purger.passes, purger.budget)
	}
}
