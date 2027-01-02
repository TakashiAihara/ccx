// Package api answers AgentService (kaneo ccx#34) and SessionService: what the agent
// knows about a session, for statusline on this host and for agents on other hosts.
//
// One handler, two listeners. The unix socket is always on and guarded by its
// 0600 mode; the TCP listener is off unless an address is configured, and then
// demands the API token (not the hub token: reading an agent must not need the
// center's write credential). One protocol for both, so a field added is added once.
//
// The unix socket also serves MessageService, which types into other sessions, and
// SessionService, which takes in what this machine's sessions show (session.proto). The
// TCP listener serves neither: other hosts can reach it.
package api

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/TakashiAihara/ccx/apps/agent/internal/collect"
	"github.com/TakashiAihara/ccx/apps/agent/internal/declared"
	"github.com/TakashiAihara/ccx/apps/agent/internal/heartbeat"
	"github.com/TakashiAihara/ccx/packages/core/config"
	ccxv1 "github.com/TakashiAihara/ccx/packages/proto/gen/go/ccx/v1"
	"github.com/TakashiAihara/ccx/packages/proto/gen/go/ccx/v1/ccxv1connect"
)

// sessionID is the shape Claude Code (a UUID) or Devin CLI (two words, e.g.
// aback-ring) gives a session; packages/core/src/session-state.ts DEVIN_SESSION_ID
// holds the same rule (change both), there case-insensitive because the CLI
// lowercases before it writes, here lowercase only because the id is used as is.
// The id becomes a path, hence the length cap.
var sessionID = regexp.MustCompile(`^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z]+-[a-z]+)$`)

// MaxStatuslineInput bounds the statusline's JSON (a sampled one is 1252 bytes).
const MaxStatuslineInput = 64 << 10

// ValidSessionID says whether id has that shape.
func ValidSessionID(id string) bool { return len(id) <= 128 && sessionID.MatchString(id) }

// metaKey is packages/core/src/session-state.ts META_KEY (change both): a file
// under meta/ with another name is not a key.
var metaKey = regexp.MustCompile(`^[a-z0-9_][a-z0-9_.-]{0,127}$`)

// role mirrors ROLE in packages/core/src/session-state.ts (and ROLE in
// apps/hub/src/store.ts): one line. A file that does not match, or is not
// UTF-8, reads as no role, as the TS reader does.
var role = regexp.MustCompile(`^[^\p{Cc}\x{2028}\x{2029}]*$`)

func readRole(path string) string {
	r := declared.Text(path)
	if !role.MatchString(r) {
		return ""
	}
	return r
}

// laterNoteMax is LATER_NOTE_MAX of session-state.ts, counted as JavaScript counts.
const laterNoteMax = 500

// readLater reads the later file: when it was said, then one line on what is next.
// Without a time there is no mark; a note that breaks the rule reads as none.
func readLater(text string) (*timestamppb.Timestamp, string) {
	first, note, _ := strings.Cut(text, "\n")
	at, err := time.Parse(time.RFC3339, first)
	if err != nil {
		return nil, ""
	}
	if !role.MatchString(note) || len(utf16.Encode([]rune(note))) > laterNoteMax {
		note = ""
	}
	return timestamppb.New(at), strings.TrimFunc(note, declared.JSSpace)
}

// Server is the AgentService and SessionService handler. Heartbeat and Collect are nil when their
// concern is off; the answer then says so instead of failing.
type Server struct {
	Heartbeat  *heartbeat.Concern
	Collect    *collect.Collect
	ClaudeHome string // the agent's own ~/.claude, for a request that names none
	// Remote ignores the request's claude_home. A caller on another host cannot
	// know this host's CLAUDE_CONFIG_DIR, and honouring it would let any token
	// holder point the agent's reads at any directory.
	Remote bool
	// Waker wakes the concerns that claim work from the center: resume, mark and
	// the message relay. nil when all are off, and then the Wake RPC says so.
	Waker interface{ Wake() }
	// Messages answers MessageService on the unix socket. It writes into other
	// sessions, so the TCP side never serves it (message.proto). nil leaves it off.
	Messages ccxv1connect.MessageServiceHandler
}

// Wake makes resume and the message relay claim now. The center calls it when a
// resume is requested or a message is put for this agent; it answers at once and
// does not wait for the claim.
func (s *Server) Wake(_ context.Context, _ *connect.Request[ccxv1.WakeRequest]) (*connect.Response[ccxv1.WakeResponse], error) {
	if s.Waker == nil {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("resume and the message relay are off on this agent"))
	}
	s.Waker.Wake()
	return connect.NewResponse(&ccxv1.WakeResponse{}), nil
}

