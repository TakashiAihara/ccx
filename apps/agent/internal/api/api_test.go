package api

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"

	"github.com/TakashiAihara/ccx/apps/agent/internal/collect"
	"github.com/TakashiAihara/ccx/apps/agent/internal/heartbeat"
	"github.com/TakashiAihara/ccx/apps/agent/internal/testsock"
	"github.com/TakashiAihara/ccx/packages/core/config"
	ccxv1 "github.com/TakashiAihara/ccx/packages/proto/gen/go/ccx/v1"
	"github.com/TakashiAihara/ccx/packages/proto/gen/go/ccx/v1/ccxv1connect"
)

const sid = "00000000-0000-4000-8000-000000000001"
const offSid = "00000000-0000-4000-8000-000000000002"

func write(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// The same files session-state.ts writes read back the same way.
func TestReadDeclared(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "sessions", sid)
	write(t, filepath.Join(dir, "archived"), "")
	write(t, filepath.Join(dir, "label"), " fix ci \n")
	write(t, filepath.Join(dir, "task"), "ccx#34\n")
	write(t, filepath.Join(dir, "role"), "worker\n")
	write(t, filepath.Join(dir, "heartbeat"), "on\n")
	write(t, filepath.Join(dir, "meta", "done"), "")
	write(t, filepath.Join(dir, "meta", "note"), " two lines\nkept \n")
	write(t, filepath.Join(dir, "meta", "Upper"), "not a key")
	if err := os.MkdirAll(filepath.Join(dir, "meta", "sub"), 0o755); err != nil {
		t.Fatal(err)
	}

	st, hb, err := ReadDeclared(dir)
	if err != nil {
		t.Fatal(err)
	}
	// A directory named archived is not the flag (Bun.file().exists() is false for it).
	other := t.TempDir()
	if err := os.MkdirAll(filepath.Join(other, "archived"), 0o755); err != nil {
		t.Fatal(err)
	}
	if o, _, _ := ReadDeclared(other); o.Archived {
		t.Error("a directory named archived read as archived")
	}
	// The role rule and its reading, from the table the TS tests read too.
	var cases struct {
		Rule []struct {
			Value string `json:"value"`
			Valid bool   `json:"valid"`
		} `json:"rule"`
		Read []struct {
			File *string `json:"file"`
			Hex  string  `json:"hex"`
			Role string  `json:"role"`
		} `json:"read"`
	}
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "packages", "core", "testdata", "role-cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases.Rule {
		if role.MatchString(c.Value) != c.Valid {
			t.Errorf("role rule on %q: want valid=%v", c.Value, c.Valid)
		}
	}
	for _, c := range cases.Read {
		var content []byte
		switch {
		case c.File != nil:
			content = []byte(*c.File)
		case c.Hex != "":
			if content, err = hex.DecodeString(c.Hex); err != nil {
				t.Fatal(err)
			}
		default:
			t.Fatalf("a read case with neither file nor hex: %+v", c)
		}
		if err := os.WriteFile(filepath.Join(other, "role"), content, 0o644); err != nil {
			t.Fatal(err)
		}
		if o, _, _ := ReadDeclared(other); o.Role != c.Role {
			t.Errorf("role file %q read as %q, want %q", content, o.Role, c.Role)
		}
	}
	if !st.Archived || st.Label != "fix ci" || st.Task != "ccx#34" || st.Role != "worker" || hb != "on" {
		t.Errorf("got archived=%v label=%q task=%q role=%q heartbeat=%q", st.Archived, st.Label, st.Task, st.Role, hb)
	}
	want := map[string]string{"done": "", "note": " two lines\nkept "}
	if len(st.Metadata) != len(want) {
		t.Errorf("metadata = %q, want %q", st.Metadata, want)
	}
	for k, v := range want {
		if got, ok := st.Metadata[k]; !ok || got != v {
			t.Errorf("metadata[%q] = %q (present %v), want %q", k, got, ok, v)
		}
	}

	write(t, filepath.Join(dir, "heartbeat"), "maybe\n")
	if _, hb, _ := ReadDeclared(dir); hb != "" {
		t.Errorf("an unknown heartbeat value read as %q, want empty", hb)
	}
}

// A session nobody declared anything for is empty, not an error.
// label / task / meta read by the table core reads too (#191).
func TestReadDeclaredTextCases(t *testing.T) {
	var cases struct {
		Text []struct {
			File  *string `json:"file"`
			Hex   string  `json:"hex"`
			Value string  `json:"value"`
		} `json:"text"`
		Meta []struct {
			File  *string `json:"file"`
			Hex   string  `json:"hex"`
			Value *string `json:"value"`
		} `json:"meta"`
	}
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "packages", "core", "testdata", "text-cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &cases); err != nil {
		t.Fatal(err)
	}
	content := func(file *string, h string) []byte {
		if file != nil {
			return []byte(*file)
		}
		out, err := hex.DecodeString(h)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "meta"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases.Text {
		for _, name := range []string{"label", "task"} {
			if err := os.WriteFile(filepath.Join(dir, name), content(c.File, c.Hex), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		st, _, err := ReadDeclared(dir)
		if err != nil || st.Label != c.Value || st.Task != c.Value {
			t.Errorf("text %q: label %q task %q err %v, want %q", content(c.File, c.Hex), st.GetLabel(), st.GetTask(), err, c.Value)
		}
		// The state must marshal: a string that is not UTF-8 fails proto.Marshal.
		if _, err := proto.Marshal(st); err != nil {
			t.Errorf("text %q: marshal: %v", content(c.File, c.Hex), err)
		}
	}
	for _, c := range cases.Meta {
		if err := os.WriteFile(filepath.Join(dir, "meta", "k"), content(c.File, c.Hex), 0o600); err != nil {
			t.Fatal(err)
		}
		st, _, err := ReadDeclared(dir)
		got, ok := st.GetMetadata()["k"]
		if err != nil || ok != (c.Value != nil) || (c.Value != nil && got != *c.Value) {
			t.Errorf("meta %q: got %q present=%v err %v, want %v", content(c.File, c.Hex), got, ok, err, c.Value)
		}
	}
}

func TestReadDeclaredMissing(t *testing.T) {
	st, hb, err := ReadDeclared(filepath.Join(t.TempDir(), "nope"))
	if err != nil || st.Archived || st.Label != "" || hb != "" || len(st.Metadata) != 0 {
		t.Errorf("got %v %q %v", st, hb, err)
	}
}

// meta/ that exists but cannot be listed must not read as "no metadata".
func TestReadDeclaredUnreadableMeta(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "meta"), "a file where a directory belongs")
	if _, _, err := ReadDeclared(dir); err == nil {
		t.Error("want an error")
	}
}

