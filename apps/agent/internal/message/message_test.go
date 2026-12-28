package message

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	"net/http"
	"net/http/httptest"

	"github.com/TakashiAihara/ccx/packages/proto/gen/go/ccx/v1/ccxv1connect"

	ccxv1 "github.com/TakashiAihara/ccx/packages/proto/gen/go/ccx/v1"
)

func fixture(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	// The files spell ESC as \e so that a diff of them stays readable text.
	return strings.ReplaceAll(string(b), `\e`, "\x1b")
}

// The fixtures are devin 3000.12.57's screen read through `herdr agent read
// --source visible --format ansi`, with the shell prompt and paths taken out
// and ESC written as \e.
func TestInputBoxOnDevinScreens(t *testing.T) {
	for _, tc := range []struct {
		file string
		want inputState
	}{
		// History lines above the box draw the same mark after a background colour.
		{"empty.ansi", inputEmpty},
		{"typed.ansi", inputTyped},
		// A permission prompt draws the mark styled and leaves no box.
		{"dialog.ansi", inputMissing},
		// An ask_user_question picker: its mark is indented and styled.
		{"question.ansi", inputMissing},
		// Devin mid-turn keeps its box, with another placeholder.
		{"working.ansi", inputEmpty},
	} {
		if got := inputBox(fixture(t, tc.file)); got != tc.want {
			t.Errorf("%s: inputBox = %v, want %v", tc.file, got, tc.want)
		}
	}
}

// box frames a box line between the two rules Devin draws around it.
func box(line string) string { return "history\n─────\n" + line + "\r\n─────\nfooter\n" }

func TestInputBoxReadsStylingNotWords(t *testing.T) {
	for _, tc := range []struct {
		name, screen string
		want         inputState
	}{
		{"bare mark", box("❭ "), inputEmpty},
		{"placeholder after reset", box("❭ \x1b[0m\x1b[38;2;9;9;9mAnything at all\x1b[0m"), inputEmpty},
		{"typed after a reset", box("❭ \x1b[0mhi"), inputTyped},
		{"typed after a bare reset", box("❭ \x1b[2m \x1b[mhi"), inputTyped},
		{"typed after the placeholder style ends", box("❭ \x1b[38;2;9;9;9m \x1b[0mhi"), inputTyped},
		{"typed before a styled tail", box("❭ hi\x1b[38;2;9;9;9m tail"), inputTyped},
		{"zero-padded reset", box("❭ \x1b[2m \x1b[00mhi"), inputTyped},
		{"reset spelled 0;0", box("❭ \x1b[2m \x1b[0;0mhi"), inputTyped},
		{"typed after default colour", box("❭ \x1b[38;2;9;9;9m \x1b[39mhi"), inputTyped},
		{"typed after normal intensity", box("❭ \x1b[1m \x1b[22;39mhi"), inputTyped},
		{"set then reset in one sequence", box("❭ \x1b[2m \x1b[31;0mhi"), inputTyped},
		{"reset then set in one sequence", box("❭ \x1b[0;31mplaceholder\x1b[0m"), inputEmpty},
		{"256-colour placeholder whose index looks like a reset", box("❭ \x1b[38;5;59mplaceholder\x1b[0m"), inputEmpty},
		{"truecolour placeholder whose blue looks like a reset", box("❭ \x1b[38;2;124;124;0mplaceholder\x1b[0m"), inputEmpty},
		{"only spaces typed", box("❭    "), inputTyped},
		{"spaces typed before a styled tail", box("❭   \x1b[2mtail\x1b[0m"), inputTyped},
		{"typed text on two lines, the second starting with the mark", box("❭ first line\r\n❭ "), inputTyped},
		{"a placeholder with a second line", box("❭ \x1b[2mplaceholder\x1b[0m\r\n  more"), inputTyped},
		// An unstyled "❭ " line in the output above the box does not decide anything.
		{"an unstyled mark in the output above", "❭ output line\n" + box("❭ \x1b[2mplaceholder"), inputEmpty},
		{"styled mark in the box", box("\x1b[1m❭ \x1b[0mAllow"), inputMissing},
		{"indented mark in the box", box("  \x1b[1m❭ \x1b[0mAllow"), inputMissing},
		{"no rules at all", "❭ \x1b[2mplaceholder\n", inputMissing},
		{"no rules and no mark", "plain screen\n", inputMissing},
		{"a dialog drawn below the box", box("❭ \x1b[2mplaceholder") + "\x1b[1m❭ \x1b[0mAllow", inputMissing},
		{"an indented dialog below the box", box("❭ \x1b[2mplaceholder") + "  \x1b[1m❭ \x1b[0mAllow", inputMissing},
		{"empty box", "─────\n─────\n", inputMissing},
		{"only one rule", "❭ \x1b[2mplaceholder\r\n─────\nfooter\n", inputMissing},
		{"placeholder colour with normal intensity", box("❭ \x1b[38;2;124;124;124;22mplaceholder\x1b[0m"), inputEmpty},
		{"placeholder colour then default background", box("❭ \x1b[38;2;124;124;124m\x1b[49mplaceholder\x1b[0m"), inputEmpty},
		{"bold stays after default colour", box("❭ \x1b[1;39mplaceholder\x1b[0m"), inputEmpty},
		{"typed after the colour is turned back", box("❭ \x1b[38;2;9;9;9m \x1b[39mhi"), inputTyped},
		{"an unknown code keeps styling until reset", box("❭ \x1b[73mplaceholder\x1b[0m"), inputEmpty},
		{"typed after the background is turned back", box("❭ \x1b[48;2;1;1;1m \x1b[49mhi"), inputTyped},
		{"256-colour index 0 is not a reset", box("❭ \x1b[38;5;0mplaceholder\x1b[0m"), inputEmpty},
	} {
		if got := inputBox(tc.screen); got != tc.want {
			t.Errorf("%s: inputBox = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// fakeHerdr plays a Devin pane. Each read of the visible screen and each status
// look takes the next entry of its script, and stays on the last one.
type fakeHerdr struct {
	panes   string
	screens []string
	// before is the history until the prompt goes in, history after it.
	before, history string
	status          []string
	calls           [][]string
	prompt          error
	typed           bool
	statusErr       error
	lines           []string
	// panesAfter, if set, is what pane list returns from its second call on.
	panesAfter string
	listed     int
	// hold keeps the prompt out of the history until a key is sent (a queue).
	hold bool
	keys []string
	// keysIgnored: the pane takes the key and nothing leaves the queue.
	keysIgnored bool
	keysErr     error
	// proc is what pane process-info returns (a devin without --config when
	// empty); procErr fails it.
	proc    string
	procErr error
	// befores, if set, replaces before: each history read before typing takes the
	// next, staying on the last; "ERR" fails that read.
	befores []string
	// sessions is what `session list --json` returns; empty fails it, as a herdr
	// without the command would, and every call then goes without --session.
	sessions string
	// on is the server the pane w2:p1 is on, and other the pane list of every
	// other server ("ERR" fails it). Calls name their server with --session.
	on, other string
	servers   []string
	// mu: find asks the servers' pane lists at once.
	mu sync.Mutex
}

func (f *fakeHerdr) run(_ context.Context, args ...string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	server := ""
	if len(args) > 1 && args[0] == "--session" {
		server, args = args[1], args[2:]
	}
	f.servers = append(f.servers, server)
	f.calls = append(f.calls, args)
	if strings.Join(args, " ") == "session list --json" {
		if f.sessions == "" {
			return nil, errors.New("herdr session: exit status 2: unknown command")
		}
		return []byte(f.sessions), nil
	}
	if server != f.on {
		if strings.Join(args, " ") != "pane list" {
			return nil, errors.New("herdr " + strings.Join(args, " ") + " on server " + server + ", not " + f.on)
		}
		if f.other == "ERR" {
			return nil, errors.New("herdr pane: exit status 1: server_not_running")
		}
		return []byte(cmp.Or(f.other, `{"result":{"panes":[]}}`)), nil
	}
	next := func(s *[]string) string {
		v := (*s)[0]
		if len(*s) > 1 {
			*s = (*s)[1:]
		}
		return v
	}
	cmd := strings.Join(args[:2], " ")
	if cmd == "pane process-info" {
		if strings.Join(args[2:], " ") != "--pane w2:p1" {
			return nil, errors.New("unexpected " + strings.Join(args, " "))
		}
		if f.procErr != nil {
			return nil, f.procErr
		}
		return []byte(cmp.Or(f.proc, `{"result":{"process_info":{"foreground_processes":[{"argv":["devin"],"cwd":"/w"}]}}}`)), nil
	}
	if cmd != "pane list" && args[2] != "w2:p1" {
		return nil, errors.New("herdr " + cmd + " on the wrong pane " + args[2])
	}
	switch cmd {
	case "pane list":
		f.listed++
		if f.panesAfter != "" && f.listed > 1 {
			return []byte(f.panesAfter), nil
		}
		return []byte(f.panes), nil
	case "pane get":
		if f.statusErr != nil {
			return nil, f.statusErr
		}
		return []byte(`{"result":{"pane":{"agent_status":"` + next(&f.status) + `"}}}`), nil
	case "agent read":
		if args[4] == "recent-unwrapped" {
			if strings.Join(args[3:7], " ") != "--source recent-unwrapped --format text" || len(args) != 9 || args[7] != "--lines" {
				return nil, errors.New("unexpected read " + strings.Join(args, " "))
			}
			f.lines = append(f.lines, args[8])
			if f.typed {
				return []byte(f.history), nil
			}
			if f.befores != nil {
				if b := next(&f.befores); b != "ERR" {
					return []byte(b), nil
				}
				return nil, errors.New("herdr agent read: gone")
			}
			return []byte(f.before), nil
		}
		if strings.Join(args[3:], " ") != "--source visible --format ansi" {
			return nil, errors.New("unexpected read " + strings.Join(args, " "))
		}
		if s := next(&f.screens); s != "ERR" {
			return []byte(s), nil
		}
		return nil, errors.New("herdr agent read: gone")
	case "agent prompt":
		f.typed = f.prompt == nil && !f.hold
		return nil, f.prompt
	case "pane send-keys":
		f.keys = append(f.keys, args[3:]...)
		if f.keysErr != nil {
			return nil, f.keysErr
		}
		f.typed = !f.keysIgnored
		return nil, nil
	}
	return nil, errors.New("unexpected herdr " + strings.Join(args, " "))
}

func (f *fakeHerdr) prompted() []string {
	for _, c := range f.calls {
		if c[0] == "agent" && c[1] == "prompt" {
			return c
		}
	}
	return nil
}

const (
	devinPanes = `{"result":{"panes":[
		{"pane_id":"w1:p1","agent":"claude","agent_status":"idle","agent_session":{"value":"claude-one"}},
		{"pane_id":"w2:p1","agent":"devin","agent_status":"idle","agent_session":{"value":"excited-giraffe"}},
		{"pane_id":"w3:p1","agent":"devin","agent_status":"idle","agent_session":null}]}}`
	emptyBox = "history\n\x1b[0m\x1b[38;2;68;68;68m──────\x1b[0m\r\n❭ \x1b[0m\x1b[38;2;124;124;124mAsk Devin\x1b[0m\r\n\x1b[0m\x1b[38;2;68;68;68m──────\x1b[0m\r\nfooter\n"
	typedBox = "──────\n❭ half typed\r\n──────\n"
)

func newDevin(f *fakeHerdr) *Devin {
	return &Devin{Herdr: f.run, Poll: time.Millisecond, SentWait: 50 * time.Millisecond, StartWait: 50 * time.Millisecond}
}

func send(d *Devin, req Request) ([]*ccxv1.SendResponse, error) {
	var got []*ccxv1.SendResponse
	err := d.Send(context.Background(), req, func(e *ccxv1.SendResponse) error {
		got = append(got, e)
		return nil
	})
	return got, err
}

func req(mode ccxv1.DeliveryMode) Request {
	return Request{Target: "excited-giraffe", Sender: "claude-a1b2c3d4", Summary: "review 3", Body: "line 1\nline 2", Mode: mode}
}

func TestSendTypesHeaderAndBodyAndReportsSentThenWorking(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3\nline 1\n", status: []string{"idle", "working"}}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_UNSPECIFIED))
	if err != nil {
		t.Fatal(err)
	}
	p := f.prompted()
	if p == nil || p[2] != "w2:p1" || p[3] != "ccx: claude-a1b2c3d4: review 3\nline 1\nline 2" {
		t.Fatalf("prompt = %q", p)
	}
	if len(got) != 2 || got[0].State != ccxv1.SendResponse_STATE_SENT || got[0].Detail != "pane w2:p1" || got[1].State != ccxv1.SendResponse_STATE_WORKING || got[1].Detail != "agent_status working" {
		t.Fatalf("events = %v", got)
	}
}

func TestSendCountsDoneAsStarted(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"done"}}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 2 || got[1].State != ccxv1.SendResponse_STATE_WORKING || got[1].Detail != "agent_status done" {
		t.Fatalf("events = %v, err = %v", got, err)
	}
}

func TestSendReportsNotStartedWhenStatusStaysIdle(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"idle"}}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 2 || got[1].State != ccxv1.SendResponse_STATE_NOT_STARTED || !strings.Contains(got[1].Detail, "last look: idle") {
		t.Fatalf("events = %v, err = %v", got, err)
	}
}