func (s *Server) GetSessionStatus(_ context.Context, req *connect.Request[ccxv1.GetSessionStatusRequest]) (*connect.Response[ccxv1.GetSessionStatusResponse], error) {
	declared, hb, err := s.sessionState(req.Msg.GetSessionId(), req.Msg.GetClaudeHome())
	if err != nil {
		return nil, err
	}
	out := &ccxv1.GetSessionStatusResponse{
		Declared:  declared,
		Heartbeat: hb,
		Collect:   &ccxv1.CollectStatus{},
	}
	if s.Collect != nil {
		st, err := s.Collect.Status()
		c := out.Collect
		c.Enabled, c.CenterConfigured, c.Pending = true, st.CenterConfigured, uint32(st.Pending)
		if err != nil {
			// A spool problem is collect's, not the session's: say so here and keep
			// the rest of the answer. A partial count means nothing (agent.proto).
			c.SpoolError, c.Pending = err.Error(), 0
		}
		c.LastForwardedAt, c.LastErrorAt, c.LastError = ts(st.LastForwarded), ts(st.LastErrorAt), st.LastError
	}
	return connect.NewResponse(out), nil
}

// sessionState is what GetSessionStatus and Render share: the declared state and
// the heartbeat's view of one session, read from the registered channel's home, else
// the one the asker named, else the agent's own.
func (s *Server) sessionState(sid, asked string) (*ccxv1.SessionState, *ccxv1.HeartbeatStatus, error) {
	if !ValidSessionID(sid) {
		return nil, nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("session_id %q is not a session id", sid))
	}
	if s.Remote || !filepath.IsAbs(asked) {
		asked = ""
	}
	home := asked
	if home == "" {
		home = s.ClaudeHome
	}
	var hb heartbeat.Status
	if s.Heartbeat != nil {
		hb = s.Heartbeat.Status(sid, asked)
		if hb.Registered {
			// The channel knows its session's home; the asker may not (curl).
			home = hb.Home
		}
	}

	declared, hbDeclared, err := ReadDeclared(filepath.Join(home, "sessions", sid))
	if err != nil {
		return nil, nil, connect.NewError(connect.CodeInternal, err)
	}
	h := &ccxv1.HeartbeatStatus{Declared: hbDeclared}
	if s.Heartbeat != nil {
		h.Enabled, h.Listening, h.Wanted, h.Registered, h.Sent = true, hb.Listening, hb.Wanted, hb.Registered, uint32(hb.Sent)
		h.NextAt, h.LastSentAt = ts(hb.Next), ts(hb.LastSent)
		h.IdleReason, h.BeatsSinceReal = hb.IdleReason, uint32(hb.BeatsSinceReal)
	}
	return declared, h, nil
}

// CheckStatuslineInput refuses what is not one JSON object in UTF-8. The error does not
// quote the input, which holds paths.
func CheckStatuslineInput(in string) error {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal([]byte(in), &obj); err != nil || obj == nil || !utf8.ValidString(in) {
		return errors.New("statusline_input is not a JSON object")
	}
	return nil
}

// Render answers SessionService (unix socket only). statusline_input is checked and
// then dropped: nothing in it is read or stored.
func (s *Server) Render(_ context.Context, req *connect.Request[ccxv1.RenderRequest]) (*connect.Response[ccxv1.RenderResponse], error) {
	if err := CheckStatuslineInput(req.Msg.GetStatuslineInput()); err != nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, err)
	}
	declared, hb, err := s.sessionState(req.Msg.GetSessionId(), req.Msg.GetClaudeHome())
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&ccxv1.RenderResponse{Served: []string{"declared", "heartbeat"}, Declared: declared, Heartbeat: hb}), nil
}

func ts(t time.Time) *timestamppb.Timestamp {
	if t.IsZero() {
		return nil
	}
	return timestamppb.New(t)
}

