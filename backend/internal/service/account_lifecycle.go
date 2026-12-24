package service

import (
	"context"
	"errors"
	"sync"
	"time"

	"ipv6ftp/internal/accountpolicy"
	"ipv6ftp/internal/transport/http/contracts"
)

// Lifecycle repository errors.
var (
	ErrUsernameTaken      = errors.New("username unavailable")
	ErrUsernameUnchanged  = errors.New("username unchanged")
	ErrPendingDeletion    = errors.New("account is pending deletion")
	ErrNotPendingDeletion = errors.New("account is not pending deletion")
	ErrDeletionExpired    = errors.New("deletion deadline passed")
)

type AccountProfile struct {
	Username          string
	Revision          int64
	RecoveryAcked     bool
	Activated         bool // iam.accounts.activated_at, the same marker bootstrap uses
	UsernameChangedAt *time.Time
	DeletionDeadline  *time.Time
}

type SessionInfo struct {
	SessionID string
	DeviceID  string
	IssuedAt  time.Time
	ExpiresAt time.Time
	RevokedAt *time.Time
}

// AccountLifecycleRepo is the persistence boundary for profile/session/deletion flows.
// Implementations make each mutating method atomic and lock the account row, so a
// rename, deletion request and cancellation cannot interleave.
type AccountLifecycleRepo interface {
	GetProfile(ctx context.Context, principalID string) (AccountProfile, error)
	// UsernameAvailable is false for current, former (any owner) and retired names.
	UsernameAvailable(ctx context.Context, canonical string) (bool, error)
	// ChangeUsername reserves the old name to the owner, applies the new one and stamps the
	// change time. Under the same account lock it requires the calling session to still be
	// live and the credential version to match the fresh-auth grant. It returns
	// accountpolicy.ErrUsernameCooldown, ErrUsernameTaken, ErrUsernameUnchanged,
	// ErrPendingDeletion, ErrStaleCredential or ErrSessionNotActive without modifying anything.
	ChangeUsername(ctx context.Context, principalID, sessionID, newCanonical string, credentialVersion int, now time.Time) error
	// RequestDeletion starts the deletion window and revokes every session. Under the account lock it
	// requires the calling session to still be live and the credential version to match the fresh-auth
	// grant (ErrSessionNotActive / ErrStaleCredential otherwise). An existing deadline is never moved.
	// The deadline is taken from the database clock after the lock.
	RequestDeletion(ctx context.Context, principalID, sessionID string, credentialVersion int) (time.Time, error)
	// CancelDeletion applies only while the credential version still matches the one the password was
	// verified against (ErrStaleCredential) and the database clock, read after the account lock, is
	// before the deadline. It returns ErrNotPendingDeletion or ErrDeletionExpired when it cannot win.
	CancelDeletion(ctx context.Context, principalID string, credentialVersion int) error
	// FindAccountForLogin returns the account id, password hash and credential version for a current username.
	FindAccountForLogin(ctx context.Context, username string) (principalID, passwordHash string, credentialVersion int, err error)
	// DeletionDeadline returns the pending deadline, or nil for an active account. It reads only while
	// the credential version still matches the verified one (ErrStaleCredential otherwise), so a
	// superseded password learns nothing about later state.
	DeletionDeadline(ctx context.Context, principalID string, credentialVersion int) (*time.Time, error)

	ListSessions(ctx context.Context, principalID string, limit int) ([]SessionInfo, error)
	// RevokeSession reports false when the session does not exist or belongs to someone else.
	RevokeSession(ctx context.Context, principalID, sessionID string) (bool, error)
	// RevokeAllSessions revokes every session of the principal. Under the account lock it first
	// rechecks that the calling session is unrevoked, unexpired and belongs to the principal; if not it
	// returns ErrSessionNotActive and revokes nothing, so stale authorization cannot sweep away a
	// replacement session created by a newer sign-in.
	RevokeAllSessions(ctx context.Context, principalID, callerSessionID string) error
}

// FreshAuthChecker is satisfied by AccountSecurityService.
type FreshAuthChecker interface {
	RequireFreshAuth(ctx context.Context, principalID, grant, operation string) error
	// FreshAuthVersion also returns the credential version the grant was issued against.
	FreshAuthVersion(ctx context.Context, principalID, grant, operation string) (int, error)
}

type AccountLifecycleService struct {
	repo  AccountLifecycleRepo
	fresh FreshAuthChecker
	now   func() time.Time
	// acceptDeletions is true only while expired accounts are purged, so a request is never
	// accepted with a promise the server is not keeping.
	acceptDeletions bool
}