func TestRequireBearerEmptyTokenOpensNothing(t *testing.T) {
	h := RequireBearer("", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	for _, header := range []string{"", "Bearer", "Bearer "} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "/", nil)
		req.Header.Set("Authorization", header)
		h.ServeHTTP(rec, req)
		if rec.Code != 401 {
			t.Errorf("empty token, Authorization %q: got %d", header, rec.Code)
		}
	}
}

func TestRequireBearer(t *testing.T) {
	h := RequireBearer("s3cret", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	for _, c := range []struct {
		header string
		want   int
	}{{"", 401}, {"Bearer wrong", 401}, {"s3cret", 401}, {"Basic s3cret", 401}, {"Bearer s3cret", 200}, {"bearer s3cret", 200}, {"Bearer  s3cret", 200}, {" Bearer s3cret ", 200}, {"Bearer s3cretx", 401}} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "/", nil)
		if c.header != "" {
			req.Header.Set("Authorization", c.header)
		}
		h.ServeHTTP(rec, req)
		if rec.Code != c.want {
			t.Errorf("Authorization %q: got %d, want %d", c.header, rec.Code, c.want)
		}
	}
}

func shortDir(t *testing.T) string {
	t.Helper()
	return testsock.Dir(t)
}

func waitDial(t *testing.T, network, addr string) {
	t.Helper()
	for i := 0; i < 100; i++ {
		if c, err := net.Dial(network, addr); err == nil {
			c.Close()
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("%s %s never came up", network, addr)
}

// End to end over the unix socket, with the real concerns behind it: the
// channel registration, the heartbeat's schedule, the spool's backlog, and the
// declared state all come back in one answer.
func TestGetSessionStatusOverUnixSocket(t *testing.T) {
	work := shortDir(t)
	home := filepath.Join(work, "claude")
	now := time.Now().UTC()
	write(t, filepath.Join(home, "projects", "-cwd", sid+".jsonl"),
		`{"type":"user","timestamp":"`+now.Add(-2*time.Minute).Format(time.RFC3339Nano)+`","message":{"content":"hi"}}`+"\n"+
			`{"type":"assistant","timestamp":"`+now.Add(-110*time.Second).Format(time.RFC3339Nano)+`","message":{"content":[]}}`+"\n"+
			`{"type":"user","isMeta":true,"timestamp":"`+now.Add(-90*time.Second).Format(time.RFC3339Nano)+`","message":{"content":"<channel source=\"ccx\" kind=\"heartbeat\">\nheartbeat\n</channel>"}}`+"\n"+
			`{"type":"assistant","timestamp":"`+now.Add(-time.Minute).Format(time.RFC3339Nano)+`","message":{"content":[]}}`+"\n")
	write(t, filepath.Join(home, "sessions", sid, "label"), "lbl\n")
	// A second session declared off: the reason nothing is scheduled shows up.
	write(t, filepath.Join(home, "projects", "-cwd", offSid+".jsonl"),
		`{"type":"assistant","timestamp":"`+now.Add(-time.Minute).Format(time.RFC3339Nano)+`","message":{"content":[]}}`+"\n")
	write(t, filepath.Join(home, "sessions", offSid, "heartbeat"), "off\n")
	write(t, filepath.Join(home, "sessions", sid, "role"), "worker\n")
	write(t, filepath.Join(home, "sessions", sid, "heartbeat"), "on\n")

	cfg := config.Config{
		Machine:           "m",
		User:              "u",
		SpoolDir:          filepath.Join(work, "spool"),
		SocketPath:        filepath.Join(work, "h.sock"),
		ChannelSocketPath: filepath.Join(work, "c.sock"),
		APISocketPath:     filepath.Join(work, "a.sock"),
		// Default on, so offSid reads not_wanted from its own declaration, not
		// from the machine's default.
		Heartbeat: config.Heartbeat{Interval: 50 * time.Minute, Default: true},
	}
	col, err := collect.New(cfg, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	hb := heartbeat.New(cfg, t.Logf)
	srv := &Server{Heartbeat: hb, Collect: col, ClaudeHome: filepath.Join(work, "elsewhere")}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	for _, c := range []interface{ Run(context.Context) error }{col, hb, New(cfg, srv, t.Logf)} {
		go func() { _ = c.Run(ctx) }()
	}
	waitDial(t, "unix", cfg.APISocketPath)
	waitDial(t, "unix", cfg.ChannelSocketPath) // heartbeat reports enabled once its socket is up
	if fi, err := os.Stat(cfg.APISocketPath); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("api socket mode: %v %v", fi, err)
	}

	client := UnixClient(cfg.APISocketPath)
	ask := func() *ccxv1.GetSessionStatusResponse {
		t.Helper()
		res, err := client.GetSessionStatus(context.Background(), connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: sid, ClaudeHome: home}))
		if err != nil {
			t.Fatal(err)
		}
		return res.Msg
	}

	// Before the channel connects: declared, wanted, but no way to beat it.
	// Polled: the socket can accept a dial a moment before the concern marks
	// itself listening.
	got := ask()
	for i := 0; i < 100 && !got.Heartbeat.GetListening(); i++ {
		time.Sleep(10 * time.Millisecond)
		got = ask()
	}
	if got.Declared.GetLabel() != "lbl" || got.Declared.GetRole() != "worker" || got.Heartbeat.GetDeclared() != "on" || !got.Heartbeat.GetEnabled() || !got.Heartbeat.GetListening() ||
		!got.Heartbeat.GetWanted() || got.Heartbeat.GetRegistered() || got.Heartbeat.GetNextAt() != nil {
		t.Errorf("before register: %v", got)
	}
	if !got.Collect.GetEnabled() || got.Collect.GetCenterConfigured() || got.Collect.GetPending() != 0 {
		t.Errorf("collect: %v", got.Collect)
	}

	// A channel registers (with no CLAUDE_CONFIG_DIR of its own the agent would
	// look in the wrong home; the registration carries it).
	waitDial(t, "unix", cfg.ChannelSocketPath)
	conn, err := net.Dial("unix", cfg.ChannelSocketPath)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = json.NewEncoder(conn).Encode(heartbeat.Register{Session: sid, ClaudeHome: home})

	var next time.Time
	for i := 0; i < 100 && next.IsZero(); i++ {
		time.Sleep(20 * time.Millisecond)
		if n := ask().Heartbeat.GetNextAt(); n != nil {
			next = n.AsTime()
		}
	}
	// Due 50m after the last request. The fixture has no parentUuid chain, so
	// the request is dated from the reply (heartbeat's own tests cover the chain).
	if want := now.Add(49 * time.Minute); next.Sub(want).Abs() > time.Millisecond {
		t.Errorf("next_at = %v, want %v", next, want)
	}
	if got := ask().Heartbeat; !got.GetRegistered() || got.GetBeatsSinceReal() != 1 || got.GetIdleReason() != "" {
		t.Errorf("after the channel connected: %v, want registered, 1 beat since the prompt, no idle reason", got)
	}
	offConn, err := net.Dial("unix", cfg.ChannelSocketPath)
	if err != nil {
		t.Fatal(err)
	}
	defer offConn.Close()
	_ = json.NewEncoder(offConn).Encode(heartbeat.Register{Session: offSid, ClaudeHome: home})
	var reason string
	for i := 0; i < 100 && reason == ""; i++ {
		time.Sleep(20 * time.Millisecond)
		res, err := client.GetSessionStatus(context.Background(), connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: offSid, ClaudeHome: home}))
		if err != nil {
			t.Fatal(err)
		}
		reason = res.Msg.Heartbeat.GetIdleReason()
	}
	if reason != heartbeat.IdleNotWanted {
		t.Errorf("declared off: idle_reason = %q, want %q", reason, heartbeat.IdleNotWanted)
	}
	// Asked without a home (curl), a registered session is read from the home
	// its channel registered, not the agent's own.
	res, err := client.GetSessionStatus(context.Background(), connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: sid}))
	if err != nil || res.Msg.Declared.GetLabel() != "lbl" || res.Msg.Heartbeat.GetDeclared() != "on" {
		t.Errorf("no home given: %v %v", res, err)
	}

	// The spool's backlog: a hook event with no center stays.
	if code := collect.Hook(cfg.SocketPath, cfg.SpoolDir, strings.NewReader(`{"x":1}`)); code != 0 {
		t.Fatalf("hook exit %d", code)
	}
	if p := ask().Collect.GetPending(); p != 1 {
		t.Errorf("pending = %d, want 1", p)
	}

	// The channel goes away: the session is no longer registered.
	conn.Close()
	for i := 0; i < 100 && ask().Heartbeat.GetRegistered(); i++ {
		time.Sleep(20 * time.Millisecond)
	}
	if ask().Heartbeat.GetRegistered() {
		t.Error("still registered after the channel closed")
	}

	_, err = client.GetSessionStatus(context.Background(), connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: "../../etc"}))
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Errorf("bad session id: %v", err)
	}
}

