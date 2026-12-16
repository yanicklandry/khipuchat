package main

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mau.fi/mautrix-meta/pkg/messagix/table"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waConsumerApplication"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

// All ids, names and texts below are synthetic.

func TestParseCookiesShapes(t *testing.T) {
	cases := map[string]string{
		"object": `{"c_user":"100","xs":"x1","datr":"d1","presence":"ignored"}`,
		"array":  `[{"name":"c_user","value":"100","domain":".messenger.com"},{"name":"xs","value":"x1"},{"name":"datr","value":"d1"},{"name":"wd","value":"1x1"}]`,
		"header": `c_user=100; xs=x1; datr=d1; wd=1x1`,
	}
	for name, input := range cases {
		got, err := ParseCookies([]byte(input))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got["c_user"] != "100" || got["xs"] != "x1" || got["datr"] != "d1" || len(got) != 3 {
			t.Fatalf("%s: unexpected cookies %v", name, got)
		}
	}
}

func TestParseCookiesMissingNamesOnly(t *testing.T) {
	_, err := ParseCookies([]byte(`{"c_user":"100","xs":"secret-value"}`))
	if err == nil || !strings.Contains(err.Error(), "datr") {
		t.Fatalf("want missing datr, got %v", err)
	}
	if strings.Contains(err.Error(), "secret-value") {
		t.Fatal("error leaks a cookie value")
	}
	if _, err := ParseCookies([]byte("  ")); err == nil {
		t.Fatal("empty file accepted")
	}
	if _, err := ParseCookies([]byte("{not json")); err == nil {
		t.Fatal("broken JSON accepted")
	}
}

func TestTableConversion(t *testing.T) {
	contacts := NewContacts("")
	tbl := &table.LSTable{
		LSVerifyContactRowExists: []*table.LSVerifyContactRowExists{{ContactId: 200, Name: "Test Friend"}},
		LSDeleteThenInsertThread: []*table.LSDeleteThenInsertThread{
			{ThreadKey: 200, ThreadType: table.ONE_TO_ONE},
			{ThreadKey: 900, ThreadType: table.GROUP_THREAD, ThreadName: "Test Group"},
		},
		LSInsertMessage: []*table.LSInsertMessage{
			{ThreadKey: 200, MessageId: "mid.1", SenderId: 200, Text: "hello", TimestampMs: 1700000000000},
			{ThreadKey: 200, MessageId: "mid.2", SenderId: 100, Text: "hi back", TimestampMs: 1700000001000, ReplySourceId: "mid.1"},
			{ThreadKey: 200, MessageId: "mid.3", SenderId: 200, Text: "gone", IsUnsent: true},
			{ThreadKey: 900, MessageId: "mid.4", SenderId: 200, TimestampMs: 1700000002000},
		},
		LSInsertBlobAttachment: []*table.LSInsertBlobAttachment{
			{MessageId: "mid.4", ThreadKey: 900, AttachmentType: table.AttachmentTypeImage, PreviewUrl: "https://cdn.example.test/a.jpg", PreviewUrlMimeType: "image/jpeg", PreviewWidth: 640, PreviewHeight: 480},
		},
	}
	cs := ContactRecords(tbl, contacts)
	if len(cs) != 1 || cs[0].Name != "Test Friend" {
		t.Fatalf("contacts: %+v", cs)
	}
	if again := ContactRecords(tbl, contacts); len(again) != 0 {
		t.Fatal("unchanged contact emitted twice")
	}
	th := ThreadRecords(tbl, contacts)
	if len(th) != 2 || th[0].Name != "Test Friend" || th[0].ThreadType != "private" || th[1].ThreadType != "group" || th[1].Name != "Test Group" {
		t.Fatalf("threads: %+v", th)
	}
	msgs := TableMessages(tbl, 100, contacts)
	byID := map[string]Pending{}
	for _, m := range msgs {
		byID[m.Rec.MessageID] = m
	}
	if _, ok := byID["mid.3"]; ok {
		t.Fatal("unsent message kept")
	}
	if m := byID["mid.1"]; m.Rec.Text != "hello" || m.Rec.IsFromMe || m.Rec.SenderName != "Test Friend" || m.Rec.ThreadID != "200" {
		t.Fatalf("mid.1: %+v", m.Rec)
	}
	if m := byID["mid.2"]; !m.Rec.IsFromMe || m.Rec.ReplyTo != "mid.1" {
		t.Fatalf("mid.2: %+v", m.Rec)
	}
	img := byID["mid.4"]
	if len(img.Images) != 1 || img.Images[0].URL == "" || img.Images[0].Width != 640 {
		t.Fatalf("mid.4: %+v", img)
	}
}