func TestSendWaitsUntilTheBoxClearsAndTheHeaderShows(t *testing.T) {
	// The box still holds the text twice before it submits.
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox, typedBox, typedBox, emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"working"}}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 2 {
		t.Fatalf("events = %v, err = %v", got, err)
	}
	reads := 0
	for _, c := range f.calls {
		if c[1] == "read" && c[4] == "visible" {
			reads++
		}
	}
	if reads != 5 {
		t.Fatalf("visible reads = %d, want 5 (the box before and after the history read)", reads)
	}
}

func TestSendFailsWhenThePromptNeverShowsAsSent(t *testing.T) {
	// The box cleared but the header is not in the history: not counted as sent.
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ something else", status: []string{"working"}}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeUnknown || !strings.Contains(err.Error(), "was not seen as sent") || len(got) != 0 || notTyped(err) {
		t.Fatalf("events = %v, err = %v", got, err)
	}
}

func TestSendRefusesWithoutTyping(t *testing.T) {
	for _, tc := range []struct {
		name   string
		f      *fakeHerdr
		r      Request
		code   connect.Code
		reason string
	}{
		{"text in the box", &fakeHerdr{panes: devinPanes, screens: []string{typedBox}}, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT), connect.CodeFailedPrecondition, "has text in its input box"},
		{"a dialog is open", &fakeHerdr{panes: devinPanes, screens: []string{"\x1b[1m❭ \x1b[0mAllow"}}, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT), connect.CodeFailedPrecondition, "not at its input box"},
		{"after-turn while working", &fakeHerdr{panes: strings.Replace(devinPanes, `"agent":"devin","agent_status":"idle","agent_session":{"value":"excited-giraffe"}`, `"agent":"devin","agent_status":"working","agent_session":{"value":"excited-giraffe"}`, 1), screens: []string{emptyBox}}, req(ccxv1.DeliveryMode_DELIVERY_MODE_AFTER_TURN), connect.CodeFailedPrecondition, "after-turn is refused"},
		{"unknown target", &fakeHerdr{panes: devinPanes}, Request{Target: "nobody", Sender: "s", Summary: "x", Body: "b"}, connect.CodeNotFound, `no herdr pane has session "nobody"`},
		{"not a devin", &fakeHerdr{panes: devinPanes}, Request{Target: "claude-one", Sender: "s", Summary: "x", Body: "b"}, connect.CodeFailedPrecondition, "is a claude session"},
		{"two panes", &fakeHerdr{panes: strings.Replace(devinPanes, `"agent_session":null`, `"agent_session":{"value":"excited-giraffe"}`, 1)}, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT), connect.CodeFailedPrecondition, "2 herdr panes"},
		{"summary with a newline", &fakeHerdr{panes: devinPanes}, Request{Target: "excited-giraffe", Sender: "s", Summary: "a\nb", Body: "b"}, connect.CodeInvalidArgument, "one non-empty line"},
		{"empty sender", &fakeHerdr{panes: devinPanes}, Request{Target: "excited-giraffe", Summary: "x", Body: "b"}, connect.CodeInvalidArgument, "one non-empty line"},
		{"empty body", &fakeHerdr{panes: devinPanes}, Request{Target: "excited-giraffe", Sender: "s", Summary: "x"}, connect.CodeInvalidArgument, "body is empty"},
		{"empty target", &fakeHerdr{panes: devinPanes}, Request{Sender: "s", Summary: "x", Body: "b"}, connect.CodeInvalidArgument, "target is empty"},
	} {
		got, err := send(newDevin(tc.f), tc.r)
		if connect.CodeOf(err) != tc.code || !strings.Contains(err.Error(), tc.reason) {
			t.Errorf("%s: err = %v, want %v containing %q", tc.name, err, tc.code, tc.reason)
		}
		if p := tc.f.prompted(); p != nil || len(got) != 0 || !notTyped(err) {
			t.Errorf("%s: typed %q, events %v, marked not typed %v", tc.name, p, got, notTyped(err))
		}
	}
}