// With concerns off, the answer says so instead of failing.
func TestGetSessionStatusConcernsOff(t *testing.T) {
	res, err := (&Server{ClaudeHome: t.TempDir()}).GetSessionStatus(context.Background(),
		connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: sid}))
	if err != nil {
		t.Fatal(err)
	}
	if res.Msg.Heartbeat.GetEnabled() || res.Msg.Collect.GetEnabled() {
		t.Errorf("%v", res.Msg)
	}
}

// A Devin CLI session id (word-word) reads like a Claude Code one; other shapes
// stay refused because the id becomes a path (#373).
func TestGetSessionStatusDevinID(t *testing.T) {
	home := t.TempDir()
	write(t, filepath.Join(home, "sessions", "some-slug", "label"), "x")
	write(t, filepath.Join(home, "sessions", "some-slug", "role"), "impl")
	res, err := (&Server{ClaudeHome: home}).GetSessionStatus(context.Background(),
		connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: "some-slug"}))
	if err != nil || res.Msg.Declared.GetLabel() != "x" || res.Msg.Declared.GetRole() != "impl" {
		t.Fatalf("got %v %v, want label x role impl", res, err)
	}
	if !ValidSessionID("some-slug") {
		t.Error("ValidSessionID(some-slug) = false")
	}
	if _, err := (&Server{ClaudeHome: home}).GetSessionStatus(context.Background(),
		connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: "a-" + strings.Repeat("b", 127)})); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Errorf("a 129-byte id: %v, want invalid_argument", err)
	}
	if !ValidSessionID("a-" + strings.Repeat("b", 126)) {
		t.Error("a 128-byte id is refused")
	}
	for _, bad := range []string{"some", "some-", "-slug", "Some-Slug", "some-slug2", "some/slug", "../x-y", "some-slug-x", "some--slug", "ab12-cd", "a-" + strings.Repeat("b", 127)} {
		if ValidSessionID(bad) {
			t.Errorf("ValidSessionID(%q) = true", bad)
		}
	}
}

