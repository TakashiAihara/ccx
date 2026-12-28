// Command ccx-agent is the resident agent, one process per machine, run as the
// invoking user (never root, #90). It is a modular monolith (ADR 0002): one
// binary, role subcommands, its jobs (collect / carry / persistence) as separate
// internal modules that each toggle on and off in config.
//
//	ccx-agent hook     thin: read a hook payload from stdin, hand it to the running
//	                   ccx-agent over the local socket, exit. Wired into Claude Code hooks.
//	ccx-agent serve    resident: run every enabled concern until stopped.
//	ccx-agent channel  per session: the MCP channel server Claude Code spawns
//	                   over stdio. Pushes what serve sends it (docs/design/heartbeat.md).
//	ccx-agent status   ask the running serve about one session (AgentService).
//	ccx-agent render   the same for a statusline, with its input on stdin (SessionService).
//
// In #90 only the collect concern is built (hooks → center). Carry (#23) and
// persistence (#20) slot into the same runner when built.
//
// One concern is not a toggle: resume (#261) runs whenever collect does, a hub
// is http(s), and the ccx CLI is there to open a session with. Mark (the marks
// asked for from another machine) runs whenever resume does.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/encoding/protojson"

	"github.com/TakashiAihara/ccx/apps/agent/internal/api"
	"github.com/TakashiAihara/ccx/apps/agent/internal/channel"
	"github.com/TakashiAihara/ccx/apps/agent/internal/collect"
	"github.com/TakashiAihara/ccx/apps/agent/internal/concern"
	"github.com/TakashiAihara/ccx/apps/agent/internal/heartbeat"
	"github.com/TakashiAihara/ccx/apps/agent/internal/livetranscript"
	"github.com/TakashiAihara/ccx/apps/agent/internal/mark"
	"github.com/TakashiAihara/ccx/apps/agent/internal/message"
	"github.com/TakashiAihara/ccx/apps/agent/internal/resume"
	"github.com/TakashiAihara/ccx/packages/core/config"
	ccxv1 "github.com/TakashiAihara/ccx/packages/proto/gen/go/ccx/v1"
)

// version is stamped by the release (-ldflags "-X main.version=...") with the same
// version as the ccx CLI in that release: both come from one tag of one repo.
var version = "0.0.0-dev"

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) == 0 {
		usage()
		return 2
	}

	switch args[0] {
	case "hook":
		return cmdHook()
	case "devin-hook":
		return cmdDevinHook(os.Stdin, os.Stdout)
	case "serve":
		return cmdServe()
	case "channel":
		return cmdChannel()
	case "status":
		return cmdStatus(args[1:])
	case "render":
		return cmdRender(args[1:], os.Stdin)
	case "version", "--version":
		fmt.Println(version)
		return 0
	case "-h", "--help", "help":
		usage()
		return 0
	default:
		fmt.Fprintf(os.Stderr, "ccx-agent: unknown command %q\n\n", args[0])
		usage()
		return 2
	}
}

// cmdHook is the thin path. It resolves only the paths it needs and returns
// fast. It never fails the session: collect.Hook always returns 0.
func cmdHook() int {
	cfg, err := config.Load()
	if err != nil {
		// Even a broken config must not fail a session's hook. Fall back to the
		// default spool location so the event is still captured.
		home, herr := os.UserHomeDir()
		if herr != nil {
			// No home either — nowhere sensible to spool. Do not fail the session
			// over it; the socket may still be reachable at its default path.
			return collect.Hook("", os.TempDir()+"/ccx-spool", os.Stdin)
		}
		return collect.Hook("", filepath.Join(home, ".ccx", "spool"), os.Stdin)
	}
	return collect.Hook(cfg.SocketPath, cfg.SpoolDir, os.Stdin)
}

// devinHookBudget bounds the whole devin-hook: Devin waits for it before the
// turn goes on, and a missing agent must not hold the turn.
const devinHookBudget = 2 * time.Second

// cmdDevinHook is Devin's hook. Like hook it always exits 0: a down agent never
// fails Devin's turn; the acks and later messages are simply not there.
func cmdDevinHook(in io.Reader, out io.Writer) int {
	payload, err := io.ReadAll(io.LimitReader(in, 1<<20))
	if err != nil || !message.Wanted(payload) {
		return 0
	}
	ctx, cancel := context.WithTimeout(context.Background(), devinHookBudget)
	defer cancel()
	res, err := api.MessageClient(config.APISocket()).DevinHook(ctx, connect.NewRequest(&ccxv1.DevinHookRequest{Payload: payload}))
	if err != nil {
		fmt.Fprintf(os.Stderr, "ccx-agent devin-hook: %v\n", err)
		return 0
	}
	fmt.Fprint(out, res.Msg.GetOutput())
	return 0
}

