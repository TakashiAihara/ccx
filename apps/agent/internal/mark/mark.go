// Package mark is ccx-agent's side of marking a session from another machine
// (docs/design/session-state.md, "Marking a session on another machine").
//
// A session's marks are files on the machine it ran on, so the center does not
// change them: it keeps what a person asked for, and this concern takes each
// request and runs `ccx session mark`, the command a person here would. Whether
// a session is to be marked is not decided here.
package mark

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"connectrpc.com/connect"

	"github.com/TakashiAihara/ccx/apps/agent/internal/api"
	"github.com/TakashiAihara/ccx/apps/agent/internal/hubauth"
	ccxv1 "github.com/TakashiAihara/ccx/packages/proto/gen/go/ccx/v1"
	"github.com/TakashiAihara/ccx/packages/proto/gen/go/ccx/v1/ccxv1connect"
)

// Center is the part of the center's MarkService an agent uses.
type Center interface {
	ClaimMark(context.Context, *connect.Request[ccxv1.ClaimMarkRequest]) (*connect.Response[ccxv1.ClaimMarkResponse], error)
	FinishMark(context.Context, *connect.Request[ccxv1.FinishMarkRequest]) (*connect.Response[ccxv1.FinishMarkResponse], error)
}

// The center offers a claimed request again after 180 s (MARK_LEASE_MS in
// apps/hub/src/mark.ts). One claim, one run and every try of the result have to
// end before that.
const (
	callTimeout      = 30 * time.Second
	runTimeout       = 30 * time.Second
	finishTries      = 3
	finishRetryDelay = 2 * time.Second
)

type timedCenter struct {
	c ccxv1connect.MarkServiceClient
}

// NewCenter points the concern at the center.
func NewCenter(hubURL, token string) Center {
	return timedCenter{ccxv1connect.NewMarkServiceClient(hubauth.Client(), hubURL, hubauth.Options(token)...)}
}

func (t timedCenter) ClaimMark(ctx context.Context, r *connect.Request[ccxv1.ClaimMarkRequest]) (*connect.Response[ccxv1.ClaimMarkResponse], error) {
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	return t.c.ClaimMark(ctx, r)
}

func (t timedCenter) FinishMark(ctx context.Context, r *connect.Request[ccxv1.FinishMarkRequest]) (*connect.Response[ccxv1.FinishMarkResponse], error) {
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	return t.c.FinishMark(ctx, r)
}

// RunFunc runs ccx with args under a Claude home ("" is this process's own) and
// says whether it succeeded and what it printed.
type RunFunc func(ctx context.Context, home string, args ...string) (ok bool, output string)

// Mark is the concern. Machine and User are this agent's origin, which the
// center keys the requests by.
type Mark struct {
	Machine, User string
	Center        Center
	// Home is the Claude home that holds a session's transcript when it is not
	// this process's own, else "" (resume.HomeFor).
	Home func(sessionID string) string
	Exec RunFunc
	// Poll is how often the center is asked when nothing wakes the concern.
	Poll time.Duration
	Log  func(string, ...any)

	wake chan struct{}
	// said is the last claim error logged, so a center that is down, or one from
	// before MarkService, is one line and not one per poll.
	said string
}

// New takes the defaults: the center asked every 5 s (resume's poll), with a
// wake from the center in between.
func New(c Center, machine, user string, home func(string) string, run RunFunc, log func(string, ...any)) *Mark {
	return &Mark{Machine: machine, User: user, Center: c, Home: home, Exec: run, Poll: 5 * time.Second, Log: log, wake: make(chan struct{}, 1)}
}

func (m *Mark) Name() string { return "mark" }

// Wake makes the concern look at the center now rather than at the next poll.
func (m *Mark) Wake() {
	select {
	case m.wake <- struct{}{}:
	default:
	}
}

// Run takes every request there is, one after another, then waits for a poll or
// a wake. A machine that was away can find many waiting.
func (m *Mark) Run(ctx context.Context) error {
	t := time.NewTicker(m.Poll)
	defer t.Stop()
	for {
		for ctx.Err() == nil && m.one(ctx) {
		}
		select {
		case <-ctx.Done():
			return nil
		case <-t.C:
		case <-m.wake:
		}
	}
}