// A heartbeat concern that is configured but not listening (its socket could
// not open) is enabled and not listening; what the session wants still shows.
func TestHeartbeatNotListening(t *testing.T) {
	home := t.TempDir()
	write(t, filepath.Join(home, "sessions", sid, "heartbeat"), "on\n")
	hb := heartbeat.New(config.Config{Heartbeat: config.Heartbeat{Interval: 50 * time.Minute}}, t.Logf)
	res, err := (&Server{Heartbeat: hb, ClaudeHome: home}).GetSessionStatus(context.Background(),
		connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: sid, ClaudeHome: home}))
	if err != nil || !res.Msg.Heartbeat.GetEnabled() || res.Msg.Heartbeat.GetListening() || !res.Msg.Heartbeat.GetWanted() {
		t.Errorf("got %v %v, want enabled, not listening, wanted", res, err)
	}
}

// Which home is read: the asked one on the unix side, the agent's own for a
// relative one, and always the agent's own for a remote caller.
func TestClaudeHomeChoice(t *testing.T) {
	own, asked := t.TempDir(), t.TempDir()
	write(t, filepath.Join(own, "sessions", sid, "label"), "own")
	write(t, filepath.Join(asked, "sessions", sid, "label"), "asked")
	for _, c := range []struct {
		remote bool
		home   string
		want   string
	}{{false, asked, "asked"}, {false, "relative/dir", "own"}, {false, "", "own"}, {true, asked, "own"}} {
		res, err := (&Server{ClaudeHome: own, Remote: c.remote}).GetSessionStatus(context.Background(),
			connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: sid, ClaudeHome: c.home}))
		if err != nil || res.Msg.Declared.GetLabel() != c.want {
			t.Errorf("remote=%v home=%q: label %q (%v), want %q", c.remote, c.home, res.Msg.GetDeclared().GetLabel(), err, c.want)
		}
	}
}

// A spool that cannot be read is reported in collect, not as a failed call.
func TestSpoolErrorKeepsTheAnswer(t *testing.T) {
	work := shortDir(t)
	cfg := config.Config{Machine: "m", User: "u", SpoolDir: filepath.Join(work, "spool")}
	col, err := collect.New(cfg, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	write(t, filepath.Join(home, "sessions", sid, "label"), "kept")
	// A partial count: the queue reads (one event), then incoming/ does not.
	// Pending must not carry the half it managed.
	if err := os.WriteFile(filepath.Join(cfg.SpoolDir, "00000000000000000001.pb"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(cfg.SpoolDir, "incoming")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cfg.SpoolDir, "incoming"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	res, err := (&Server{Collect: col, ClaudeHome: home}).GetSessionStatus(context.Background(),
		connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: sid}))
	if err != nil || res.Msg.Declared.GetLabel() != "kept" || res.Msg.Collect.GetSpoolError() == "" || res.Msg.Collect.GetPending() != 0 {
		t.Errorf("got %v %v, want the label and a spool_error", res, err)
	}
}

// The lock outlives garbage collection: a second serve must not take the
// socket from under the running one.
func TestSecondServeRefusedAfterGC(t *testing.T) {
	cfg := config.Config{APISocketPath: filepath.Join(shortDir(t), "a.sock")}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = New(cfg, &Server{}, t.Logf).Run(ctx) }()
	waitDial(t, "unix", cfg.APISocketPath)
	for i := 0; i < 3; i++ {
		runtime.GC()
	}
	sctx, scancel := context.WithTimeout(context.Background(), time.Second)
	defer scancel()
	if err := New(cfg, &Server{}, t.Logf).run(sctx); err == nil || !strings.Contains(err.Error(), "holds") {
		t.Errorf("second serve: %v, want refused by the lock", err)
	}
}

// An API that could not open tries again, rather than staying dead while
// serve looks healthy: once the other serve lets go, this one comes up.
func TestRunRetriesUntilItOpens(t *testing.T) {
	cfg := config.Config{APISocketPath: filepath.Join(shortDir(t), "a.sock")}
	first, stopFirst := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { _ = New(cfg, &Server{}, t.Logf).Run(first); close(done) }()
	waitDial(t, "unix", cfg.APISocketPath)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	var logs []string
	second := New(cfg, &Server{ClaudeHome: t.TempDir()}, func(f string, a ...any) {
		mu.Lock()
		defer mu.Unlock()
		logs = append(logs, fmt.Sprintf(f, a...))
	})
	second.retryAfter = 20 * time.Millisecond
	go func() { _ = second.Run(ctx) }()
	time.Sleep(100 * time.Millisecond) // refused by the lock at least once
	stopFirst()
	<-done

	var err error
	for i := 0; i < 100; i++ {
		if _, err = UnixClient(cfg.APISocketPath).GetSessionStatus(context.Background(),
			connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: sid})); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("the second serve never took over: %v", err)
	}
	// Several refusals by the lock, one line for them; one line when it is up.
	mu.Lock()
	defer mu.Unlock()
	off, up := 0, 0
	for _, l := range logs {
		off += strings.Count(l, "api off")
		up += strings.Count(l, "up again")
	}
	if off != 1 || up != 1 {
		t.Errorf("logs: %q, want one 'api off' and one 'up again'", logs)
	}
}