func TestSendPassesOnAFailedPrompt(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, prompt: errors.New("herdr agent: exit status 1: agent_blocked")}
	_, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeUnknown || !strings.Contains(err.Error(), "agent_blocked") || notTyped(err) {
		t.Fatalf("err = %v", err)
	}
}

func TestSendCountsBlockedAsStarted(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"idle", "blocked"}}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 2 || got[1].State != ccxv1.SendResponse_STATE_WORKING || got[1].Detail != "agent_status blocked" {
		t.Fatalf("events = %v, err = %v", got, err)
	}
}

func TestUnspecifiedModeIsAfterTurn(t *testing.T) {
	working := strings.Replace(devinPanes, `"agent":"devin","agent_status":"idle","agent_session":{"value":"excited-giraffe"}`, `"agent":"devin","agent_status":"working","agent_session":{"value":"excited-giraffe"}`, 1)
	f := &fakeHerdr{panes: working, screens: []string{emptyBox}}
	_, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_UNSPECIFIED))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "after-turn is refused") || f.prompted() != nil {
		t.Fatalf("err = %v, typed %q", err, f.prompted())
	}
}

func TestSendRefusesUnknownModeAndOversizedBody(t *testing.T) {
	big := req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)
	big.Body = strings.Repeat("x", 64<<10+1)
	for name, r := range map[string]Request{"unknown mode": req(ccxv1.DeliveryMode(99)), "oversized body": big} {
		f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"working"}}
		_, err := send(newDevin(f), r)
		if connect.CodeOf(err) != connect.CodeInvalidArgument || f.prompted() != nil {
			t.Errorf("%s: err = %v, typed %v", name, err, f.prompted() != nil)
		}
	}
	ok := req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)
	ok.Body = strings.Repeat("x", 64<<10)
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"working"}}
	if _, err := send(newDevin(f), ok); err != nil {
		t.Errorf("a body at the limit: %v", err)
	}
}

// A pane whose status before the send is st.
func panesWith(st string) string {
	return strings.Replace(devinPanes, `"agent":"devin","agent_status":"idle","agent_session":{"value":"excited-giraffe"}`, `"agent":"devin","agent_status":"`+st+`","agent_session":{"value":"excited-giraffe"}`, 1)
}

func TestSendDoesNotTakeADoneLeftFromThePreviousTurnAsStarted(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("done"), screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"done"}}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 2 || got[1].State != ccxv1.SendResponse_STATE_NOT_STARTED {
		t.Fatalf("events = %v, err = %v", got, err)
	}
}

func TestUrgentToAWorkingDevinSaysItWasAlreadyWorking(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"idle"}}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 1 || got[0].State != ccxv1.SendResponse_STATE_SENT || !strings.Contains(got[0].Detail, "was working, reads it at its next break") {
		t.Fatalf("events = %v, err = %v", got, err)
	}
}

func TestSendDoesNotTakeAnEarlierSameHeaderAsSent(t *testing.T) {
	line := "❭ ccx: claude-a1b2c3d4: review 3\n"
	stale := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, before: line, history: line, status: []string{"working"}}
	if _, err := send(newDevin(stale), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)); err == nil || connect.CodeOf(err) != connect.CodeUnknown {
		t.Fatalf("stale header: err = %v", err)
	}
	again := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, before: line, history: line + line, status: []string{"working"}}
	if got, err := send(newDevin(again), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)); err != nil || len(got) != 2 {
		t.Fatalf("second header: events = %v, err = %v", got, err)
	}
}

func TestSendRefusesControlCharactersInTheBody(t *testing.T) {
	for _, body := range []string{"a\x1b[2Kb", "a\x07", "a\rb", "a\u009bb", "a\x9bb", "a\u2028b", "a\u202eb", "a\u200bb"} {
		r := req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)
		r.Body = body
		f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}}
		if _, err := send(newDevin(f), r); connect.CodeOf(err) != connect.CodeInvalidArgument || f.prompted() != nil {
			t.Errorf("%q: err = %v", body, err)
		}
	}
	r := req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)
	r.Body = "tab\there\nnext line 👨\u200d👩\u200d👧 क्\u200dष"
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"working"}}
	if _, err := send(newDevin(f), r); err != nil {
		t.Errorf("tab and newline: %v", err)
	}
}

func TestServiceLogsEachSend(t *testing.T) {
	var lines []string
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox}}
	s := &Service{Devin: newDevin(f), Log: func(format string, a ...any) { lines = append(lines, fmt.Sprintf(format, a...)) }}
	r := req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)
	// later to a working pane is queued, not typed: only if the mode reaches
	// Devin.Send (unspecified would be an after-turn refusal). The wait is
	// TestServiceDeliverPassesTheWaitOn's.
	var got []*ccxv1.SendResponse
	err := s.Deliver(context.Background(), &ccxv1.SendRequest{Target: r.Target, Sender: r.Sender, Summary: r.Summary, Body: r.Body, Mode: ccxv1.DeliveryMode_DELIVERY_MODE_LATER, WaitSeconds: 0}, func(a *ccxv1.SendResponse) error {
		got = append(got, a)
		return nil
	})
	if err != nil || len(got) != 1 || got[0].State != ccxv1.SendResponse_STATE_QUEUED || f.prompted() != nil {
		t.Fatalf("Deliver: acks %v err %v", got, err)
	}
	if len(lines) != 1 || !strings.Contains(lines[0], `to "excited-giraffe" from "claude-a1b2c3d4"`) || !strings.HasSuffix(lines[0], ": STATE_QUEUED") {
		t.Fatalf("log = %q", lines)
	}
}

// Two sends to one pane at once: the second may not look at the box before the
// first has typed, or both see it empty and type into it together.
func TestSendsAreOneAtATime(t *testing.T) {
	var mu sync.Mutex
	var order []string
	inner := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, status: []string{"working"}}
	d := newDevin(inner)
	d.Herdr = func(ctx context.Context, args ...string) ([]byte, error) {
		mu.Lock()
		defer mu.Unlock()
		order = append(order, args[0]+" "+args[1])
		if args[1] == "prompt" {
			// The second send's history must grow past what it saw before.
			inner.history += "❭ ccx: claude-a1b2c3d4: review 3\n"
		}
		out, err := inner.run(ctx, args...)
		if args[1] == "list" {
			mu.Unlock()
			time.Sleep(20 * time.Millisecond)
			mu.Lock()
		}
		return out, err
	}
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i := range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, errs[i] = send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
		}()
	}
	wg.Wait()
	if errs[0] != nil || errs[1] != nil {
		t.Fatalf("sends failed: %v", errs)
	}
	lists := 0
	for _, o := range order {
		if o == "agent prompt" {
			break
		}
		if o == "pane list" {
			lists++
		}
	}
	// Each send looks the pane up twice (found, then again before the last check).
	if lists != 2 {
		t.Fatalf("the second send looked before the first typed: %q", order)
	}
}

func TestNotStartedSaysWhyStatusCouldNotBeRead(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", statusErr: errors.New("herdr pane get: socket gone")}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 2 || got[1].State != ccxv1.SendResponse_STATE_NOT_STARTED || !strings.Contains(got[1].Detail, "socket gone") {
		t.Fatalf("events = %v, err = %v", got, err)
	}
}

func TestSentNeedsTheExactHeaderLine(t *testing.T) {
	// "review 10" sent earlier is not "review 1"; Devin pads the line with spaces.
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, before: "❭ ccx: claude-a1b2c3d4: review 30   \n", history: "❭ ccx: claude-a1b2c3d4: review 30   \n❭ ccx: claude-a1b2c3d4: review 3      \n", status: []string{"working"}}
	if got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)); err != nil || len(got) != 2 {
		t.Fatalf("events = %v, err = %v", got, err)
	}
	g := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 30\n", status: []string{"working"}}
	if _, err := send(newDevin(g), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)); err == nil || connect.CodeOf(err) != connect.CodeUnknown {
		t.Fatalf("a longer summary counted as sent: %v", err)
	}
}

