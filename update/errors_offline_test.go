package update

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type offlineRoundTripper func(*http.Request) (*http.Response, error)

func (f offlineRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

// Route only the GitHub release metadata request to a loopback server.
// No test calls the installer or lets a request reach GitHub.
func offlineReleaseClient(t *testing.T, handler http.HandlerFunc) {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	oldClient := updateClient
	// Finish lazy initialization before replacing the client; restore its original state.
	httpClientOnce.Do(func() {})
	updateClient = &http.Client{Timeout: 2 * time.Second, Transport: offlineRoundTripper(func(req *http.Request) (*http.Response, error) {
		if req.URL.Host != "api.github.com" {
			return nil, fmt.Errorf("unexpected host %q", req.URL.Host)
		}
		local, err := http.NewRequestWithContext(req.Context(), req.Method, srv.URL+req.URL.RequestURI(), req.Body)
		if err != nil {
			return nil, err
		}
		local.Header = req.Header.Clone()
		return srv.Client().Transport.RoundTrip(local)
	})}
	t.Cleanup(func() {
		updateClient = oldClient
		if oldClient == nil {
			httpClientOnce = sync.Once{}
		}
	})
}

func TestListGitHubReleasesPaginationAndHeadersOffline(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "offline-token")
	requests := 0
	offlineReleaseClient(t, func(w http.ResponseWriter, req *http.Request) {
		requests++
		if req.URL.Path != "/repos/owner/repo/releases" || req.URL.Query().Get("per_page") != "100" || req.URL.Query().Get("page") != fmt.Sprint(requests) {
			t.Errorf("unexpected request %s", req.URL)
		}
		if req.Header.Get("Authorization") != "Bearer offline-token" || req.Header.Get("User-Agent") != "komari-agent" || req.Header.Get("Accept") != "application/vnd.github+json" {
			t.Errorf("unexpected headers %v", req.Header)
		}
		count := 100
		if requests == 2 {
			count = 1
		}
		if requests > 2 {
			http.Error(w, "unexpected extra page", 500)
			return
		}
		releases := make([]githubRelease, count)
		for i := range releases {
			releases[i].TagName = fmt.Sprintf("page-%d-item-%d", requests, i)
		}
		_ = json.NewEncoder(w).Encode(releases)
	})
	releases, err := listGitHubReleases("owner", "repo")
	if err != nil || len(releases) != 101 || requests != 2 {
		t.Fatalf("releases = %d, requests = %d, error = %v", len(releases), requests, err)
	}
	if releases[100].TagName != "page-2-item-0" {
		t.Fatalf("second page missing: %+v", releases[100])
	}
}

func TestListGitHubReleasesHTTPErrorsOffline(t *testing.T) {
	for _, tc := range []struct {
		name       string
		status     int
		body, want string
	}{
		{"forbidden", 403, " denied ", "status 403: denied"},
		{"invalid JSON", 200, "{", "failed to decode"},
		{"wrong shape", 200, `{}`, "failed to decode"},
		{"empty body", 200, "", "failed to decode"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("GITHUB_TOKEN", "")
			offlineReleaseClient(t, func(w http.ResponseWriter, req *http.Request) {
				if req.Header.Get("Authorization") != "" {
					t.Error("unexpected authorization")
				}
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			})
			if releases, err := listGitHubReleases("owner", "repo"); releases != nil || err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("releases = %v, error = %v", releases, err)
			}
		})
	}
}

func TestOpenAssetStreamLocalFailures(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, "missing asset")
	}))
	defer srv.Close()
	for _, tc := range []struct{ endpoint, want string }{
		{srv.URL, "status 404: missing asset"},
		{":invalid", "failed to create asset download request"},
	} {
		body, err := openAssetStream(srv.Client(), "owner", "repo", githubReleaseAsset{BrowserDownloadURL: tc.endpoint})
		if body != nil || err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("body = %v, error = %v", body, err)
		}
	}
	want := errors.New("offline transport failed")
	client := &http.Client{Transport: offlineRoundTripper(func(*http.Request) (*http.Response, error) { return nil, want })}
	if body, err := openAssetStream(client, "owner", "repo", githubReleaseAsset{BrowserDownloadURL: srv.URL}); body != nil || !errors.Is(err, want) {
		t.Fatalf("body = %v, error = %v", body, err)
	}
}

type offlineFailingBody struct{ closed bool }

func (*offlineFailingBody) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }
func (b *offlineFailingBody) Close() error           { b.closed = true; return nil }

func TestDownloadAssetReadFailureClosesStream(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "")
	body := &offlineFailingBody{}
	client := &http.Client{Transport: offlineRoundTripper(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: body}, nil
	})}
	data, err := downloadAsset(client, "owner", "repo", githubReleaseAsset{Size: 4, BrowserDownloadURL: "http://127.0.0.1/asset"})
	if data != nil || !errors.Is(err, io.ErrUnexpectedEOF) || !body.closed {
		t.Fatalf("data = %v, error = %v, closed = %v", data, err, body.closed)
	}
}

func TestUpdateDependencyErrorsDoNotInstall(t *testing.T) {
	old := Repo
	t.Cleanup(func() { Repo = old })
	Repo = "owner/repo"
	want := errors.New("offline list failed")
	deps := updateDeps{
		isContainer: func() bool { return false },
		list:        func(owner, repo string) ([]githubRelease, error) { return nil, want },
		install:     func(releaseCandidate) error { t.Fatal("unexpected install"); return nil },
	}
	for _, kind := range []targetKind{targetStableLatest, targetSnapshotLatest, targetSnapshotExact} {
		if err := checkAndUpdateTarget(updateTarget{kind: kind}, deps); !errors.Is(err, want) {
			t.Fatalf("kind %d: error = %v", kind, err)
		}
	}
	deps.list = func(string, string) ([]githubRelease, error) { return nil, nil }
	for _, kind := range []targetKind{targetStableLatest, targetSnapshotExact} {
		if err := checkAndUpdateTarget(updateTarget{kind: kind}, deps); err == nil {
			t.Fatalf("kind %d accepted missing release", kind)
		}
	}
	deps.isContainer = func() bool { return true }
	deps.list = func(string, string) ([]githubRelease, error) { t.Fatal("container queried releases"); return nil, nil }
	if err := checkAndUpdateTarget(updateTarget{kind: targetStableLatest}, deps); err == nil || !strings.Contains(err.Error(), "container") {
		t.Fatalf("container error = %v", err)
	}
	Repo = "invalid/repo/slug"
	if _, err := getRepoReleases(deps.list); err == nil {
		t.Fatal("invalid slug accepted")
	}
}

func TestScheduledUpdateClosedChannelAndWrappedRestart(t *testing.T) {
	ticks := make(chan time.Time)
	close(ticks)
	runScheduledUpdates(ticks, func() error { t.Fatal("check on closed channel"); return nil }, nil)
	if !runScheduledCheck(func() error { return fmt.Errorf("installed: %w", ErrRestartRequired) }, nil) {
		t.Fatal("wrapped restart was ignored")
	}
	if runScheduledCheck(func() error { return nil }, func() { t.Fatal("unexpected restart") }) {
		t.Fatal("successful check stopped scheduler")
	}
}