// A TCP bind that fails (the port still held) is tried again: once the port
// is free the TCP side comes up, while the unix side answered all along.
func TestTCPRetriesItsBind(t *testing.T) {
	holder, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := holder.Addr().String()
	cfg := config.Config{APISocketPath: filepath.Join(shortDir(t), "a.sock"), APIListen: addr, APIToken: "tok"}
	c := New(cfg, &Server{ClaudeHome: t.TempDir()}, t.Logf)
	c.retryAfter = 20 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = c.Run(ctx) }()
	waitDial(t, "unix", cfg.APISocketPath)
	time.Sleep(60 * time.Millisecond) // refused at least once
	holder.Close()

	req := connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: sid})
	req.Header().Set("Authorization", "Bearer tok")
	client := ccxv1connect.NewAgentServiceClient(http.DefaultClient, "http://"+addr)
	for i := 0; i < 100; i++ {
		if _, err = client.GetSessionStatus(context.Background(), req); err == nil {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Errorf("the TCP side never came up after the port was freed: %v", err)
}

// The TCP side answers only with the token, and does not open without one.
func TestTCPListener(t *testing.T) {
	free := func() string {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()
		return ln.Addr().String()
	}

	work := shortDir(t)
	addr := free()
	cfg := config.Config{APISocketPath: filepath.Join(work, "a.sock"), APIListen: addr, APIToken: "tok"}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = New(cfg, &Server{ClaudeHome: work}, t.Logf).Run(ctx) }()
	waitDial(t, "tcp", addr)

	req := func(opts ...connect.ClientOption) error {
		c := ccxv1connect.NewAgentServiceClient(http.DefaultClient, "http://"+addr, opts...)
		_, err := c.GetSessionStatus(context.Background(), connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: sid}))
		return err
	}
	if err := req(); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Errorf("no token: %v", err)
	}
	withToken := connect.WithInterceptors(connect.UnaryInterceptorFunc(func(next connect.UnaryFunc) connect.UnaryFunc {
		return func(ctx context.Context, r connect.AnyRequest) (connect.AnyResponse, error) {
			r.Header().Set("Authorization", "Bearer tok")
			return next(ctx, r)
		}
	}))
	if err := req(withToken); err != nil {
		t.Errorf("with token: %v", err)
	}
	// The TCP side ignores claude_home (TestClaudeHomeChoice covers the reads).
	// The agent's own home answers (so an empty answer cannot pass for it).
	write(t, filepath.Join(work, "sessions", sid, "label"), "own")
	write(t, filepath.Join(work, "evil", "sessions", sid, "label"), "evil")
	c := ccxv1connect.NewAgentServiceClient(http.DefaultClient, "http://"+addr, withToken)
	res, err := c.GetSessionStatus(context.Background(), connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: sid, ClaudeHome: filepath.Join(work, "evil")}))
	if err != nil || res.Msg.Declared.GetLabel() != "own" {
		t.Errorf("claude_home over TCP was honoured: %v %v", res, err)
	}

	// The TCP address is taken: the unix side still answers.
	work3 := shortDir(t)
	cfg3 := config.Config{APISocketPath: filepath.Join(work3, "a.sock"), APIListen: addr, APIToken: "tok"}
	go func() { _ = New(cfg3, &Server{ClaudeHome: work3}, t.Logf).Run(ctx) }()
	waitDial(t, "unix", cfg3.APISocketPath)
	if _, err := UnixClient(cfg3.APISocketPath).GetSessionStatus(context.Background(),
		connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: sid})); err != nil {
		t.Errorf("unix side with the TCP address taken: %v", err)
	}

	// A token config refused (a bad api-token file, a copy of the hub token):
	// the unix side comes up, the TCP side does not, and the log says why.
	work2 := shortDir(t)
	addr2 := free()
	// A token with a refusal beside it must not open TCP either.
	cfg2 := config.Config{APISocketPath: filepath.Join(work2, "a.sock"), APIListen: addr2, APIToken: "tok2", APITokenErr: errors.New("api-token is readable by other users")}
	var mu sync.Mutex
	var logs []string
	logf := func(f string, a ...any) { mu.Lock(); defer mu.Unlock(); logs = append(logs, fmt.Sprintf(f, a...)) }
	go func() { _ = New(cfg2, &Server{ClaudeHome: work2}, logf).Run(ctx) }()
	waitDial(t, "unix", cfg2.APISocketPath)
	if c, err := net.Dial("tcp", addr2); err == nil {
		c.Close()
		t.Error("TCP listener opened with the token refused")
	}
	said := func(s string) bool {
		mu.Lock()
		defer mu.Unlock()
		return strings.Contains(strings.Join(logs, "\n"), s)
	}
	for i := 0; i < 100 && !said("readable by other users"); i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if !said("readable by other users") {
		t.Errorf("logs %q do not say why TCP is closed", logs)
	}

	// The hub token set and no API token: New never reads the hub token, so
	// TCP stays closed (config's own test covers that the hub token is not
	// picked up as the API token).
	work4 := shortDir(t)
	addr4 := free()
	cfg4 := config.Config{APISocketPath: filepath.Join(work4, "a.sock"), APIListen: addr4}
	cfg4.HubToken = "hub-only"
	var mu4 sync.Mutex
	var logs4 []string
	go func() {
		_ = New(cfg4, &Server{ClaudeHome: work4}, func(f string, a ...any) {
			mu4.Lock()
			defer mu4.Unlock()
			logs4 = append(logs4, fmt.Sprintf(f, a...))
		}).Run(ctx)
	}()
	waitDial(t, "unix", cfg4.APISocketPath)
	// The decision is logged; once it is, TCP would already be open if it were going to be.
	said4 := func() bool {
		mu4.Lock()
		defer mu4.Unlock()
		return strings.Contains(strings.Join(logs4, "\n"), "no API token")
	}
	for i := 0; i < 100 && !said4(); i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if !said4() {
		t.Errorf("no log says why TCP is closed: %q", logs4)
	}
	if c, err := net.Dial("tcp", addr4); err == nil {
		c.Close()
		t.Error("TCP listener opened with no API token")
	}
}