func cmdServe() int {
	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintf(os.Stderr, "ccx-agent: config: %v\n", err)
		return 1
	}

	logger := func(format string, a ...any) { log.Printf(format, a...) }

	// Before assemble logs the startup line, so a supervisor that signals on
	// seeing it gets a clean shutdown.
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// Keep the decisions in assemble, where the tests see them (#257): nothing
	// drives cmdServe itself with a Config, so a check added here goes untested.
	concerns, err := assemble(cfg, logger)
	if err != nil {
		fmt.Fprintf(os.Stderr, "ccx-agent: %v\n", err)
		return 1
	}

	if err := concern.Run(ctx, logger, concerns...); err != nil {
		fmt.Fprintf(os.Stderr, "ccx-agent: %v\n", err)
		return 1
	}
	return 0
}

// assemble builds the enabled concerns (ADR 0002) and logs the one startup line
// that says which of them serve runs. Only collect is built in #90; carry and
// persistence append here the same way when they exist. It is apart from
// cmdServe so a test can hand it a Config without starting any concern (#257);
// building collect still creates its spool directory.
func assemble(cfg config.Config, logger func(string, ...any)) ([]concern.Concern, error) {
	var concerns []concern.Concern
	msgs := &message.Service{Devin: message.NewDevin(), Machine: cfg.Machine, User: cfg.User, Log: logger}
	srv := &api.Server{ClaudeHome: claudeHome(), Messages: msgs}
	var wakers wakeAll
	// What the reaper hands to collect's spool when collect is on.
	var reapRecord func([]byte) error
	// Messages to and from other machines (#138) go through the center. It keys
	// them by machine and user, as resume does, so both are needed.
	if config.IsHTTP(cfg.HubURL) && collect.CheckOrigin(cfg) == nil {
		r := message.NewRelay(message.NewCenter(cfg.HubURL, cfg.HubToken), cfg.Machine, cfg.User)
		r.Deliver, r.Log = msgs.Deliver, logger
		msgs.Relay = r
		concerns = append(concerns, r)
		wakers = append(wakers, r)
	}
	// Without a machine or a user name the center refuses every event, and collect
	// would only fill the spool's dead/ (#126). Turn it off
	// and keep the rest: heartbeat and the API do not need them. The live transcript
	// goes with it (it rides on collect), and `ccx agent status` then reports
	// ccx-agent as not running, since that is the hook socket it probes.
	if err := collect.CheckOrigin(cfg); cfg.Concerns.Collect && err != nil {
		logger("collect off (and the live transcript with it): %v", err)
		cfg.Concerns.Collect = false
	} else if cfg.Concerns.Collect {
		c, err := collect.New(cfg, logger)
		if err != nil {
			return nil, fmt.Errorf("collect: %w", err)
		}
		concerns = append(concerns, c)
		srv.Collect = c
		reapRecord = func(p []byte) error {
			return c.AppendEvent(ccxv1.Producer_PRODUCER_CCX_AGENT_REAPED, p)
		}
		// The live transcript (#120, docs/design/live-transcript.md) appends each
		// running session's transcript.jsonl to the store through the center.
		// collect hands it the hook payloads after the ack, so the hook's own path
		// is unchanged.
		var lt *livetranscript.Sync
		if l := startLiveTranscript(cfg, logger); l != nil {
			concerns = append(concerns, l)
			lt = l
		}
		// Resume (#261): what runs here is a fact only this machine knows, and
		// the center's ask is answered by the same ccx CLI a person would run.
		var rs *resume.Resume
		if r := startResume(cfg, logger); r != nil {
			concerns = append(concerns, r)
			rs = r
			// Marks asked for from elsewhere are set by the same CLI, under the same
			// Claude homes, so this concern is there when resume is.
			m := mark.New(mark.NewCenter(cfg.HubURL, cfg.HubToken), cfg.Machine, cfg.User, r.HomeFor, mark.CommandRunner(resume.FindCCX()), logger)
			concerns = append(concerns, m)
			wakers = append(wakers, r, m)
		}
		// One observer, both of them: the live transcript follows each running
		// session's transcript, and resume learns the Claude home a session runs
		// under. Each only needs the payload, and either may be off.
		c.Observe(func(p []byte) {
			if lt != nil {
				lt.Notify(p)
			}
			if rs != nil {
				rs.Notice(p)
			}
		})
	}
	if cfg.Heartbeat.Err != nil {
		logger("heartbeat off: %v", cfg.Heartbeat.Err)
	}
	if cfg.APIURLErr != nil {
		logger("api url ignored: %v", cfg.APIURLErr)
	}
	if cfg.Reap.Err != nil {
		logger("reap off: %v", cfg.Reap.Err)
	}
	if cfg.Concerns.Heartbeat && cfg.Heartbeat.Interval > 0 {
		h := heartbeat.New(cfg, logger)
		h.Record = reapRecord
		concerns = append(concerns, h)
		srv.Heartbeat = h
		// The channel connections it holds are how a message reaches a Claude Code session (#138).
		msgs.Claude = message.NewClaude(h)
		// An expired session is one keepalive has let go of, which is what maxIdle sets.
		if cfg.Reap.Enabled && cfg.Heartbeat.MaxIdle <= 0 {
			logger("reap on but the heartbeat maxIdle is off: only sessions without keepalive will be reaped")
		}
	} else if cfg.Reap.Enabled {
		logger("reap on but the heartbeat concern is off: nothing will be reaped")
	}
	// Not a toggle: it is how a person sees the rest. Its one write (MessageService)
	// is served on the unix socket only.
	if len(wakers) > 0 {
		srv.Waker = wakers
	}
	concerns = append(concerns, api.New(cfg, srv, logger))

	logger("ccx-agent serving (machine=%s user=%s hub=%q collect=%v heartbeat=%v interval=%v default=%v)",
		cfg.Machine, cfg.User, cfg.HubURL, cfg.Concerns.Collect,
		cfg.Concerns.Heartbeat, cfg.Heartbeat.Interval, cfg.Heartbeat.Default)
	return concerns, nil
}