// With the box not in sight (a dialog, or unsent text too tall for the screen),
// the header in the history may be that unsent text: not counted as sent.
func TestABoxOutOfSightIsNotTakenAsSent(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox, "\x1b[1m❭ \x1b[0mAllow"}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"done"}}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err == nil || connect.CodeOf(err) != connect.CodeUnknown || notTyped(err) || len(got) != 0 {
		t.Fatalf("events = %v, err = %v", got, err)
	}
}

func TestStoppingWhileWaitingIsCanceledAndMarkedTyped(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox, typedBox}, history: "", status: []string{"working"}}
	d := newDevin(f)
	d.SentWait = time.Minute
	ctx, cancel := context.WithCancel(context.Background())
	inner := d.Herdr
	d.Herdr = func(c context.Context, args ...string) ([]byte, error) {
		if args[1] == "prompt" {
			cancel()
		}
		return inner(c, args...)
	}
	err := d.Send(ctx, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT), func(*ccxv1.SendResponse) error { return nil })
	if connect.CodeOf(err) != connect.CodeCanceled || notTyped(err) {
		t.Fatalf("err = %v", err)
	}
}

func TestSendRefusesLongOrBrokenLabels(t *testing.T) {
	for name, r := range map[string]Request{
		"long sender":    {Target: "excited-giraffe", Sender: strings.Repeat("s", 41), Summary: "x", Body: "b"},
		"long summary":   {Target: "excited-giraffe", Sender: "s", Summary: strings.Repeat("s", 81), Body: "b"},
		"broken sender":  {Target: "excited-giraffe", Sender: "a\xffb", Summary: "x", Body: "b"},
		"broken summary": {Target: "excited-giraffe", Sender: "s", Summary: "a\xffb", Body: "b"},
		"trailing space": {Target: "excited-giraffe", Sender: "s", Summary: "review 3 ", Body: "b"},
		"leading space":  {Target: "excited-giraffe", Sender: " s", Summary: "x", Body: "b"},
		"bidi override":  {Target: "excited-giraffe", Sender: "claude\u202e", Summary: "x", Body: "b"},
	} {
		f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}}
		if _, err := send(newDevin(f), r); connect.CodeOf(err) != connect.CodeInvalidArgument || f.prompted() != nil {
			t.Errorf("%s: err = %v", name, err)
		}
	}
	r := req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)
	r.Sender, r.Summary = strings.Repeat("f", 40), strings.Repeat("s", 80)
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: " + r.Sender + ": " + r.Summary, status: []string{"working"}}
	if _, err := send(newDevin(f), r); err != nil {
		t.Errorf("labels at the limit: %v", err)
	}
}

func TestALongBodyGetsLongerToShowAsSent(t *testing.T) {
	// With no base wait, only the time given for the body's size lets the
	// box clear after a few looks.
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox, typedBox, typedBox, typedBox, emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"working"}}
	d := newDevin(f)
	d.SentWait = 0
	r := req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)
	r.Body = strings.Repeat("x", 16<<10)
	if got, err := send(d, r); err != nil || len(got) != 2 {
		t.Fatalf("events = %v, err = %v", got, err)
	}
}

func TestStartedStatusesLeftFromBeforeDoNotCount(t *testing.T) {
	// blocked before the prompt, still blocked after: not this message.
	f := &fakeHerdr{panes: panesWith("blocked"), screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"blocked"}}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 2 || got[1].State != ccxv1.SendResponse_STATE_NOT_STARTED {
		t.Fatalf("blocked: events = %v, err = %v", got, err)
	}
	// done before, then idle, then done: the second done is this message's turn.
	g := &fakeHerdr{panes: panesWith("done"), screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"done", "idle", "done"}}
	got, err = send(newDevin(g), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 2 || got[1].State != ccxv1.SendResponse_STATE_WORKING {
		t.Fatalf("done after idle: events = %v, err = %v", got, err)
	}
}

// A herdr read that hangs is cut off by the wait, not by herdr's own timeout.
func TestTheWaitBoundsAHangingHerdrCall(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, status: []string{"working"}}
	d := newDevin(f)
	inner := d.Herdr
	typed := false
	d.Herdr = func(ctx context.Context, args ...string) ([]byte, error) {
		if args[1] == "prompt" {
			typed = true
		}
		if typed && args[1] == "read" {
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return inner(ctx, args...)
	}
	start := time.Now()
	_, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err == nil || connect.CodeOf(err) != connect.CodeUnknown || time.Since(start) > 3*time.Second {
		t.Fatalf("err = %v after %s", err, time.Since(start))
	}
}

// Through the real handler: acks reach the client and the last one is logged.
func TestServiceStreamsAcksAndLogsTheLast(t *testing.T) {
	var lines []string
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"idle", "working"}}
	s := &Service{Devin: newDevin(f), Log: func(format string, a ...any) { lines = append(lines, fmt.Sprintf(format, a...)) }}
	path, h := ccxv1connect.NewMessageServiceHandler(s)
	mux := http.NewServeMux()
	mux.Handle(path, h)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	r := req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)
	stream, err := ccxv1connect.NewMessageServiceClient(srv.Client(), srv.URL).Send(context.Background(), connect.NewRequest(&ccxv1.SendRequest{Target: r.Target, Sender: r.Sender, Summary: r.Summary, Body: r.Body, Mode: r.Mode}))
	if err != nil {
		t.Fatal(err)
	}
	var states []ccxv1.SendResponse_State
	for stream.Receive() {
		states = append(states, stream.Msg().State)
	}
	if stream.Err() != nil || len(states) != 2 || states[1] != ccxv1.SendResponse_STATE_WORKING {
		t.Fatalf("states %v err %v", states, stream.Err())
	}
	if len(lines) != 1 || !strings.HasSuffix(lines[0], ": STATE_WORKING") {
		t.Fatalf("log = %q", lines)
	}
}

// herdr says idle while Devin is still writing; the screen says otherwise.
func TestAfterTurnRefusedWhileTheScreenShowsATurn(t *testing.T) {
	working := fixture(t, "working.ansi")
	f := &fakeHerdr{panes: devinPanes, screens: []string{working}}
	_, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_AFTER_TURN))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "after-turn is refused") || f.prompted() != nil {
		t.Fatalf("err = %v, typed %v", err, f.prompted() != nil)
	}
	// urgent still goes in.
	g := &fakeHerdr{panes: devinPanes, screens: []string{working, emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"working"}}
	if _, err := send(newDevin(g), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)); err != nil {
		t.Fatalf("urgent: %v", err)
	}
}

// The not-typed mark reaches a Connect client over the wire, on a streaming error.
func TestNotTypedMarkCrossesTheWire(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{typedBox}}
	path, h := ccxv1connect.NewMessageServiceHandler(&Service{Devin: newDevin(f)})
	mux := http.NewServeMux()
	mux.Handle(path, h)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	r := req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)
	stream, err := ccxv1connect.NewMessageServiceClient(srv.Client(), srv.URL).Send(context.Background(), connect.NewRequest(&ccxv1.SendRequest{Target: r.Target, Sender: r.Sender, Summary: r.Summary, Body: r.Body, Mode: r.Mode}))
	if err == nil {
		for stream.Receive() {
		}
		err = stream.Err()
	}
	if !notTyped(err) || !strings.Contains(err.Error(), "has text in its input box") {
		t.Fatalf("err = %v, marked %v", err, notTyped(err))
	}
}

func TestMidTurnReadsOnlyTheStatusLineAboveTheBox(t *testing.T) {
	if !midTurn(fixture(t, "working.ansi")) {
		t.Error("working.ansi: not mid-turn")
	}
	for _, name := range []string{"empty.ansi", "typed.ansi", "dialog.ansi", "question.ansi"} {
		if midTurn(fixture(t, name)) {
			t.Errorf("%s: mid-turn", name)
		}
	}
	// The words in the history, not on the status line.
	if midTurn("Typing · 3s (esc twice to interrupt)\nanswer line\n" + box("❭ \x1b[2mplaceholder")) {
		t.Error("history text read as the status line")
	}
}