type countingWaker struct{ n int }

func (w *countingWaker) Wake() { w.n++ }

// Wake hands the signal to the resume concern and answers at once (#261, D-11).
func TestWakeSignalsTheWaker(t *testing.T) {
	w := &countingWaker{}
	if _, err := (&Server{ClaudeHome: t.TempDir(), Waker: w}).Wake(context.Background(), connect.NewRequest(&ccxv1.WakeRequest{})); err != nil {
		t.Fatal(err)
	}
	if w.n != 1 {
		t.Fatalf("woke %d times, want 1", w.n)
	}
}

// With the resume concern off there is nothing to wake; the caller hears that
// rather than a success that did nothing.
func TestWakeWithResumeOffIsFailedPrecondition(t *testing.T) {
	_, err := (&Server{ClaudeHome: t.TempDir()}).Wake(context.Background(), connect.NewRequest(&ccxv1.WakeRequest{}))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("got %v (code %v), want FailedPrecondition", err, connect.CodeOf(err))
	}
}

// The wake as the center sends it: a raw JSON POST with a Bearer, through the real
// TCP listener and RequireBearer, reaches the Waker once; without the token it does not.
// The port is chosen by the kernel at bind time and read back from the log line,
// so no other process can take it between choosing and binding.
func TestWakeOverTCPAsTheCenterSendsIt(t *testing.T) {
	work := shortDir(t)
	w := &countingWaker{}
	cfg := config.Config{APISocketPath: filepath.Join(work, "a.sock"), APIListen: "127.0.0.1:0", APIToken: "tok-tok-tok-tok-tok"}
	log, listening := tcpAddrFromLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = New(cfg, &Server{ClaudeHome: work, Waker: w}, log).Run(ctx) }()
	var addr string
	select {
	case addr = <-listening:
	case <-time.After(5 * time.Second):
		t.Fatal("the TCP side never logged its address")
	}

	post := func(auth string) int {
		req, _ := http.NewRequest("POST", "http://"+addr+"/ccx.v1.AgentService/Wake", strings.NewReader("{}"))
		req.Header.Set("content-type", "application/json")
		if auth != "" {
			req.Header.Set("authorization", auth)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}
	if code := post(""); code != 401 {
		t.Errorf("no token: %d, want 401", code)
	}
	if code := post("Bearer tok-tok-tok-tok-tok"); code != 200 {
		t.Errorf("with token: %d, want 200", code)
	}
	if w.n != 1 {
		t.Errorf("woke %d times, want 1", w.n)
	}
}

// tcpAddrFromLog returns a log func for a Concern and a channel that receives the
// address of the first "api: listening on <addr>" line it logs.
func tcpAddrFromLog(t *testing.T) (func(string, ...any), <-chan string) {
	t.Helper()
	ch := make(chan string, 1)
	var once sync.Once
	return func(format string, args ...any) {
		msg := fmt.Sprintf(format, args...)
		t.Log(msg)
		if rest, ok := strings.CutPrefix(msg, "api: listening on "); ok {
			addr, _, _ := strings.Cut(rest, " ")
			once.Do(func() { ch <- addr })
		}
	}, ch
}

// echoMessages records what reached it; the handler runs on the server's goroutine.
type echoMessages struct {
	mu   sync.Mutex
	last *ccxv1.SendRequest
}

func (e *echoMessages) Send(_ context.Context, req *connect.Request[ccxv1.SendRequest], stream *connect.ServerStream[ccxv1.SendResponse]) error {
	e.mu.Lock()
	e.last = req.Msg
	e.mu.Unlock()
	return stream.Send(&ccxv1.SendResponse{State: ccxv1.SendResponse_STATE_SENT})
}

func (e *echoMessages) DevinHook(context.Context, *connect.Request[ccxv1.DevinHookRequest]) (*connect.Response[ccxv1.DevinHookResponse], error) {
	return connect.NewResponse(&ccxv1.DevinHookResponse{Output: "hooked"}), nil
}

func (e *echoMessages) got() *ccxv1.SendRequest {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.last
}

func (e *echoMessages) reset() {
	e.mu.Lock()
	e.last = nil
	e.mu.Unlock()
}