// startLiveTranscript builds the live transcript concern (#120,
// docs/design/live-transcript.md): it appends each running session's
// transcript.jsonl to the store through the center, so the center holds the
// conversation while it runs and a session that dies leaves what it had.
//
// It needs collect — the hook events are what say which sessions are running —
// and an http(s) hub, because the store is the center's object API (#210).
// Returns nil when either is missing; a hub that is not http(s) says why in the
// log, no hub at all stays quiet (there is nothing to sync to). The caller wires
// the payload observer: collect keeps one, and the resume concern wants the same
// payloads.
func startLiveTranscript(cfg config.Config, logger func(string, ...any)) *livetranscript.Sync {
	switch {
	case !cfg.Transcript.Live:
		return nil
	case cfg.HubURL == "":
		return nil
	case !config.IsHTTP(cfg.HubURL):
		logger("live transcript off: the hub is not http(s), so it has no object API to keep transcripts in; neither live sync nor `ccx transcript push` has a store")
		return nil
	}
	origin := &ccxv1.Origin{Machine: cfg.Machine, User: cfg.User}
	return livetranscript.New(
		livetranscript.NewClient(cfg.HubURL, cfg.HubToken, origin, cfg.Transcript.Bucket, cfg.Transcript.Prefix),
		livetranscript.Options{},
		logger,
	)
}

// startResume builds the resume concern (#261): it reports which of this user's
// sessions run on this machine, and opens the ones the center asks for by
// running `ccx session resume`.
//
// It needs collect's origin — the center keys the list and the requests by
// machine and user, so without them it would wedge the way collect would — and
// an http(s) hub. Without the ccx CLI there is nothing to resume with, so the
// concern stays off with the reason in the log rather than failing every
// request the center sends.
func startResume(cfg config.Config, logger func(string, ...any)) *resume.Resume {
	switch {
	case cfg.HubURL == "":
		return nil
	case !config.IsHTTP(cfg.HubURL):
		logger("resume off: the hub is not http(s), so there is no center to report the running sessions to or claim resumes from")
		return nil
	}
	ccxPath := resume.FindCCX()
	if ccxPath == "" {
		logger("resume off: no ccx beside ccx-agent and none on PATH, so there is nothing to run `ccx session resume` with")
		return nil
	}
	apiURL, why := advertisedAPIURL(cfg)
	if why != "" {
		logger("%s", why)
	}
	return resume.New(resume.Options{
		Machine:     cfg.Machine,
		User:        cfg.User,
		DefaultHome: claudeHome(),
		APIURL:      apiURL,
		// Next to the spool: it is this agent's own state, kept across restarts the same way
		HomesFile: filepath.Join(filepath.Dir(cfg.SpoolDir), "claude-homes"),
		Center:    resume.NewCenter(cfg.HubURL, cfg.HubToken),
		Run:       resume.CommandRunner(ccxPath, nil),
		Interval:  time.Minute,
		Poll:      5 * time.Second,
		Now:       time.Now,
		Log:       logger,
	})
}