// herdr says idle while Devin writes; an urgent send then ends at sent like one
// to a working Devin, since its status cannot show this message being picked up.
func TestUrgentToADevinMidTurnOnScreenEndsAtSent(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{fixture(t, "working.ansi"), emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"working"}}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 1 || got[0].State != ccxv1.SendResponse_STATE_SENT || !strings.Contains(got[0].Detail, "was working") {
		t.Fatalf("events = %v, err = %v", got, err)
	}
}

func TestBodyRefusesFormatCharactersButKeepsJoiners(t *testing.T) {
	for _, r := range []rune{'\x1b', '\u00ad', '\u202e', '\u2066', '\ufeff', '\U000E0001', '\U00013430', '\u2028'} {
		if !refusedInBody(r) {
			t.Errorf("%U not refused", r)
		}
	}
	for _, r := range []rune{'\n', '\t', '\u200c', '\u200d', 'a', 'क'} {
		if refusedInBody(r) {
			t.Errorf("%U refused", r)
		}
	}
}

// The box must still be empty after the history read: text that went back into
// the box (or never left it) is not sent.
func TestSentNeedsTheBoxEmptyAfterTheHistoryToo(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox, emptyBox, typedBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"working"}}
	if _, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)); err == nil || connect.CodeOf(err) != connect.CodeUnknown {
		t.Fatalf("err = %v", err)
	}
}

// The box is looked at right before typing: nothing runs between the screen read
// and the prompt.
func TestTheBoxIsReadRightBeforeTyping(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"working"}}
	if _, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)); err != nil {
		t.Fatal(err)
	}
	for i, c := range f.calls {
		if c[1] == "prompt" {
			if prev := f.calls[i-1]; prev[1] != "read" || prev[4] != "visible" {
				t.Fatalf("the call before the prompt was %q", prev)
			}
			return
		}
	}
	t.Fatal("no prompt")
}

func TestASessionThatLeftThePaneIsNotTypedInto(t *testing.T) {
	moved := strings.Replace(devinPanes, `{"pane_id":"w2:p1","agent":"devin","agent_status":"idle","agent_session":{"value":"excited-giraffe"}}`, `{"pane_id":"w9:p1","agent":"devin","agent_status":"idle","agent_session":{"value":"excited-giraffe"}}`, 1)
	f := &fakeHerdr{panes: devinPanes, panesAfter: moved, screens: []string{emptyBox}}
	_, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "moved from pane w2:p1 to pane w9:p1") || f.prompted() != nil || !notTyped(err) {
		t.Fatalf("err = %v, typed %v", err, f.prompted() != nil)
	}
	gone := &fakeHerdr{panes: devinPanes, panesAfter: `{"result":{"panes":[]}}`, screens: []string{emptyBox}}
	if _, err := send(newDevin(gone), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)); connect.CodeOf(err) != connect.CodeNotFound || gone.prompted() != nil {
		t.Fatalf("gone: err = %v", err)
	}
}

func TestHistoryIsReadDeepEnoughForTheBody(t *testing.T) {
	r := req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)
	r.Body = strings.Repeat("line\n", 500)
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"working"}}
	if _, err := send(newDevin(f), r); err != nil {
		t.Fatal(err)
	}
	// 200 + 500 newlines + 2500 bytes / 40
	want := "762"
	for _, n := range f.lines {
		if n != want {
			t.Fatalf("history read with --lines %q, want %s for both reads (%q)", n, want, f.lines)
		}
	}
	if len(f.lines) < 2 {
		t.Fatalf("history reads = %q", f.lines)
	}
}

// The status from the second lookup is the one used: idle when found, working
// right before typing, refuses after-turn.
func TestTheStatusFromTheSecondLookupIsUsed(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, panesAfter: panesWith("working"), screens: []string{emptyBox}}
	_, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_AFTER_TURN))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "after-turn is refused") || f.prompted() != nil {
		t.Fatalf("err = %v", err)
	}
}

func TestParseKeymap(t *testing.T) {
	for _, tc := range []struct {
		name, config string
		want         Keymap
	}{
		{"default", `{"theme_mode":"dark"}`, Keymap{Send: "enter"}},
		{"enter queues, ctrl+enter sends", `{"keymap":{"editor":{"accept_line":"ctrl-enter"},"readbox_input":{"queue_message":"enter"}}}`, Keymap{Queues: true, Send: "ctrl+enter"}},
		{"queue on another key", `{"keymap":{"readbox_input":{"queue_message":"tab"}}}`, Keymap{Send: "enter"}},
		{"case and spaces", `{"keymap":{"editor":{"accept_line":" Ctrl-Enter "},"readbox_input":{"queue_message":"Enter"}}}`, Keymap{Queues: true, Send: "ctrl+enter"}},
		{"blank accept_line", `{"keymap":{"editor":{"accept_line":" "}}}`, Keymap{Send: "enter"}},
	} {
		got, err := parseKeymap([]byte(tc.config))
		if err != nil || got != tc.want {
			t.Errorf("%s: got %+v, %v", tc.name, got, err)
		}
	}
	if _, err := parseKeymap([]byte(`{"keymap":`)); err == nil {
		t.Error("broken config: no error")
	}
}

const queuedHeader = "ccx: claude-a1b2c3d4: review 3"

func queuedScreen(t *testing.T) string {
	return strings.Replace(fixture(t, "queued.ansi"), "ccx: tester: queued sample", queuedHeader, 1)
}

func TestQueuedScreenReadsAsMidTurnWithAnEmptyBox(t *testing.T) {
	s := fixture(t, "queued.ansi")
	if !midTurn(s) || inputBox(s) != inputEmpty || queuedLines(s, "ccx: tester: queued sample") != 1 || queuedLines(s, "ccx: tester: queued") != 0 {
		t.Fatalf("midTurn %v, inputBox %v, queued %d", midTurn(s), inputBox(s), queuedLines(s, "ccx: tester: queued sample"))
	}
	// Indented lines alone, with no queued rule above them, are not a queue.
	if midTurn(strings.Replace(s, "1 queued", "1 thing", 1)) {
		t.Fatal("midTurn without the queued rule")
	}
	// The queue alone says mid-turn, with no status line above it.
	if !midTurn("history\n── 1 queued ──\n○ ccx: a: b\n─────\n❭ box\n─────\n") {
		t.Fatal("midTurn from the queue alone")
	}
	// A blank line in a queued body is still the queue.
	if !midTurn("Running tools · 3s (esc twice to interrupt)\n── 1 queued ──\n○ ccx: a: b\n  one\n\n  three\n─────\n❭ box\n─────\n") {
		t.Fatal("midTurn with a blank line in the queue")
	}
	// A queued rule in the history, above lines that are not queued, is not the queue.
	if midTurn("old (esc twice to interrupt)\n── 1 queued ──\nhistory line\n─────\n❭ box\n─────\n") {
		t.Fatal("midTurn from a queued rule in the history")
	}
}

var enterQueues = func(string) (Keymap, error) { return Keymap{Queues: true, Send: "ctrl+enter"}, nil }

func TestUrgentToAQueueingDevinSendsTheQueueOn(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox, queuedScreen(t)}, history: "❭ " + queuedHeader, status: []string{"working"}, hold: true}
	d := newDevin(f)
	d.Keymap = enterQueues
	got, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 1 || got[0].State != ccxv1.SendResponse_STATE_SENT || !strings.Contains(got[0].Detail, "its queue was sent on now") || strings.Join(f.keys, " ") != "ctrl+enter" {
		t.Fatalf("events = %v, err = %v, keys = %v", got, err, f.keys)
	}
}

func TestAfterTurnToAQueueingDevinLeavesItQueued(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox, queuedScreen(t)}, status: []string{"working"}, hold: true}
	d := newDevin(f)
	d.Keymap = enterQueues
	got, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_AFTER_TURN))
	if err != nil || len(got) != 1 || got[0].State != ccxv1.SendResponse_STATE_SENT || !strings.Contains(got[0].Detail, "queued until its turn ends") || len(f.keys) != 0 {
		t.Fatalf("events = %v, err = %v, keys = %v", got, err, f.keys)
	}
}

func TestAQueueingDevinWhoseTurnEndedTakesItAsIdle(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox}, history: "❭ " + queuedHeader, status: []string{"idle", "working"}}
	d := newDevin(f)
	d.Keymap = enterQueues
	got, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 2 || got[1].State != ccxv1.SendResponse_STATE_WORKING || len(f.keys) != 0 {
		t.Fatalf("events = %v, err = %v, keys = %v", got, err, f.keys)
	}
}