// one takes one request and answers it; false when there was none to take.
func (m *Mark) one(ctx context.Context) bool {
	res, err := m.Center.ClaimMark(ctx, connect.NewRequest(&ccxv1.ClaimMarkRequest{Machine: m.Machine, User: m.User}))
	if err != nil {
		if s := err.Error(); s != m.said && ctx.Err() == nil {
			m.said = s
			m.Log("mark: claiming a request failed: %v", err)
		}
		return false
	}
	m.said = ""
	req := res.Msg.GetRequest()
	if req == nil {
		return false
	}
	// Taken while the agent was stopping: answer nothing, and the center offers it again.
	if ctx.Err() != nil {
		return false
	}

	ok, out := m.apply(ctx, req)
	if !ok && ctx.Err() != nil {
		// Cut off by the agent stopping. Marking again does no harm, so it is left to be offered again.
		return false
	}
	outcome := ccxv1.MarkOutcome_MARK_OUTCOME_DONE
	if !ok {
		outcome = ccxv1.MarkOutcome_MARK_OUTCOME_FAILED
	}
	m.finish(ctx, &ccxv1.FinishMarkRequest{
		Id: req.GetId(), ClaimToken: req.GetClaimToken(), Outcome: outcome,
		// A proto string has to be UTF-8, and what a command printed may not be.
		Detail: strings.TrimSpace(strings.ToValidUTF8(out, "\uFFFD")),
	})
	return true
}

func (m *Mark) apply(ctx context.Context, req *ccxv1.MarkRequest) (bool, string) {
	id := req.GetKey().GetSessionId()
	// The id becomes an argument on a command line, so anything else is refused rather than quoted.
	if !api.ValidSessionID(id) {
		return false, fmt.Sprintf("%q is not a session id", id)
	}
	name, ok := map[ccxv1.SessionMark]string{
		ccxv1.SessionMark_SESSION_MARK_ARCHIVED: "archived",
		ccxv1.SessionMark_SESSION_MARK_LATER:    "later",
	}[req.GetMark()]
	if !ok {
		return false, fmt.Sprintf("this ccx-agent does not know the mark %v", req.GetMark())
	}
	args := []string{"session", "mark", name, id}
	if req.GetOff() {
		args = append(args, "--off")
	} else {
		// The request may have waited for days. Someone who opened the session here
		// since then has not said that it is over, or left for later.
		args = append(args, "--if-unused-since", req.GetRequestedAt().AsTime().Format(time.RFC3339Nano))
		if n := req.GetNote(); n != "" {
			// One argument, so that a note starting with a dash is not read as an option.
			args = append(args, "--note="+n)
		}
	}
	return m.Exec(ctx, m.Home(id), args...)
}

// finish is sent even when the agent is stopping: the mark is set by now.
func (m *Mark) finish(ctx context.Context, r *ccxv1.FinishMarkRequest) {
	ctx = context.WithoutCancel(ctx)
	var err error
	for try := range finishTries {
		if try > 0 {
			time.Sleep(finishRetryDelay)
		}
		if _, err = m.Center.FinishMark(ctx, connect.NewRequest(r)); err == nil {
			return
		}
		// The center refused it, which another try does not change.
		if c := connect.CodeOf(err); c == connect.CodeFailedPrecondition || c == connect.CodeNotFound || c == connect.CodeInvalidArgument {
			break
		}
	}
	m.Log("mark: reporting the result of %s failed: %v", r.GetId(), err)
}

// CommandRunner runs the ccx CLI at path.
func CommandRunner(path string) RunFunc {
	return func(parent context.Context, home string, args ...string) (bool, string) {
		ctx, cancel := context.WithTimeout(parent, runTimeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, path, args...)
		if home != "" {
			cmd.Env = append(os.Environ(), "CLAUDE_CONFIG_DIR="+home)
		}
		// Without it a grandchild that keeps the output pipe open holds this past the kill.
		cmd.WaitDelay = 5 * time.Second
		out, err := cmd.CombinedOutput()
		if err == nil {
			return true, string(out)
		}
		if ctx.Err() != nil {
			return false, fmt.Sprintf("%s\nccx session mark did not finish in %s", out, runTimeout)
		}
		var exit *exec.ExitError
		if errors.As(err, &exit) && len(out) > 0 {
			return false, string(out)
		}
		return false, fmt.Sprintf("could not run %s: %v", path, err)
	}
}