func fbText(chat, sender types.JID, id, text string, fromMe bool) *events.FBMessage {
	return &events.FBMessage{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: chat, Sender: sender, IsFromMe: fromMe, IsGroup: chat.Server == types.GroupServer},
			ID:            id,
			Timestamp:     time.UnixMilli(1700000005000),
		},
		Message: &waConsumerApplication.ConsumerApplication{
			Payload: &waConsumerApplication.ConsumerApplication_Payload{
				Payload: &waConsumerApplication.ConsumerApplication_Payload_Content{
					Content: &waConsumerApplication.ConsumerApplication_Content{
						Content: &waConsumerApplication.ConsumerApplication_Content_MessageText{
							MessageText: &waCommon.MessageText{Text: &text},
						},
					},
				},
			},
		},
	}
}

func TestFBMessageRecord(t *testing.T) {
	contacts := NewContacts("")
	contacts.Set("200", "Test Friend")
	dm := types.NewJID("200", types.MessengerServer)
	p, ok := FBMessageRecord(fbText(dm, dm, "E2EE1", "secret hello", false), contacts)
	if !ok || p.Rec.ThreadID != "200" || p.Rec.ThreadType != "private" || p.Rec.Text != "secret hello" || !p.Rec.E2EE || p.Rec.SenderName != "Test Friend" || p.Rec.TimestampMs != 1700000005000 {
		t.Fatalf("dm: ok=%v %+v", ok, p.Rec)
	}
	group := types.NewJID("555", types.GroupServer)
	p, ok = FBMessageRecord(fbText(group, types.NewJID("100", types.MessengerServer), "E2EE2", "to the group", true), contacts)
	if !ok || p.Rec.ThreadType != "group" || !p.Rec.IsFromMe {
		t.Fatalf("group: ok=%v %+v", ok, p.Rec)
	}
	empty := &events.FBMessage{Info: types.MessageInfo{ID: "x"}}
	if _, ok := FBMessageRecord(empty, contacts); ok {
		t.Fatal("event without content kept")
	}
}

func TestSpoolWritesVersionedLines(t *testing.T) {
	path := filepath.Join(t.TempDir(), "spool.ndjson")
	s, err := OpenSpool(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Write(Record{Kind: "thread", ThreadID: "1"}, Record{Kind: "message", ThreadID: "1", MessageID: "m", Text: "a\nb"}); err != nil {
		t.Fatal(err)
	}
	s.Close()
	info, _ := os.Stat(path)
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("spool mode %v", info.Mode().Perm())
	}
	f, _ := os.Open(path)
	defer f.Close()
	sc := bufio.NewScanner(f)
	n := 0
	for sc.Scan() {
		var r Record
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil || r.V != SpoolVersion {
			t.Fatalf("bad line %q", sc.Text())
		}
		n++
	}
	if n != 2 {
		t.Fatalf("want 2 lines, got %d", n)
	}
}

func TestContactsPersist(t *testing.T) {
	path := filepath.Join(t.TempDir(), "contacts.json")
	c := NewContacts(path)
	c.Set("1", "A Person")
	if err := c.Save(); err != nil {
		t.Fatal(err)
	}
	if NewContacts(path).Name("1") != "A Person" {
		t.Fatal("not persisted")
	}
}

func TestImageKeyIsSafe(t *testing.T) {
	if k := imageKey("mid.$a/b..", 2); strings.ContainsAny(k, "/.$") {
		t.Fatalf("unsafe key %q", k)
	}
}

func TestFillThreadTypes(t *testing.T) {
	b := &Bridge{}
	b.fillThreadTypes([]Record{{Kind: "thread", ThreadID: "900", ThreadType: "group"}}, nil)
	msgs := []Pending{
		{Rec: Record{Kind: "message", ThreadID: "900"}},
		{Rec: Record{Kind: "message", ThreadID: "200"}},
		{Rec: Record{Kind: "message", ThreadID: "300", ThreadType: "private"}},
	}
	b.fillThreadTypes(nil, msgs)
	if msgs[0].Rec.ThreadType != "group" || msgs[1].Rec.ThreadType != "" || msgs[2].Rec.ThreadType != "private" {
		t.Fatalf("unexpected types: %q %q %q", msgs[0].Rec.ThreadType, msgs[1].Rec.ThreadType, msgs[2].Rec.ThreadType)
	}
}