func NewAccountLifecycleService(repo AccountLifecycleRepo, fresh FreshAuthChecker, acceptDeletions bool) (*AccountLifecycleService, error) {
	if repo == nil || fresh == nil {
		return nil, errors.New("account lifecycle needs a repository and a fresh-auth checker")
	}
	return &AccountLifecycleService{repo: repo, fresh: fresh, now: time.Now, acceptDeletions: acceptDeletions}, nil
}

var (
	dummyOnce sync.Once
	dummyHash string
)

// dummyPasswordHash is a valid hash of a throwaway password, used to equalise timing.
func dummyPasswordHash() string {
	dummyOnce.Do(func() { dummyHash, _ = hashPasswordCredential("timing-equaliser-not-a-credential") })
	return dummyHash
}

func lifecycleUnavailable() error {
	return apiErr(contracts.CodeUnavailable, "Temporarily unavailable")
}

func accountState(p AccountProfile) string {
	return accountStateFor(p.DeletionDeadline != nil, p.Activated)
}

func rfc3339(t time.Time) string { return t.UTC().Format(time.RFC3339) }

func (s *AccountLifecycleService) Profile(ctx context.Context, principalID string) (contracts.ProfileResponse, error) {
	p, err := s.repo.GetProfile(ctx, principalID)
	if errors.Is(err, ErrAccountNotFound) {
		return contracts.ProfileResponse{}, apiErr(contracts.CodeSessionInvalid, "Sign in required")
	}
	if err != nil {
		return contracts.ProfileResponse{}, lifecycleUnavailable()
	}
	out := contracts.ProfileResponse{Username: p.Username, Revision: p.Revision, AccountState: accountState(p), RecoveryAcknowledged: p.RecoveryAcked}
	if p.UsernameChangedAt != nil {
		next := rfc3339(p.UsernameChangedAt.Add(accountpolicy.UsernameChangeGap))
		out.NextUsernameChangeAt = &next
	}
	return out, nil
}

// UsernameAvailable is a bounded public surface. Invalid names are a validation error, never
// "available"; reservations are indistinguishable from taken names; repository failures are
// service failures, not availability results.
func (s *AccountLifecycleService) UsernameAvailable(ctx context.Context, username string) (bool, error) {
	canon, err := accountpolicy.ValidateNewUsername(username)
	if err != nil {
		return false, apiErr(contracts.CodeValidationFailed, "Invalid username")
	}
	ok, err := s.repo.UsernameAvailable(ctx, canon)
	if err != nil {
		return false, lifecycleUnavailable()
	}
	return ok, nil
}

func (s *AccountLifecycleService) ChangeUsername(ctx context.Context, principalID, sessionID, grant, username string) error {
	canon, err := accountpolicy.ValidateNewUsername(username)
	if err != nil {
		return apiErr(contracts.CodeValidationFailed, "Invalid username")
	}
	version, err := s.fresh.FreshAuthVersion(ctx, principalID, grant, "username_change")
	if err != nil {
		return err
	}
	err = s.repo.ChangeUsername(ctx, principalID, sessionID, canon, version, s.now())
	switch {
	case err == nil:
		return nil
	case errors.Is(err, accountpolicy.ErrUsernameCooldown):
		return apiErr(contracts.CodeRateLimited, "Username was changed too recently")
	case errors.Is(err, ErrUsernameTaken):
		return apiErr(contracts.CodeConflict, "Username unavailable")
	case errors.Is(err, ErrUsernameUnchanged):
		return apiErr(contracts.CodeValidationFailed, "That is already your username")
	case errors.Is(err, ErrPendingDeletion):
		return apiErr(contracts.CodeForbidden, "Account is pending deletion")
	case errors.Is(err, ErrStaleCredential):
		return apiErr(contracts.CodeForbidden, "Fresh authentication required")
	case errors.Is(err, ErrAccountNotFound), errors.Is(err, ErrSessionNotActive):
		return apiErr(contracts.CodeSessionInvalid, "Sign in required")
	}
	return lifecycleUnavailable()
}

func (s *AccountLifecycleService) RequestDeletion(ctx context.Context, principalID, sessionID, grant string) (time.Time, error) {
	// Conflict, not unavailable: clients treat it as a definite refusal and keep the session.
	if !s.acceptDeletions {
		return time.Time{}, apiErr(contracts.CodeConflict, "Account deletion is not available")
	}
	version, err := s.fresh.FreshAuthVersion(ctx, principalID, grant, "delete_account")
	if err != nil {
		return time.Time{}, err
	}
	deadline, err := s.repo.RequestDeletion(ctx, principalID, sessionID, version)
	switch {
	case err == nil:
		return deadline, nil
	case errors.Is(err, ErrStaleCredential):
		return time.Time{}, apiErr(contracts.CodeForbidden, "Fresh authentication required")
	case errors.Is(err, ErrAccountNotFound), errors.Is(err, ErrSessionNotActive):
		return time.Time{}, apiErr(contracts.CodeSessionInvalid, "Sign in required")
	}
	return time.Time{}, lifecycleUnavailable()
}