// MessageService types into other sessions: the unix socket serves it, the TCP
// side does not, even with the token.
func TestMessageServiceOnlyOnTheUnixSocket(t *testing.T) {
	work := shortDir(t)
	m := &echoMessages{}
	cfg := config.Config{APISocketPath: filepath.Join(work, "a.sock"), APIListen: "127.0.0.1:0", APIToken: "tok-tok-tok-tok-tok"}
	log, listening := tcpAddrFromLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = New(cfg, &Server{ClaudeHome: work, Messages: m}, log).Run(ctx) }()
	var addr string
	select {
	case addr = <-listening:
	case <-time.After(5 * time.Second):
		t.Fatal("the TCP side never logged its address")
	}
	waitDial(t, "unix", cfg.APISocketPath)

	stream, err := ccxv1connect.NewMessageServiceClient(unixHTTP(cfg.APISocketPath), "http://ccx-agent").Send(ctx, connect.NewRequest(&ccxv1.SendRequest{Target: "t", Body: "b"}))
	if err != nil {
		t.Fatal(err)
	}
	var states []ccxv1.SendResponse_State
	for stream.Receive() {
		states = append(states, stream.Msg().State)
	}
	if stream.Err() != nil || len(states) != 1 || states[0] != ccxv1.SendResponse_STATE_SENT || m.got().GetTarget() != "t" {
		t.Fatalf("unix: states %v err %v got %v", states, stream.Err(), m.got())
	}

	// AgentService still answers on the same socket.
	if _, err := UnixClient(cfg.APISocketPath).GetSessionStatus(ctx, connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: sid})); err != nil {
		t.Fatalf("AgentService beside MessageService: %v", err)
	}

	// A body as large as the message package takes fits the unix side's read limit.
	big, err := ccxv1connect.NewMessageServiceClient(unixHTTP(cfg.APISocketPath), "http://ccx-agent").Send(ctx, connect.NewRequest(&ccxv1.SendRequest{Target: "t", Sender: strings.Repeat("s", 120), Summary: strings.Repeat("s", 120), Body: strings.Repeat("b", 64<<10)}))
	if err != nil {
		t.Fatal(err)
	}
	for big.Receive() {
	}
	if big.Err() != nil || len(m.got().GetBody()) != 64<<10 {
		t.Fatalf("64 KiB body: %v", big.Err())
	}

	m.reset()
	withToken := bearer("tok-tok-tok-tok-tok")
	tcp, err := ccxv1connect.NewMessageServiceClient(http.DefaultClient, "http://"+addr, withToken).Send(ctx, connect.NewRequest(&ccxv1.SendRequest{Target: "t", Body: "b"}))
	if err == nil {
		for tcp.Receive() {
		}
		err = tcp.Err()
	}
	if connect.CodeOf(err) != connect.CodeUnimplemented || m.got() != nil {
		t.Fatalf("tcp: err %v, handler reached %v", err, m.got() != nil)
	}
}

// bearer adds the Authorization header to streaming calls too.
func bearer(token string) connect.Option {
	return connect.WithInterceptors(streamBearer(token))
}

type streamBearer string

func (b streamBearer) WrapUnary(next connect.UnaryFunc) connect.UnaryFunc { return next }

func (b streamBearer) WrapStreamingClient(next connect.StreamingClientFunc) connect.StreamingClientFunc {
	return func(ctx context.Context, spec connect.Spec) connect.StreamingClientConn {
		conn := next(ctx, spec)
		conn.RequestHeader().Set("Authorization", "Bearer "+string(b))
		return conn
	}
}

func (b streamBearer) WrapStreamingHandler(next connect.StreamingHandlerFunc) connect.StreamingHandlerFunc {
	return next
}

func TestMessageServiceOffWithoutAHandler(t *testing.T) {
	work := shortDir(t)
	cfg := config.Config{APISocketPath: filepath.Join(work, "a.sock")}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = New(cfg, &Server{ClaudeHome: work}, t.Logf).Run(ctx) }()
	waitDial(t, "unix", cfg.APISocketPath)
	stream, err := ccxv1connect.NewMessageServiceClient(unixHTTP(cfg.APISocketPath), "http://ccx-agent").Send(ctx, connect.NewRequest(&ccxv1.SendRequest{Target: "t", Body: "b"}))
	if err == nil {
		for stream.Receive() {
		}
		err = stream.Err()
	}
	if connect.CodeOf(err) != connect.CodeUnimplemented {
		t.Fatalf("err = %v", err)
	}
}

// Render answers over the unix socket with the declared state in the home it was
// asked about, and names what it can answer: a heartbeat concern that is off is still
// named, and says it is off.
func TestRenderOverUnixSocket(t *testing.T) {
	home := t.TempDir()
	write(t, filepath.Join(home, "sessions", sid, "label"), "render-label-7\n")
	write(t, filepath.Join(home, "sessions", sid, "meta", "render_key"), "v-4417\n")
	write(t, filepath.Join(home, "sessions", sid, "heartbeat"), "off\n")

	for _, c := range []struct {
		name string
		hb   *heartbeat.Concern
	}{
		{"heartbeat on", heartbeat.New(config.Config{Heartbeat: config.Heartbeat{Interval: 50 * time.Minute}}, t.Logf)},
		{"heartbeat off", nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			work := shortDir(t)
			cfg := config.Config{APISocketPath: filepath.Join(work, "a.sock")}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			go func() {
				_ = New(cfg, &Server{Heartbeat: c.hb, ClaudeHome: filepath.Join(work, "elsewhere")}, t.Logf).Run(ctx)
			}()
			waitDial(t, "unix", cfg.APISocketPath)

			res, err := SessionClient(cfg.APISocketPath).Render(ctx, connect.NewRequest(&ccxv1.RenderRequest{
				SessionId: sid, ClaudeHome: home, StatuslineInput: ` {"model":{"id":"m"}} `,
			}))
			if err != nil {
				t.Fatal(err)
			}
			if res.Msg.Declared.GetLabel() != "render-label-7" || res.Msg.Declared.GetMetadata()["render_key"] != "v-4417" {
				t.Errorf("declared = %v", res.Msg.Declared)
			}
			if want := []string{"declared", "heartbeat"}; !slices.Equal(res.Msg.Served, want) {
				t.Errorf("served = %q, want %q", res.Msg.Served, want)
			}
			if res.Msg.Heartbeat.GetEnabled() != (c.hb != nil) || res.Msg.Heartbeat.GetDeclared() != "off" {
				t.Errorf("heartbeat = %v", res.Msg.Heartbeat)
			}
		})
	}
}