func TestQueuedButNeverShownIsMayHaveBeenSent(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox}, status: []string{"working"}, hold: true}
	d := newDevin(f)
	d.Keymap = enterQueues
	_, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_AFTER_TURN))
	if connect.CodeOf(err) != connect.CodeUnknown || !strings.Contains(err.Error(), "not seen as queued or sent") || len(f.keys) != 0 || notTyped(err) {
		t.Fatalf("err = %v, keys = %v", err, f.keys)
	}
}

func TestUrgentRefusedWhenEnterBothQueuesAndSends(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox}}
	d := newDevin(f)
	d.Keymap = func(string) (Keymap, error) { return Keymap{Queues: true, Send: "enter"}, nil }
	_, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || f.prompted() != nil {
		t.Fatalf("err = %v", err)
	}
}

func TestABrokenKeymapSendsNothing(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox}}
	d := newDevin(f)
	d.Keymap = func(string) (Keymap, error) { return Keymap{}, errors.New("devin config: broken") }
	_, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "devin config: broken") || f.prompted() != nil {
		t.Fatalf("err = %v", err)
	}
	// An idle Devin does not need it.
	idle := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ " + queuedHeader, status: []string{"idle", "working"}}
	d = newDevin(idle)
	d.Keymap = func(string) (Keymap, error) { return Keymap{}, errors.New("devin config: broken") }
	if got, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_AFTER_TURN)); err != nil || len(got) != 2 {
		t.Fatalf("idle: events = %v, err = %v", got, err)
	}
}

// herdr reported done while messages sat queued (#86): the queue on screen still
// says mid-turn, so after-turn is refused under the default keymap.
func TestAQueueOnScreenIsMidTurnWhateverHerdrSays(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("done"), screens: []string{queuedScreen(t)}}
	_, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_AFTER_TURN))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "after-turn is refused") || f.prompted() != nil {
		t.Fatalf("err = %v", err)
	}
}

// The keymap only matters mid-turn: an idle Devin takes Enter as a send.
func TestUrgentToAnIdleDevinIgnoresTheQueueKeymap(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ " + queuedHeader, status: []string{"idle", "working"}}
	d := newDevin(f)
	d.Keymap = func(string) (Keymap, error) { return Keymap{Queues: true, Send: "enter"}, nil }
	got, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 2 || got[1].State != ccxv1.SendResponse_STATE_WORKING {
		t.Fatalf("events = %v, err = %v", got, err)
	}
}

func TestASameHeaderAlreadyQueuedSendsNothing(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{queuedScreen(t)}}
	d := newDevin(f)
	d.Keymap = enterQueues
	_, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "already has a message with this header queued") || f.prompted() != nil {
		t.Fatalf("err = %v", err)
	}
}

func TestUrgentWhoseQueueDoesNotLeaveIsMayHaveBeenSent(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox, queuedScreen(t)}, history: "❭ " + queuedHeader, status: []string{"working"}, hold: true, keysIgnored: true}
	d := newDevin(f)
	d.Keymap = enterQueues
	_, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeUnknown || !strings.Contains(err.Error(), "not seen as sent") || notTyped(err) {
		t.Fatalf("err = %v", err)
	}
}

func TestUrgentWhoseSendKeyFailsSaysItIsQueued(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox, queuedScreen(t)}, status: []string{"working"}, hold: true, keysErr: errors.New("herdr: invalid_key")}
	d := newDevin(f)
	d.Keymap = enterQueues
	_, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeUnknown || !strings.Contains(err.Error(), "queued in pane w2:p1 but sending it on failed") {
		t.Fatalf("err = %v", err)
	}
}

func TestAfterTurnToAQueueingDevinWhoseTurnEndedTakesItAsIdle(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox}, history: "❭ " + queuedHeader, status: []string{"idle", "working"}}
	d := newDevin(f)
	d.Keymap = enterQueues
	got, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_AFTER_TURN))
	if err != nil || len(got) != 2 || got[0].Detail != "pane w2:p1" || got[1].State != ccxv1.SendResponse_STATE_WORKING {
		t.Fatalf("events = %v, err = %v", got, err)
	}
}

// The person sends on a same-header message from the queue after the first history
// read: the screen no longer shows it queued, and its history line must not pass
// for this one before this one shows in the queue.
func TestASameHeaderSentOnBeforeTypingIsNotTakenForThisOne(t *testing.T) {
	line := "❭ " + queuedHeader + "\n"
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox, emptyBox, queuedScreen(t)}, befores: []string{"", line}, history: line + line, status: []string{"working"}, hold: true}
	d := newDevin(f)
	d.Keymap = enterQueues
	got, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 1 || !strings.Contains(got[0].Detail, "its queue was sent on now") || strings.Join(f.keys, " ") != "ctrl+enter" {
		t.Fatalf("events = %v, err = %v, keys = %v", got, err, f.keys)
	}
}

// Text typed into the box while the history was read again is seen before typing.
func TestABoxTypedIntoDuringTheRecountSendsNothing(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox, typedBox}, status: []string{"working"}, hold: true}
	d := newDevin(f)
	d.Keymap = enterQueues
	_, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "has text in its input box") || f.prompted() != nil {
		t.Fatalf("err = %v", err)
	}
}

func TestAFailedRecountSendsNothing(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox}, befores: []string{"", "ERR"}, status: []string{"working"}, hold: true}
	d := newDevin(f)
	d.Keymap = enterQueues
	_, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeUnavailable || f.prompted() != nil || !notTyped(err) {
		t.Fatalf("err = %v", err)
	}
}

// A same-header line that left the read window before the recount is not counted,
// and this message alone in the history after sending is seen as sent.
func TestALineThatLeftTheWindowBeforeTheRecountDoesNotHideThisOne(t *testing.T) {
	line := "❭ " + queuedHeader + "\n"
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox, emptyBox, queuedScreen(t)}, befores: []string{line, ""}, history: line, status: []string{"working"}, hold: true}
	d := newDevin(f)
	d.Keymap = enterQueues
	got, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 1 || !strings.Contains(got[0].Detail, "its queue was sent on now") || strings.Join(f.keys, " ") != "ctrl+enter" {
		t.Fatalf("events = %v, err = %v, keys = %v", got, err, f.keys)
	}
}

func TestAFailedScreenReadAfterTheRecountSendsNothing(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox, "ERR"}, status: []string{"working"}, hold: true}
	d := newDevin(f)
	d.Keymap = enterQueues
	_, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeUnavailable || f.prompted() != nil || !notTyped(err) {
		t.Fatalf("err = %v", err)
	}
}

func procWith(argvs ...string) string {
	var ps []string
	for _, a := range argvs {
		ps = append(ps, `{"argv":`+a+`,"cwd":"/work"}`)
	}
	return `{"result":{"process_info":{"foreground_processes":[` + strings.Join(ps, ",") + `]}}}`
}

