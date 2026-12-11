package ws

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func offlineSocketPair(t *testing.T) (*SafeConn, *websocket.Conn) {
	t.Helper()
	accepted := make(chan *websocket.Conn, 1)
	upgrader := websocket.Upgrader{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		accepted <- conn
	}))
	t.Cleanup(srv.Close)
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	var peer *websocket.Conn
	select {
	case peer = <-accepted:
	case <-time.After(time.Second):
		conn.Close()
		t.Fatal("upgrade did not complete")
	}
	safe := NewSafeConn(conn)
	t.Cleanup(func() { safe.Close(); peer.Close() })
	_ = safe.SetReadDeadline(time.Now().Add(5 * time.Second))
	_ = peer.SetReadDeadline(time.Now().Add(5 * time.Second))
	_ = peer.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	return safe, peer
}

func TestSafeConnMessageAndJSONRoundTrip(t *testing.T) {
	conn, peer := offlineSocketPair(t)
	if conn.GetConn() == nil {
		t.Fatal("underlying connection missing")
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, []byte("binary")); err != nil {
		t.Fatal(err)
	}
	kind, data, err := peer.ReadMessage()
	if err != nil || kind != websocket.BinaryMessage || string(data) != "binary" {
		t.Fatalf("message = (%d, %q, %v)", kind, data, err)
	}
	if err := peer.WriteJSON(map[string]string{"status": "ok"}); err != nil {
		t.Fatal(err)
	}
	var value map[string]string
	if err := conn.ReadJSON(&value); err != nil || value["status"] != "ok" {
		t.Fatalf("JSON = %v, error = %v", value, err)
	}
	if err := peer.WriteMessage(websocket.TextMessage, []byte("text")); err != nil {
		t.Fatal(err)
	}
	kind, data, err = conn.ReadMessage()
	if err != nil || kind != websocket.TextMessage || string(data) != "text" {
		t.Fatalf("message = (%d, %q, %v)", kind, data, err)
	}
}

func TestSafeConnConcurrentWrites(t *testing.T) {
	conn, peer := offlineSocketPair(t)
	const count = 40
	var wg sync.WaitGroup
	errs := make(chan error, count)
	for i := 0; i < count; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if i%2 == 0 {
				errs <- conn.WriteJSON(i)
			} else {
				errs <- conn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprint(i)))
			}
		}(i)
	}
	seen := make(map[string]bool)
	for i := 0; i < count; i++ {
		_, data, err := peer.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		key := strings.TrimSpace(string(data))
		if seen[key] {
			t.Fatalf("duplicate message %q", key)
		}
		seen[key] = true
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < count; i++ {
		if !seen[fmt.Sprint(i)] {
			t.Fatalf("missing message %d", i)
		}
	}
}

func TestSafeConnClosedConnectionErrors(t *testing.T) {
	conn, _ := offlineSocketPair(t)
	if err := conn.Close(); err != nil {
		t.Fatal(err)
	}
	if err := conn.WriteMessage(websocket.TextMessage, []byte("closed")); err == nil {
		t.Fatal("write after close succeeded")
	}
	if err := conn.WriteJSON("closed"); err == nil {
		t.Fatal("JSON write after close succeeded")
	}
	if _, _, err := conn.ReadMessage(); err == nil {
		t.Fatal("read after close succeeded")
	}
}

func TestSafeConnReadDeadline(t *testing.T) {
	conn, _ := offlineSocketPair(t)
	if err := conn.SetReadDeadline(time.Now().Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := conn.ReadMessage(); err == nil {
		t.Fatal("expired deadline did not fail read")
	}
}