func TestRenderRefusesWhatIsNotAJSONObjectOrASessionID(t *testing.T) {
	home := t.TempDir()
	write(t, filepath.Join(home, "sessions", sid, "label"), "x")
	s := &Server{ClaudeHome: home}
	for _, in := range []string{"", "   ", "not json", "[1]", `"s"`, "1", "null", `{"a":`, "{} {}", "{\"a\":\"\xff\"}"} {
		_, err := s.Render(context.Background(), connect.NewRequest(&ccxv1.RenderRequest{SessionId: sid, StatuslineInput: in}))
		if connect.CodeOf(err) != connect.CodeInvalidArgument || !strings.Contains(fmt.Sprint(err), "statusline_input") {
			t.Errorf("input %q: %v, want invalid_argument naming statusline_input", in, err)
		}
	}
	// The input holds paths, and the error ends up in logs.
	if err := CheckStatuslineInput(`{"cwd":"/home/secret-7731",`); err == nil || strings.Contains(err.Error(), "secret-7731") {
		t.Errorf("error = %v, want one that does not quote the input", err)
	}
	_, err := s.Render(context.Background(), connect.NewRequest(&ccxv1.RenderRequest{SessionId: "../../etc", StatuslineInput: "{}"}))
	if connect.CodeOf(err) != connect.CodeInvalidArgument || !strings.Contains(fmt.Sprint(err), "session_id") {
		t.Errorf("bad session id: %v, want invalid_argument naming session_id", err)
	}
}

// SessionService takes in what this machine shows: the TCP side does not serve it, even with
// the token, while AgentService beside it still answers.
func TestSessionServiceOnlyOnTheUnixSocket(t *testing.T) {
	work := shortDir(t)
	cfg := config.Config{APISocketPath: filepath.Join(work, "a.sock"), APIListen: "127.0.0.1:0", APIToken: "tok-tok-tok-tok-tok"}
	log, listening := tcpAddrFromLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = New(cfg, &Server{ClaudeHome: work}, log).Run(ctx) }()
	var addr string
	select {
	case addr = <-listening:
	case <-time.After(5 * time.Second):
		t.Fatal("the TCP side never logged its address")
	}
	waitDial(t, "unix", cfg.APISocketPath)

	_, err := SessionClient(cfg.APISocketPath).Render(ctx, connect.NewRequest(&ccxv1.RenderRequest{
		SessionId: sid, StatuslineInput: `{"pad":"` + strings.Repeat("x", 2*MaxStatuslineInput) + `"}`,
	}))
	if connect.CodeOf(err) != connect.CodeResourceExhausted {
		t.Errorf("a request over the limit: %v, want resource_exhausted", err)
	}

	withToken := connect.WithInterceptors(connect.UnaryInterceptorFunc(func(next connect.UnaryFunc) connect.UnaryFunc {
		return func(ctx context.Context, r connect.AnyRequest) (connect.AnyResponse, error) {
			r.Header().Set("Authorization", "Bearer tok-tok-tok-tok-tok")
			return next(ctx, r)
		}
	}))
	_, err = ccxv1connect.NewSessionServiceClient(http.DefaultClient, "http://"+addr, withToken).Render(ctx,
		connect.NewRequest(&ccxv1.RenderRequest{SessionId: sid, StatuslineInput: "{}"}))
	if connect.CodeOf(err) != connect.CodeUnimplemented {
		t.Errorf("Render over TCP: %v, want unimplemented", err)
	}
	if _, err := ccxv1connect.NewAgentServiceClient(http.DefaultClient, "http://"+addr, withToken).GetSessionStatus(ctx,
		connect.NewRequest(&ccxv1.GetSessionStatusRequest{SessionId: sid})); err != nil {
		t.Errorf("GetSessionStatus over the same TCP listener: %v", err)
	}
}

// later is a time and one line; a first line that is not a time is no mark, and a
// note that breaks the rule reads as no note (packages/core/src/session-state.ts).
func TestReadDeclaredLater(t *testing.T) {
	const at = "2026-12-30T01:02:03.000Z"
	for _, c := range []struct{ body, at, note string }{
		{at + "\nask first\n", at, "ask first"},
		{at + "\n\n", at, ""},
		{at, at, ""},
		{at + "\ntwo\nlines\n", at, ""},
		{at + "\n" + strings.Repeat("あ", 500), at, strings.Repeat("あ", 500)},
		{at + "\n" + strings.Repeat("あ", 501), at, ""},
		{"soon\nask first\n", "", ""},
		{"", "", ""},
	} {
		dir := t.TempDir()
		write(t, filepath.Join(dir, "later"), c.body)
		st, _, err := ReadDeclared(dir)
		if err != nil {
			t.Fatal(err)
		}
		got := ""
		if st.LaterAt != nil {
			got = st.LaterAt.AsTime().Format("2006-01-02T15:04:05.000Z")
		}
		if got != c.at || st.LaterNote != c.note {
			t.Errorf("%.40q read as %q %.40q, want %q %.40q", c.body, got, st.LaterNote, c.at, c.note)
		}
	}
}