// ReadDeclared reads a session's declared state the way session-state.ts
// readDeclared does: archived is an empty file, label / task / role / heartbeat are
// text trimmed as JavaScript trims, metadata is meta/<key> with one trailing
// newline removed. A file that is not UTF-8 is absent (proto strings must be
// UTF-8, and core does the same; packages/core/testdata/text-cases.json, #191).
// A meta/ that is there but unreadable is an error, not an empty set.
func ReadDeclared(dir string) (*ccxv1.SessionState, string, error) {
	text := func(name string) string { return declared.Text(filepath.Join(dir, name)) }
	st := &ccxv1.SessionState{Label: text("label"), Task: text("task"), Metadata: map[string]string{}}
	// Bun.file().exists(), which the TS reader uses, is false for a directory.
	if fi, err := os.Stat(filepath.Join(dir, "archived")); err == nil && !fi.IsDir() {
		st.Archived = true
	}
	st.Role = readRole(filepath.Join(dir, "role"))
	st.LaterAt, st.LaterNote = readLater(text("later"))
	hb := text("heartbeat")
	if hb != "on" && hb != "off" {
		hb = ""
	}

	ents, err := os.ReadDir(filepath.Join(dir, "meta"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, "", err
	}
	for _, e := range ents {
		if e.IsDir() || !metaKey.MatchString(e.Name()) {
			continue
		}
		b, err := os.ReadFile(filepath.Join(dir, "meta", e.Name()))
		if err != nil {
			if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.EISDIR) {
				continue
			}
			return nil, "", err
		}
		if !utf8.Valid(b) {
			continue
		}
		st.Metadata[e.Name()] = strings.TrimSuffix(strings.TrimPrefix(string(b), "\uFEFF"), "\n")
	}
	return st, hb, nil
}

// Concern serves AgentService on the configured listeners, and the unix-only services
// on the unix socket.
type Concern struct {
	server     *Server
	socketPath string
	listen     string
	token      string
	log        func(string, ...any)
	lock       *os.File
	tokenErr   error         // why the API token is unusable, if it is
	retryAfter time.Duration // 0 is a minute; tests shorten it
	lastErr    string        // the reason last logged; cleared once the API is up
}

func New(cfg config.Config, srv *Server, log func(string, ...any)) *Concern {
	return &Concern{tokenErr: cfg.APITokenErr, server: srv, socketPath: cfg.APISocketPath, listen: cfg.APIListen, token: cfg.APIToken, log: log}
}

func (c *Concern) Name() string { return "api" }

// maxUnixPath: see the heartbeat concern.
const maxUnixPath = 104

