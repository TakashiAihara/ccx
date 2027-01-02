package mark

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	ccxv1 "github.com/TakashiAihara/ccx/packages/proto/gen/go/ccx/v1"
)

const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"

type fakeCenter struct {
	mu         sync.Mutex
	queue      []*ccxv1.MarkRequest
	claimErr   error
	claims     int
	finishErrs []error
	finished   []*ccxv1.FinishMarkRequest
	done       chan struct{}
}

func (f *fakeCenter) ClaimMark(_ context.Context, r *connect.Request[ccxv1.ClaimMarkRequest]) (*connect.Response[ccxv1.ClaimMarkResponse], error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.claims++
	if r.Msg.Machine != "m1" || r.Msg.User != "dev" {
		return nil, errors.New("claimed for another origin")
	}
	if f.claimErr != nil {
		return nil, f.claimErr
	}
	res := &ccxv1.ClaimMarkResponse{}
	if len(f.queue) > 0 {
		res.Request, f.queue = f.queue[0], f.queue[1:]
	}
	return connect.NewResponse(res), nil
}

func (f *fakeCenter) FinishMark(ctx context.Context, r *connect.Request[ccxv1.FinishMarkRequest]) (*connect.Response[ccxv1.FinishMarkResponse], error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if len(f.finishErrs) > 0 {
		err := f.finishErrs[0]
		f.finishErrs = f.finishErrs[1:]
		return nil, err
	}
	f.finished = append(f.finished, r.Msg)
	if f.done != nil && len(f.queue) == 0 {
		close(f.done)
		f.done = nil
	}
	return connect.NewResponse(&ccxv1.FinishMarkResponse{}), nil
}

func ask(sessionID string, off bool) *ccxv1.MarkRequest {
	return &ccxv1.MarkRequest{
		Id: "r", ClaimToken: "tok", Key: &ccxv1.SessionKey{SessionId: sessionID}, Mark: ccxv1.SessionMark_SESSION_MARK_ARCHIVED, Off: off,
		RequestedAt: timestamppb.New(time.Date(2026, 12, 28, 1, 2, 3, 0, time.UTC)),
	}
}

func concern(t *testing.T, c *fakeCenter, run RunFunc) *Mark {
	return New(c, "m1", "dev", func(string) string { return "/other/home" }, run, t.Logf)
}

// The mark carries the time it was asked for, so that ccx can refuse a session
// used since; taking a mark back needs no such check.
func TestRunsTheCLIAndReturnsWhatItSaid(t *testing.T) {
	unknown := ask(id, false)
	unknown.Mark = 9
	later := ask(id, false)
	later.Mark, later.Note = ccxv1.SessionMark_SESSION_MARK_LATER, "--off; next"
	plain := ask(id, false)
	plain.Mark = ccxv1.SessionMark_SESSION_MARK_LATER
	for _, tc := range []struct {
		name string
		req  *ccxv1.MarkRequest
		ok   bool
		args string
		want ccxv1.MarkOutcome
	}{
		{"on", ask(id, false), true, "session mark archived " + id + " --if-unused-since 2026-12-28T01:02:03Z", ccxv1.MarkOutcome_MARK_OUTCOME_DONE},
		{"off", ask(id, true), true, "session mark archived " + id + " --off", ccxv1.MarkOutcome_MARK_OUTCOME_DONE},
		{"a Devin session", ask("excited-giraffe", true), true, "session mark archived excited-giraffe --off", ccxv1.MarkOutcome_MARK_OUTCOME_DONE},
		{"later, with a note that looks like an option", later, true, "session mark later " + id + " --if-unused-since 2026-12-28T01:02:03Z --note=--off; next", ccxv1.MarkOutcome_MARK_OUTCOME_DONE},
		{"later, without a note", plain, true, "session mark later " + id + " --if-unused-since 2026-12-28T01:02:03Z", ccxv1.MarkOutcome_MARK_OUTCOME_DONE},
		{"refused by ccx", ask(id, true), false, "session mark archived " + id + " --off", ccxv1.MarkOutcome_MARK_OUTCOME_FAILED},
		{"not an id", ask("--off", false), true, "", ccxv1.MarkOutcome_MARK_OUTCOME_FAILED},
		{"a mark from a newer center", unknown, true, "", ccxv1.MarkOutcome_MARK_OUTCOME_FAILED},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := &fakeCenter{queue: []*ccxv1.MarkRequest{tc.req}}
			ran := ""
			m := concern(t, c, func(_ context.Context, home string, args ...string) (bool, string) {
				if home != "/other/home" {
					t.Errorf("home %q", home)
				}
				ran = strings.Join(args, " ")
				return tc.ok, " said\xff\n"
			})
			if !m.one(context.Background()) {
				t.Fatal("took nothing")
			}
			if ran != tc.args {
				t.Errorf("ran %q, want %q", ran, tc.args)
			}
			if len(c.finished) != 1 || c.finished[0].Outcome != tc.want || c.finished[0].ClaimToken != "tok" || c.finished[0].Id != "r" {
				t.Fatalf("finished %v", c.finished)
			}
			if tc.args != "" && c.finished[0].Detail != "said\uFFFD" {
				t.Errorf("detail %q", c.finished[0].Detail)
			}
			if m.one(context.Background()) {
				t.Error("took a second request")
			}
		})
	}
}