// CancelDeletion needs no session (they were revoked). It proves the password directly and
// answers every non-success identically so it cannot be used to probe accounts. It restores
// the account only; the caller must sign in again to obtain new authorization.
func (s *AccountLifecycleService) CancelDeletion(ctx context.Context, username, password string) error {
	denied := apiErr(contracts.CodeForbidden, "Could not cancel deletion")
	pid, hash, version, err := s.repo.FindAccountForLogin(ctx, username)
	if err != nil {
		if errors.Is(err, ErrAccountNotFound) {
			// Burn comparable work so timing does not reveal whether the account exists.
			checkPasswordCredential(dummyPasswordHash(), password)
			return denied
		}
		return lifecycleUnavailable()
	}
	if !checkPasswordCredential(hash, password) {
		return denied
	}
	err = s.repo.CancelDeletion(ctx, pid, version)
	switch {
	case err == nil:
		return nil
	case errors.Is(err, ErrNotPendingDeletion), errors.Is(err, ErrDeletionExpired), errors.Is(err, ErrStaleCredential), errors.Is(err, ErrAccountNotFound):
		return denied
	}
	return lifecycleUnavailable()
}

// DeletionStatusForCredentials answers a signed-out user whose sessions were revoked by the
// deletion request. Failures are as generic as CancelDeletion's.
func (s *AccountLifecycleService) DeletionStatusForCredentials(ctx context.Context, username, password string) (contracts.DeletionStatusResponse, error) {
	denied := apiErr(contracts.CodeForbidden, "Could not read deletion status")
	pid, hash, version, err := s.repo.FindAccountForLogin(ctx, username)
	if err != nil {
		if errors.Is(err, ErrAccountNotFound) {
			checkPasswordCredential(dummyPasswordHash(), password)
			return contracts.DeletionStatusResponse{}, denied
		}
		return contracts.DeletionStatusResponse{}, lifecycleUnavailable()
	}
	if !checkPasswordCredential(hash, password) {
		return contracts.DeletionStatusResponse{}, denied
	}
	deadline, err := s.repo.DeletionDeadline(ctx, pid, version)
	switch {
	case errors.Is(err, ErrStaleCredential):
		return contracts.DeletionStatusResponse{}, denied
	case err != nil:
		return contracts.DeletionStatusResponse{}, lifecycleUnavailable()
	case deadline == nil:
		return contracts.DeletionStatusResponse{State: "active"}, nil
	}
	d := rfc3339(*deadline)
	return contracts.DeletionStatusResponse{State: "pending_deletion", Deadline: &d}, nil
}

const maxListedSessions = 50

func (s *AccountLifecycleService) ListSessions(ctx context.Context, principalID, currentSessionID string) (contracts.SessionsResponse, error) {
	items, err := s.repo.ListSessions(ctx, principalID, maxListedSessions)
	if err != nil {
		return contracts.SessionsResponse{}, lifecycleUnavailable()
	}
	out := contracts.SessionsResponse{Sessions: make([]contracts.SessionItem, 0, len(items))}
	for _, it := range items {
		item := contracts.SessionItem{SessionID: it.SessionID, DeviceID: it.DeviceID, IssuedAt: rfc3339(it.IssuedAt), ExpiresAt: rfc3339(it.ExpiresAt), Current: it.SessionID == currentSessionID}
		if it.RevokedAt != nil {
			r := rfc3339(*it.RevokedAt)
			item.RevokedAt = &r
		}
		out.Sessions = append(out.Sessions, item)
	}
	return out, nil
}

// RevokeSession is scoped to the caller's own sessions; a foreign or unknown id is not_found.
func (s *AccountLifecycleService) RevokeSession(ctx context.Context, principalID, sessionID string) error {
	ok, err := s.repo.RevokeSession(ctx, principalID, sessionID)
	if err != nil {
		return lifecycleUnavailable()
	}
	if !ok {
		return apiErr(contracts.CodeNotFound, "Not found")
	}
	return nil
}

func (s *AccountLifecycleService) RevokeAllSessions(ctx context.Context, principalID, callerSessionID string) error {
	if err := s.repo.RevokeAllSessions(ctx, principalID, callerSessionID); err != nil {
		if errors.Is(err, ErrSessionNotActive) || errors.Is(err, ErrAccountNotFound) {
			return apiErr(contracts.CodeSessionInvalid, "Sign in required")
		}
		return lifecycleUnavailable()
	}
	return nil
}