// Run never fails the process: a status API that cannot open must not take
// collect down with it. It tries again every retry when it could not open (the
// lock held by another serve, a path too long) or its listener stopped; a
// reason repeated is logged once until the API is up again. A socket file
// unlinked from under it is not noticed (the listener keeps running); the
// hook and channel sockets share that.
func (c *Concern) Run(ctx context.Context) error {
	for {
		err := c.run(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if msg := fmt.Sprint(err); msg != c.lastErr {
			c.log("api off, retrying every %v: %v", c.retry(), err)
			c.lastErr = msg
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(c.retry()):
		}
	}
}

func (c *Concern) retry() time.Duration {
	if c.retryAfter > 0 {
		return c.retryAfter
	}
	return time.Minute
}

func (c *Concern) run(ctx context.Context) error {
	// The AgentService request is two short strings.
	handler := func(s *Server, local bool) http.Handler {
		path, h := ccxv1connect.NewAgentServiceHandler(s, connect.WithReadMaxBytes(64<<10))
		mux := http.NewServeMux()
		mux.Handle(path, h)
		if local && s.Messages != nil {
			// A message body is free text, so it gets more room than the status asks.
			mux.Handle(ccxv1connect.NewMessageServiceHandler(s.Messages, connect.WithReadMaxBytes(1<<20)))
		}
		if local {
			// Room for the id, the home and the framing around the largest input.
			mux.Handle(ccxv1connect.NewSessionServiceHandler(s, connect.WithReadMaxBytes(2*MaxStatuslineInput)))
		}
		return mux
	}
	server := func(h http.Handler) *http.Server {
		return &http.Server{Handler: h, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: time.Minute}
	}

	ln, err := c.listenUnix()
	if err != nil {
		return err
	}
	defer c.lock.Close()
	defer os.Remove(c.socketPath)
	unix := server(handler(c.server, true))
	if c.lastErr != "" {
		c.log("api: up again on %s", c.socketPath)
		c.lastErr = ""
	}

	// The TCP side runs on its own and never takes the unix side (statusline)
	// down with it. It ends with run.
	tcpCtx, stopTCP := context.WithCancel(ctx)
	defer stopTCP()
	if c.listen != "" {
		if c.token == "" || c.tokenErr != nil {
			// No usable token (none set, or config refused it): TCP is for other
			// hosts, and opening it would only refuse everyone. Say why instead;
			// the unix side stays up.
			why := error(errors.New("no API token (CCX_API_TOKEN or api-token) to require"))
			if c.tokenErr != nil {
				why = c.tokenErr
			}
			c.log("api: not listening on %s: %v", c.listen, why)
		} else {
			remote := *c.server
			remote.Remote = true
			go c.serveTCP(tcpCtx, server(RequireBearer(c.token, handler(&remote, false))))
		}
	}

	// The unix side stopping ends run, and Run opens it again. Serve already
	// retries temporary accept errors, so an error here is the listener gone.
	unixDone := make(chan error, 1)
	go func() { unixDone <- unix.Serve(ln) }()
	select {
	case <-ctx.Done():
		err = nil
	case err = <-unixDone:
		err = fmt.Errorf("unix socket stopped: %w", err)
	}
	_ = unix.Close()
	return err
}

// serveTCP keeps the TCP side up until ctx ends: a bind that fails (the port
// still held after a restart, an interface not up yet at boot) or a listener
// that stops is tried again every retry. A failure reason repeated is logged
// once; each successful bind logs its own line.
func (c *Concern) serveTCP(ctx context.Context, srv *http.Server) {
	last := ""
	for ctx.Err() == nil {
		ln, err := net.Listen("tcp", c.listen)
		if err == nil {
			c.log("api: listening on %s (bearer required)", ln.Addr())
			served := srv
			stop := make(chan struct{})
			go func() {
				select {
				case <-ctx.Done():
					_ = served.Close()
				case <-stop:
				}
			}()
			err = served.Serve(ln)
			close(stop)
			if ctx.Err() != nil {
				return
			}
			// srv was not closed (only ctx closes it), so it can serve again.
		}
		if msg := fmt.Sprint(err); msg != last {
			c.log("api: not listening on %s, retrying every %v: %v", c.listen, c.retry(), err)
			last = msg
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(c.retry()):
		}
	}
}

// listenUnix binds the socket under a lock, as the heartbeat concern does: a
// second serve must not remove the socket the running one listens on.
func (c *Concern) listenUnix() (net.Listener, error) {
	if len(c.socketPath) >= maxUnixPath {
		return nil, fmt.Errorf("api socket path is %d bytes, over the %d-byte unix-socket limit: %s\nset CCX_API_SOCKET to a shorter path",
			len(c.socketPath), maxUnixPath, c.socketPath)
	}
	if err := os.MkdirAll(filepath.Dir(c.socketPath), 0o700); err != nil {
		return nil, err
	}
	lock, err := os.OpenFile(c.socketPath+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	// Kept on c and closed when run returns: an *os.File nobody references is
	// closed by its finalizer, which would drop the lock while serve runs.
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, fmt.Errorf("another ccx-agent serve holds %s.lock: %w", c.socketPath, err)
	}
	if err := os.Remove(c.socketPath); err != nil && !os.IsNotExist(err) {
		lock.Close()
		return nil, err
	}
	ln, err := net.Listen("unix", c.socketPath)
	if err != nil {
		lock.Close()
		return nil, err
	}
	if err := os.Chmod(c.socketPath, 0o600); err != nil {
		ln.Close()
		lock.Close()
		return nil, err
	}
	c.lock = lock
	return ln, nil
}

// RequireBearer refuses a request that does not carry the token. The scheme
// is case-insensitive (RFC 9110 11.1); the token is not.
func RequireBearer(token string, next http.Handler) http.Handler {
	want := []byte(token)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// An empty token would match an empty Bearer: never an open door.
		if len(want) == 0 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		scheme, got, _ := strings.Cut(strings.TrimSpace(r.Header.Get("Authorization")), " ")
		// Whitespace around the token is dropped (RFC 9110 allows 1*SP after the
		// scheme); the token itself has none.
		got = strings.TrimSpace(got)
		if !strings.EqualFold(scheme, "Bearer") || subtle.ConstantTimeCompare([]byte(got), want) != 1 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// SessionClient is a SessionService client over the unix socket.
func SessionClient(socketPath string) ccxv1connect.SessionServiceClient {
	return ccxv1connect.NewSessionServiceClient(unixHTTP(socketPath), "http://ccx-agent")
}

// UnixClient is an AgentService client over the unix socket.
func UnixClient(socketPath string) ccxv1connect.AgentServiceClient {
	// The host is not used; the dialer ignores it.
	return ccxv1connect.NewAgentServiceClient(unixHTTP(socketPath), "http://ccx-agent")
}

// MessageClient is a MessageService client over the unix socket.
func MessageClient(socketPath string) ccxv1connect.MessageServiceClient {
	return ccxv1connect.NewMessageServiceClient(unixHTTP(socketPath), "http://ccx-agent")
}

func unixHTTP(socketPath string) *http.Client {
	return &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
		},
	}}
}