// A machine that was away takes all that waited at once, not one per poll, and a
// wake does not wait for the poll.
func TestRunTakesAllThatWaited(t *testing.T) {
	c := &fakeCenter{done: make(chan struct{})}
	m := concern(t, c, func(context.Context, string, ...string) (bool, string) { return true, "" })
	m.Poll = time.Hour
	ctx, cancel := context.WithCancel(context.Background())
	ended := make(chan error)
	go func() { ended <- m.Run(ctx) }()
	c.mu.Lock()
	c.queue = []*ccxv1.MarkRequest{ask(id, false), ask(id, true), ask(id, false)}
	done := c.done
	c.mu.Unlock()
	m.Wake()
	m.Wake()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the waiting requests were not all taken")
	}
	cancel()
	if err := <-ended; err != nil {
		t.Fatal(err)
	}
}

// Stopped partway, the request is not answered: the center offers it again.
func TestStoppingLeavesTheRequestToBeOfferedAgain(t *testing.T) {
	c := &fakeCenter{queue: []*ccxv1.MarkRequest{ask(id, false), ask(id, false)}}
	ctx, cancel := context.WithCancel(context.Background())
	ok := false
	m := concern(t, c, func(context.Context, string, ...string) (bool, string) { cancel(); return ok, "" })
	if m.one(ctx) || len(c.finished) != 0 {
		t.Fatalf("answered %v", c.finished)
	}
	// But a mark that was set by then is reported, stopping or not.
	ok = true
	ctx, cancel = context.WithCancel(context.Background())
	defer cancel()
	if m.one(ctx); len(c.finished) != 1 {
		t.Fatal("a mark that was set was not reported")
	}
}

func TestFinishTriesAgainOnlyWhenTheCenterDidNotAnswer(t *testing.T) {
	c := &fakeCenter{finishErrs: []error{connect.NewError(connect.CodeUnavailable, errors.New("down"))}}
	m := concern(t, c, nil)
	m.finish(context.Background(), &ccxv1.FinishMarkRequest{Id: "r"})
	if len(c.finished) != 1 {
		t.Error("gave up after one try")
	}
	c = &fakeCenter{finishErrs: []error{connect.NewError(connect.CodeFailedPrecondition, errors.New("stale"))}}
	m.Center = c
	m.finish(context.Background(), &ccxv1.FinishMarkRequest{Id: "r"})
	if len(c.finished) != 0 {
		t.Error("sent a refused result again")
	}
}

// A center that is down, or older than MarkService, is polled for as long as the
// agent runs.
func TestTheSameClaimErrorIsLoggedOnce(t *testing.T) {
	c := &fakeCenter{claimErr: connect.NewError(connect.CodeUnimplemented, errors.New("404"))}
	m := concern(t, c, nil)
	lines := 0
	m.Log = func(string, ...any) { lines++ }
	for range 3 {
		m.one(context.Background())
	}
	if lines != 1 {
		t.Errorf("%d lines for one reason", lines)
	}
	c.claimErr = nil
	m.one(context.Background())
	c.claimErr = connect.NewError(connect.CodeUnimplemented, errors.New("404"))
	m.one(context.Background())
	if lines != 2 {
		t.Errorf("%d lines after it came back and failed again", lines)
	}
}

func TestCommandRunner(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "ccx")
	if err := os.WriteFile(path, []byte("#!/bin/sh\necho \"$CLAUDE_CONFIG_DIR $*\"\n[ \"$1\" = ok ] || { echo why >&2; exit 1; }\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLAUDE_CONFIG_DIR", "own")
	got := []string{}
	for _, tc := range [][]string{{"", "ok", "a b"}, {"/h", "no"}} {
		ok, out := CommandRunner(path)(context.Background(), tc[0], tc[1:]...)
		got = append(got, map[bool]string{true: "ok: ", false: "failed: "}[ok]+out)
	}
	if want := []string{"ok: own ok a b\n", "failed: /h no\nwhy\n"}; !slices.Equal(got, want) {
		t.Errorf("got %q, want %q", got, want)
	}
	if ok, out := CommandRunner(filepath.Join(dir, "none"))(context.Background(), ""); ok || !strings.Contains(out, "could not run") {
		t.Errorf("a missing ccx: %v %q", ok, out)
	}
}