func TestConfigPathComesFromThePanesDevin(t *testing.T) {
	for _, tc := range []struct {
		name, proc, want string
	}{
		{"none", procWith(`["devin","--permission-mode","dangerous"]`), ""},
		{"absolute", procWith(`["devin","--config","/etc/d.json"]`), "/etc/d.json"},
		{"relative to its cwd", procWith(`["devin","--config","cfg/d.json"]`), "/work/cfg/d.json"},
		{"with =", procWith(`["devin","--config=/etc/e.json"]`), "/etc/e.json"},
		{"the binary the launcher started", procWith(`["zsh"]`, `["/opt/devin/bin/devin","--config","/etc/f.json","acp"]`), "/etc/f.json"},
		{"another program's flag beside devin", procWith(`["vim","--config","/etc/x.json"]`, `["devin"]`), ""},
		{"in the prompt after --", procWith(`["devin","--","--config","/etc/x.json"]`), ""},
		{"flag without a value", procWith(`["devin","--config"]`), ""},
		{"a process with no argv", procWith(`[]`, `["devin","--config","/etc/g.json"]`), "/etc/g.json"},
		{"the binary's absolute path over the launcher's relative one", procWith(`["devin","--config","q.json"]`, `["/opt/devin/bin/devin","--config","/elsewhere/q.json","acp"]`), "/elsewhere/q.json"},
		{"a relative path with no cwd beside an absolute one", `{"result":{"process_info":{"foreground_processes":[{"argv":["devin","--config","q.json"]},{"argv":["devin","--config","/abs/q.json"]}]}}}`, "/abs/q.json"},
		{"the first relative path when none is absolute", procWith(`["devin","--config","a.json"]`, `["devin","--config","b.json"]`), "/work/a.json"},
		{"a relative path with no cwd before one with a cwd", `{"result":{"process_info":{"foreground_processes":[{"argv":["devin","--config","a.json"]},{"argv":["devin","--config","b.json"],"cwd":"/w"}]}}}`, "/w/b.json"},
	} {
		f := &fakeHerdr{proc: tc.proc}
		got, err := newDevin(f).configPath(context.Background(), pane{ID: "w2:p1"})
		if err != nil || got != tc.want {
			t.Errorf("%s: got %q, %v; want %q", tc.name, got, err, tc.want)
		}
	}
	for _, tc := range []struct{ name, proc, want string }{
		{"broken process-info", "not json", "process-info"},
		{"no devin process", procWith(`["vim","--config","/etc/x.json"]`), "lists no devin process"},
		{"relative --config with no cwd", `{"result":{"process_info":{"foreground_processes":[{"argv":["devin","--config","d.json"]}]}}}`, "no cwd"},
		{"the first of several with no cwd", `{"result":{"process_info":{"foreground_processes":[{"argv":["devin","--config","first.json"]},{"argv":["devin","--config","second.json"]}]}}}`, `"first.json"`},
	} {
		if _, err := newDevin(&fakeHerdr{proc: tc.proc}).configPath(context.Background(), pane{ID: "w2:p1"}); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: err = %v", tc.name, err)
		}
	}
	// A failed herdr call says which call failed.
	if _, err := newDevin(&fakeHerdr{procErr: errors.New("herdr pane: exit status 1")}).configPath(context.Background(), pane{ID: "w2:p1"}); err == nil || !strings.Contains(err.Error(), "herdr pane process-info: herdr pane") {
		t.Errorf("failed herdr: err = %v", err)
	}
}

func TestSendReadsTheKeymapOfThePanesConfig(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox, queuedScreen(t)}, status: []string{"working"}, hold: true, proc: procWith(`["devin","--config","d.json"]`)}
	d := newDevin(f)
	var read []string
	d.Keymap = func(path string) (Keymap, error) {
		read = append(read, path)
		return Keymap{Queues: true, Send: "ctrl+enter"}, nil
	}
	got, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_AFTER_TURN))
	if err != nil || len(got) != 1 || !strings.Contains(got[0].Detail, "queued until its turn ends") || strings.Join(read, " ") != "/work/d.json" {
		t.Fatalf("events = %v, err = %v, read = %q", got, err, read)
	}
}

func TestAFailedProcessInfoSendsNothing(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox}, procErr: errors.New("herdr pane process-info: gone")}
	d := newDevin(f)
	d.Keymap = enterQueues
	_, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "process-info") || f.prompted() != nil || !notTyped(err) {
		t.Fatalf("err = %v", err)
	}
}

func TestReadKeymapFromANamedOrTheDefaultFile(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	// No default file: Devin's default keymap.
	if km, err := ReadKeymap(""); err != nil || km != (Keymap{Send: "enter"}) {
		t.Fatalf("default without a file: %+v, %v", km, err)
	}
	// A named file that is not there is an error, not the default.
	if _, err := ReadKeymap(dir + "/missing.json"); err == nil {
		t.Fatal("missing named file: no error")
	}
	named := dir + "/d.json"
	if err := os.WriteFile(named, []byte(`{"keymap":{"editor":{"accept_line":"alt-s"},"readbox_input":{"queue_message":"enter"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if km, err := ReadKeymap(named); err != nil || km != (Keymap{Queues: true, Send: "alt+s"}) {
		t.Fatalf("named file: %+v, %v", km, err)
	}
	if err := os.MkdirAll(dir+"/.config/devin", 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir+"/.config/devin/config.json", []byte(`{"keymap":{"readbox_input":{"queue_message":"enter"},"editor":{"accept_line":"ctrl-enter"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if km, err := ReadKeymap(""); err != nil || km != (Keymap{Queues: true, Send: "ctrl+enter"}) {
		t.Fatalf("default file: %+v, %v", km, err)
	}
}

// The keymap is asked of herdr after the screen read; text typed meanwhile into a
// working Devin's box is seen on a screen read again before typing.
func TestABoxTypedIntoWhileTheKeymapIsReadSendsNothing(t *testing.T) {
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox, typedBox}, status: []string{"working"}}
	d := newDevin(f)
	d.Keymap = func(string) (Keymap, error) { return Keymap{Send: "enter"}, nil }
	_, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "has text in its input box") || f.prompted() != nil {
		t.Fatalf("err = %v", err)
	}
}

// sessionsOf is `herdr session list --json` (herdr 0.9.5) with each name running
// unless it ends in "!".
func sessionsOf(names ...string) string {
	var out []string
	for _, n := range names {
		running := !strings.HasSuffix(n, "!")
		n = strings.TrimSuffix(n, "!")
		out = append(out, fmt.Sprintf(`{"name":%q,"default":%t,"running":%t,"socket_path":"/s/%s","session_dir":"/d/%s"}`, n, n == "default", running, n, n))
	}
	return `{"sessions":[` + strings.Join(out, ",") + `]}`
}

func TestATargetOnAnotherServerIsSentOnThatServer(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"idle", "working"},
		sessions: sessionsOf("default", "TakashiAihara.ccx", "TakashiAihara.fuda!"), on: "TakashiAihara.ccx"}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 2 || got[0].GetDetail() != "pane w2:p1 (herdr server TakashiAihara.ccx)" {
		t.Fatalf("acks %v err %v", got, err)
	}
	// Every call on the pane names its server; a server that is not running is not asked.
	for i, c := range f.calls {
		cmd := strings.Join(c, " ")
		switch {
		case cmd == "session list --json":
			if f.servers[i] != "" {
				t.Errorf("session list on %q", f.servers[i])
			}
		case f.servers[i] == "TakashiAihara.fuda" || f.servers[i] == "":
			t.Errorf("%s on %q", cmd, f.servers[i])
		case cmd != "pane list" && f.servers[i] != "TakashiAihara.ccx":
			t.Errorf("%s on %q, not the pane's server", cmd, f.servers[i])
		}
	}
	if f.prompted() == nil {
		t.Fatal("not typed")
	}
}

func TestOnlyTheDefaultServerKeepsTheOldDetail(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"idle", "working"},
		sessions: sessionsOf("default"), on: "default"}
	got, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 2 || got[0].GetDetail() != "pane w2:p1" {
		t.Fatalf("acks %v err %v", got, err)
	}
}

func TestServersThatCannotBeListedLeaveHerdrsOwnChoice(t *testing.T) {
	for name, sessions := range map[string]string{"no session list": "", "none running": sessionsOf("default!"), "not JSON": "nope"} {
		f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"idle", "working"}, sessions: sessions}
		if _, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		for i, s := range f.servers {
			if s != "" {
				t.Errorf("%s: %s on %q", name, strings.Join(f.calls[i], " "), s)
			}
		}
	}
}

func TestTheSameTargetOnTwoServersIsRefused(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, other: devinPanes, screens: []string{emptyBox}, sessions: sessionsOf("default", "TakashiAihara.ccx"), on: "TakashiAihara.ccx"}
	_, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "2 herdr panes") || !strings.Contains(err.Error(), "herdr server TakashiAihara.ccx") || f.prompted() != nil || !notTyped(err) {
		t.Fatalf("err = %v", err)
	}
}