// advertisedAPIURL is the api url the running list gives the center, or "" with
// the reason. The center wakes this agent at that url with the agent token, so
// it is advertised only when the TCP side it names will actually open.
func advertisedAPIURL(cfg config.Config) (url, why string) {
	if cfg.APIURL == "" {
		return "", ""
	}
	var reason string
	switch {
	case cfg.APIListen == "":
		reason = "no listen"
	// The error first: config empties the token when it refuses one, so checked
	// the other way round a refused token would read as a missing one.
	case cfg.APITokenErr != nil:
		reason = "token error"
	case cfg.APIToken == "":
		reason = "no token"
	default:
		return cfg.APIURL, ""
	}
	return "", fmt.Sprintf("[api] url is set but the API's TCP side will not open (%s), so the center cannot wake this agent", reason)
}

// cmdChannel is the per-session MCP channel server Claude Code spawns over
// stdio. It pushes what ccx-agent serve sends for this session; the deciding
// (when a heartbeat is due) happens in serve. With serve down it still serves
// MCP and keeps retrying: a channel must never fail the session.
func cmdChannel() int {
	sid := os.Getenv("CLAUDE_CODE_SESSION_ID")
	if sid == "" {
		// serve addresses a session by this id. Without one there is nothing to
		// register, and saying so beats sitting silent.
		fmt.Fprintln(os.Stderr, "ccx-agent channel: needs CLAUDE_CODE_SESSION_ID; it is meant to be spawned by Claude Code")
		return 2
	}
	logf := func(f string, a ...any) { fmt.Fprintf(os.Stderr, f+"\n", a...) }

	// No signal handling: Serve blocks on stdin, so a caught SIGTERM would leave
	// the process up. Default termination is what a stdio child wants.
	srv := channel.NewServer("ccx", "0", os.Stdout)
	// Read per send, so changing [message] meta needs no session restart.
	srv.Tools = []channel.Tool{channel.SendTool(sid, claudeHome(), config.MessageMeta, channel.UnixMessageClient(config.APISocket))}
	go func() {
		<-srv.Ready()
		// A broken config must not take the session's MCP server down, and fixing
		// it must not need a session restart: read it again until it loads.
		for said := false; ; time.Sleep(time.Minute) {
			_, err := config.Load()
			if err == nil {
				channel.Relay(context.Background(), config.ChannelSocket, sid, os.Getenv("CLAUDE_CONFIG_DIR"), srv, logf)
				return
			}
			if !said {
				logf("ccx-agent channel: config: %v; not relaying until it loads", err)
				said = true
			}
		}
	}()
	if err := srv.Serve(os.Stdin); err != nil {
		logf("ccx-agent channel: %v", err)
		return 1
	}
	return 0
}

// cmdStatus asks the running serve. With serve down it prints nothing on
// stdout and exits 1: statusline shows nothing rather than a stale value read
// some other way.
func cmdStatus(args []string) int {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	sid := fs.String("session", "", "Claude Code or Devin CLI session id")
	// Accepted and ignored: JSON is the only output. Callers (statusline) spell
	// the format they rely on, so a later human-readable default does not break them.
	fs.Bool("json", false, "print JSON (currently the only output; accepted so callers can say so)")
	timeout := fs.Duration("timeout", 500*time.Millisecond, "give up after this long")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	// Checked here, not left to serve: a caller's mistake must read the same
	// (exit 2) whether or not serve is up.
	if !api.ValidSessionID(*sid) {
		fmt.Fprintf(os.Stderr, "ccx-agent status: --session %q is not a session id\n", *sid)
		return 2
	}
	if *timeout <= 0 {
		fmt.Fprintf(os.Stderr, "ccx-agent status: --timeout %v is not a positive duration\n", *timeout)
		return 2
	}
	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()
	res, err := api.UnixClient(config.APISocket()).GetSessionStatus(ctx, connect.NewRequest(&ccxv1.GetSessionStatusRequest{
		SessionId: *sid, ClaudeHome: os.Getenv("CLAUDE_CONFIG_DIR"),
	}))
	if err != nil {
		fmt.Fprintf(os.Stderr, "ccx-agent status: %v\n", err)
		return 1
	}
	b, err := protojson.MarshalOptions{EmitUnpopulated: true}.Marshal(res.Msg)
	if err != nil {
		fmt.Fprintf(os.Stderr, "ccx-agent status: %v\n", err)
		return 1
	}
	fmt.Println(string(b))
	return 0
}