func TestAServerThatDoesNotAnswer(t *testing.T) {
	// The target is found on another server: it is sent.
	f := &fakeHerdr{panes: devinPanes, other: "ERR", screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"idle", "working"},
		sessions: sessionsOf("default", "TakashiAihara.ccx"), on: "TakashiAihara.ccx"}
	if _, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)); err != nil {
		t.Fatalf("found elsewhere: %v", err)
	}
	// Found nowhere: the target may be on the one that did not answer, so not not-found.
	g := &fakeHerdr{panes: `{"result":{"panes":[]}}`, other: "ERR", screens: []string{emptyBox}, sessions: sessionsOf("default", "TakashiAihara.ccx"), on: "TakashiAihara.ccx"}
	_, err := send(newDevin(g), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeUnavailable || !strings.Contains(err.Error(), "herdr server default") || !notTyped(err) {
		t.Fatalf("found nowhere: err = %v", err)
	}
	// Found nowhere, every server answered: not found, naming where it looked.
	h := &fakeHerdr{panes: `{"result":{"panes":[]}}`, screens: []string{emptyBox}, sessions: sessionsOf("default", "TakashiAihara.ccx"), on: "TakashiAihara.ccx"}
	_, err = send(newDevin(h), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeNotFound || !strings.Contains(err.Error(), "on herdr servers default, TakashiAihara.ccx") {
		t.Fatalf("not found: err = %v", err)
	}
}

func TestAPaneThatMovedServerIsNotTypedInto(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, sessions: sessionsOf("default", "TakashiAihara.ccx"), on: "TakashiAihara.ccx"}
	d := newDevin(f)
	inner := d.Herdr
	var mu sync.Mutex
	lists := 0
	d.Herdr = func(ctx context.Context, args ...string) ([]byte, error) {
		// On the second look the same pane id shows on default instead.
		mu.Lock()
		if strings.Join(args, " ") == "session list --json" {
			lists++
		}
		second := lists > 1
		mu.Unlock()
		switch strings.Join(args, " ") {
		case "--session default pane list":
			if second {
				return []byte(devinPanes), nil
			}
		case "--session TakashiAihara.ccx pane list":
			if second {
				return []byte(`{"result":{"panes":[]}}`), nil
			}
		}
		return inner(ctx, args...)
	}
	_, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "moved from pane w2:p1 (herdr server TakashiAihara.ccx) to pane w2:p1") || f.prompted() != nil {
		t.Fatalf("err = %v", err)
	}
}

func TestSubcommandSkipsTheServer(t *testing.T) {
	if got := subcommand([]string{"--session", "a.b", "pane", "list"}); got != "pane" {
		t.Errorf("got %q", got)
	}
	if got := subcommand([]string{"agent", "read"}); got != "agent" {
		t.Errorf("got %q", got)
	}
}

func TestValidServerIsHerdrsRule(t *testing.T) {
	for name, want := range map[string]bool{
		"TakashiAihara.ccx": true, "a_b-c.d": true, strings.Repeat("a", 64): true,
		"": false, ".": false, "..": false, "a/b": false, "a b": false, "--x": true, strings.Repeat("a", 65): false, "ä": false,
	} {
		if got := ValidServer(name); got != want {
			t.Errorf("ValidServer(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestAListThatFailsOnceIsNotAMove(t *testing.T) {
	// The first find lists default by name, the second cannot list the servers: the same pane, not a move.
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"idle", "working"}}
	d := newDevin(f)
	inner := d.Herdr
	listedSessions := 0
	d.Herdr = func(ctx context.Context, args ...string) ([]byte, error) {
		switch strings.Join(args, " ") {
		case "session list --json":
			if listedSessions++; listedSessions == 1 {
				return []byte(sessionsOf("default")), nil
			}
			return nil, errors.New("herdr session: exit status 1")
		}
		if len(args) > 1 && args[0] == "--session" && args[1] == "default" {
			args = args[2:]
		}
		return inner(ctx, args...)
	}
	if _, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)); err != nil {
		t.Fatal(err)
	}
	if !sameServer("", "default") || sameServer("", "TakashiAihara.ccx") {
		t.Error("sameServer")
	}
}

func TestAWorkingDevinOnAnotherServerIsSentOnThatServer(t *testing.T) {
	// The working path's own calls (pane process-info, the recount, send-keys) go to the pane's server too:
	// the fake fails any call on the pane made elsewhere.
	f := &fakeHerdr{panes: panesWith("working"), screens: []string{emptyBox, queuedScreen(t)}, history: "❭ " + queuedHeader, status: []string{"working"}, hold: true,
		sessions: sessionsOf("default", "TakashiAihara.ccx"), on: "TakashiAihara.ccx"}
	d := newDevin(f)
	d.Keymap = enterQueues
	got, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err != nil || len(got) != 1 || got[0].Detail != "pane w2:p1 (herdr server TakashiAihara.ccx); was working, its queue was sent on now" || strings.Join(f.keys, " ") != "ctrl+enter" {
		t.Fatalf("events = %v, err = %v, keys = %v", got, err, f.keys)
	}
	seen := map[string]bool{}
	for i, c := range f.calls {
		if f.servers[i] == "TakashiAihara.ccx" {
			seen[strings.Join(c[:2], " ")] = true
		}
	}
	for _, want := range []string{"pane process-info", "pane send-keys", "agent read", "agent prompt"} {
		if !seen[want] {
			t.Errorf("%s was not asked on the pane's server", want)
		}
	}
}

func TestNotFoundSaysWhenTheServersCouldNotBeListed(t *testing.T) {
	f := &fakeHerdr{panes: `{"result":{"panes":[]}}`, screens: []string{emptyBox}}
	_, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeNotFound || !strings.Contains(err.Error(), "herdr did not list its servers") {
		t.Fatalf("err = %v", err)
	}
	for _, unread := range []string{"{}", `{"sessions":null}`} {
		u := &fakeHerdr{panes: `{"result":{"panes":[]}}`, screens: []string{emptyBox}, sessions: unread}
		if _, err := send(newDevin(u), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)); !strings.Contains(fmt.Sprint(err), "herdr did not list its servers") {
			t.Errorf("%s: err = %v", unread, err)
		}
	}
	if got := unlisted(false, "TakashiAihara.ccx"); !strings.Contains(got, "only herdr server TakashiAihara.ccx, where it was found before") {
		t.Errorf("unlisted with a known server: %q", got)
	}
	g := &fakeHerdr{panes: `{"result":{"panes":[]}}`, screens: []string{emptyBox}, sessions: sessionsOf("default"), on: "default"}
	_, err = send(newDevin(g), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if connect.CodeOf(err) != connect.CodeNotFound || strings.Contains(err.Error(), "did not list") {
		t.Fatalf("listed: err = %v", err)
	}
}

func TestAfterTypingTheErrorNamesTheServer(t *testing.T) {
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, prompt: errors.New("herdr agent: exit status 1: agent_blocked"),
		sessions: sessionsOf("TakashiAihara.ccx"), on: "TakashiAihara.ccx"}
	_, err := send(newDevin(f), req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT))
	if err == nil || !strings.Contains(err.Error(), "pane w2:p1 (herdr server TakashiAihara.ccx)") || !strings.Contains(err.Error(), "agent_blocked") {
		t.Fatalf("err = %v", err)
	}
}

func TestTheRecheckKeepsLookingOnTheServerItFoundTheTargetOn(t *testing.T) {
	// The second find cannot list the servers: it looks on the pane's server, not on herdr's own choice alone.
	f := &fakeHerdr{panes: devinPanes, screens: []string{emptyBox}, history: "❭ ccx: claude-a1b2c3d4: review 3", status: []string{"idle", "working"},
		sessions: sessionsOf("default", "TakashiAihara.ccx"), on: "TakashiAihara.ccx"}
	d := newDevin(f)
	inner := d.Herdr
	var mu sync.Mutex
	lists := 0
	d.Herdr = func(ctx context.Context, args ...string) ([]byte, error) {
		if strings.Join(args, " ") == "session list --json" {
			mu.Lock()
			lists++
			n := lists
			mu.Unlock()
			if n > 1 {
				return nil, errors.New("herdr session: exit status 1")
			}
		}
		return inner(ctx, args...)
	}
	if got, err := send(d, req(ccxv1.DeliveryMode_DELIVERY_MODE_URGENT)); err != nil || got[0].GetDetail() != "pane w2:p1 (herdr server TakashiAihara.ccx)" {
		t.Fatalf("acks %v err %v", got, err)
	}
}

func TestTheServersAreAskedAtOnce(t *testing.T) {
	// Two servers that each take 200ms to list cost one wait, not two.
	f := &fakeHerdr{panes: devinPanes, sessions: sessionsOf("a.one", "a.two", "TakashiAihara.ccx"), on: "TakashiAihara.ccx"}
	d := newDevin(f)
	inner := d.Herdr
	d.Herdr = func(ctx context.Context, args ...string) ([]byte, error) {
		if len(args) > 3 && args[0] == "--session" && args[1] != "TakashiAihara.ccx" && args[2] == "pane" {
			time.Sleep(200 * time.Millisecond)
		}
		return inner(ctx, args...)
	}
	t0 := time.Now()
	if _, err := d.find(context.Background(), "excited-giraffe", ""); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(t0); took >= 380*time.Millisecond {
		t.Fatalf("find took %s", took)
	}
}