// cmdRender hands the statusline's stdin to the running serve and prints what
// it answers. As with status, serve down prints nothing on stdout and exits 1, and a
// caller's mistake (the id, the input) is 2 whether or not serve is up.
func cmdRender(args []string, stdin io.Reader) int {
	fs := flag.NewFlagSet("render", flag.ContinueOnError)
	sid := fs.String("session", "", "Claude Code or Devin CLI session id")
	timeout := fs.Duration("timeout", 500*time.Millisecond, "give up after this long")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if !api.ValidSessionID(*sid) {
		fmt.Fprintf(os.Stderr, "ccx-agent render: --session %q is not a session id\n", *sid)
		return 2
	}
	if *timeout <= 0 {
		fmt.Fprintf(os.Stderr, "ccx-agent render: --timeout %v is not a positive duration\n", *timeout)
		return 2
	}
	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()
	type read struct {
		b   []byte
		err error
	}
	// Read aside, so a writer that never closes the pipe is under the timeout too; the
	// process exits right after and takes a stuck read with it.
	got := make(chan read, 1)
	go func() {
		// One byte past the limit tells exactly the limit from more.
		b, err := io.ReadAll(io.LimitReader(stdin, api.MaxStatuslineInput+1))
		got <- read{b, err}
	}()
	var in []byte
	select {
	case r := <-got:
		if r.err != nil {
			fmt.Fprintf(os.Stderr, "ccx-agent render: reading stdin: %v\n", r.err)
			return 1
		}
		in = r.b
	case <-ctx.Done():
		fmt.Fprintf(os.Stderr, "ccx-agent render: stdin was not closed within %v\n", *timeout)
		return 1
	}
	if len(in) > api.MaxStatuslineInput {
		fmt.Fprintf(os.Stderr, "ccx-agent render: stdin is over %d bytes\n", api.MaxStatuslineInput)
		return 2
	}
	if err := api.CheckStatuslineInput(string(in)); err != nil {
		fmt.Fprintf(os.Stderr, "ccx-agent render: %v\n", err)
		return 2
	}
	res, err := api.SessionClient(config.APISocket()).Render(ctx, connect.NewRequest(&ccxv1.RenderRequest{
		SessionId: *sid, ClaudeHome: os.Getenv("CLAUDE_CONFIG_DIR"), StatuslineInput: string(in),
	}))
	if err != nil {
		fmt.Fprintf(os.Stderr, "ccx-agent render: %v\n", err)
		return 1
	}
	b, err := protojson.MarshalOptions{EmitUnpopulated: true}.Marshal(res.Msg)
	if err != nil {
		fmt.Fprintf(os.Stderr, "ccx-agent render: %v\n", err)
		return 1
	}
	fmt.Println(string(b))
	return 0
}

func claudeHome() string {
	if h := os.Getenv("CLAUDE_CONFIG_DIR"); h != "" {
		return h
	}
	h, _ := os.UserHomeDir()
	return filepath.Join(h, ".claude")
}

func usage() {
	fmt.Fprint(os.Stderr, `ccx-agent — ccx resident agent

usage:
  ccx-agent serve    run the resident agent (the enabled concerns)
  ccx-agent hook     forward one hook payload from stdin to the running agent
  ccx-agent devin-hook
                     hand one Devin hook payload to the running agent (question /
                     done acks, later messages); prints what Devin should read
  ccx-agent channel  the per-session MCP channel server (spawned by Claude Code)
  ccx-agent status --session <id> [--json]
                     ask the running serve about one session; prints JSON
  ccx-agent render --session <id> [--timeout <dur>]
                     read the statusline's JSON from stdin (at most 64 KiB), ask the
                     running serve about the session; prints JSON
  ccx-agent version  print the version

ccx-agent runs as your user, never root. See docs for the systemd user unit.

serve's concerns: collect, the live transcript, resume (report the sessions
running here, open the stopped ones the center asks for), mark (set the marks
asked for from elsewhere), the heartbeat, the API.
`)
}

// wakeAll hands the center's one Wake to every concern that claims work from it:
// resume (#261), mark and the message relay (#138).
type wakeAll []interface{ Wake() }

func (w wakeAll) Wake() {
	for _, x := range w {
		x.Wake()
	}
}
