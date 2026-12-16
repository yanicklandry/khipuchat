package main

import (
	"strconv"
	"strings"

	"go.mau.fi/mautrix-meta/pkg/messagix/table"
	"go.mau.fi/whatsmeow/proto/waConsumerApplication"
	"go.mau.fi/whatsmeow/proto/waMediaTransport"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

// PendingImage is an image still to download before its message is written.
type PendingImage struct {
	Key    string // file name stem, unique per message and image
	Mime   string
	Width  int64
	Height int64
	URL    string                                      // unencrypted thread: plain HTTPS CDN URL
	FB     *waMediaTransport.WAMediaTransport_Integral // encrypted chat: decrypted by whatsmeow
}

// Pending is a message record plus the images it still needs.
type Pending struct {
	Rec    Record
	Images []PendingImage
}

func threadType(oneToOne bool) string {
	if oneToOne {
		return "private"
	}
	return "group"
}

// ContactRecords reads contact names from a table and records new or changed ones.
func ContactRecords(tbl *table.LSTable, contacts *Contacts) []Record {
	var out []Record
	add := func(id int64, name string) {
		key := strconv.FormatInt(id, 10)
		if id != 0 && name != "" && contacts.Set(key, name) {
			out = append(out, Record{Kind: "contact", ContactID: key, Name: name})
		}
	}
	for _, c := range tbl.LSVerifyContactRowExists {
		add(c.GetFBID(), c.GetName())
	}
	for _, c := range tbl.LSDeleteThenInsertContact {
		add(c.GetFBID(), c.GetName())
	}
	return out
}

// ThreadRecords reads the threads a table inserts. A one-to-one thread's key is
// the other person's id, so its name falls back to that contact's name.
func ThreadRecords(tbl *table.LSTable, contacts *Contacts) []Record {
	var out []Record
	for _, t := range tbl.LSDeleteThenInsertThread {
		key := strconv.FormatInt(t.ThreadKey, 10)
		oneToOne := t.ThreadType.IsOneToOne()
		name := t.ThreadName
		if name == "" && oneToOne {
			name = contacts.Name(key)
		}
		out = append(out, Record{Kind: "thread", ThreadID: key, ThreadType: threadType(oneToOne), Name: name})
	}
	return out
}

func isImageBlob(a *table.LSInsertBlobAttachment) bool {
	switch a.AttachmentType {
	case table.AttachmentTypeImage, table.AttachmentTypeAnimatedImage, table.AttachmentTypeEphemeralImage:
		return true
	}
	return strings.HasPrefix(a.AttachmentMimeType, "image/") || strings.HasPrefix(a.PreviewUrlMimeType, "image/")
}

// TableMessages converts the messages a table inserts or upserts (unencrypted
// threads). Unsent and admin messages are skipped.
func TableMessages(tbl *table.LSTable, selfID int64, contacts *Contacts) []Pending {
	upsert, insert := tbl.WrapMessages()
	all := append([]*table.WrappedMessage{}, insert...)
	for _, u := range upsert {
		all = append(all, u.Messages...)
	}
	var out []Pending
	for _, m := range all {
		if m == nil || m.LSInsertMessage == nil || m.IsUnsent || m.IsAdminMessage || m.MessageId == "" {
			continue
		}
		sender := strconv.FormatInt(m.SenderId, 10)
		p := Pending{Rec: Record{
			Kind:        "message",
			ThreadID:    strconv.FormatInt(m.ThreadKey, 10),
			MessageID:   m.MessageId,
			SenderID:    sender,
			SenderName:  contacts.Name(sender),
			IsFromMe:    m.SenderId == selfID,
			Text:        m.Text,
			TimestampMs: m.TimestampMs,
			ReplyTo:     m.ReplySourceId,
		}}
		for i, a := range m.BlobAttachments {
			if !isImageBlob(a) {
				p.Rec.Other = "attachment"
				continue
			}
			url := a.PreviewUrl
			if url == "" {
				url = a.PlayableUrl
			}
			mime := a.PreviewUrlMimeType
			if mime == "" {
				mime = a.AttachmentMimeType
			}
			if url != "" {
				p.Images = append(p.Images, PendingImage{Key: imageKey(m.MessageId, i), Mime: mime, Width: a.PreviewWidth, Height: a.PreviewHeight, URL: url})
			}
		}
		if len(m.Stickers) > 0 {
			p.Rec.Other = "sticker"
		}
		if p.Rec.Text == "" && len(p.Images) == 0 && p.Rec.Other == "" {
			continue
		}
		out = append(out, p)
	}
	return out
}

// FBMessageRecord converts one decrypted Messenger E2EE message. ok is false for
// events with nothing to archive (reactions, edits, receipts, protocol data).
func FBMessageRecord(evt *events.FBMessage, contacts *Contacts) (p Pending, ok bool) {
	consumer := evt.GetConsumerApplication()
	if consumer == nil {
		return p, false
	}
	content := consumer.GetPayload().GetContent()
	if content == nil {
		return p, false
	}
	chat := evt.Info.Chat
	sender := evt.Info.Sender.User
	p.Rec = Record{
		Kind:        "message",
		ThreadID:    chat.User,
		ThreadType:  threadType(chat.Server != types.GroupServer),
		MessageID:   evt.Info.ID,
		SenderID:    sender,
		SenderName:  contacts.Name(sender),
		IsFromMe:    evt.Info.IsFromMe,
		TimestampMs: evt.Info.Timestamp.UnixMilli(),
		E2EE:        true,
	}
	if q := evt.FBApplication.GetMetadata().GetQuotedMessage(); q != nil {
		p.Rec.ReplyTo = q.GetStanzaID()
	}
	switch c := content.GetContent().(type) {
	case *waConsumerApplication.ConsumerApplication_Content_MessageText:
		p.Rec.Text = c.MessageText.GetText()
	case *waConsumerApplication.ConsumerApplication_Content_ExtendedTextMessage:
		p.Rec.Text = c.ExtendedTextMessage.GetText().GetText()
	case *waConsumerApplication.ConsumerApplication_Content_ImageMessage:
		p.Rec.Text = c.ImageMessage.GetCaption().GetText()
		decoded, err := c.ImageMessage.Decode()
		if err != nil || decoded.GetIntegral().GetTransport() == nil {
			p.Rec.Other = "image"
			break
		}
		wa := decoded.GetIntegral().GetTransport()
		p.Images = append(p.Images, PendingImage{
			Key:    imageKey(evt.Info.ID, 0),
			Mime:   wa.GetAncillary().GetMimetype(),
			Width:  int64(decoded.GetAncillary().GetWidth()),
			Height: int64(decoded.GetAncillary().GetHeight()),
			FB:     wa.GetIntegral(),
		})
	case *waConsumerApplication.ConsumerApplication_Content_StickerMessage:
		p.Rec.Other = "sticker"
	case *waConsumerApplication.ConsumerApplication_Content_VideoMessage:
		p.Rec.Other = "video"
	case *waConsumerApplication.ConsumerApplication_Content_AudioMessage:
		p.Rec.Other = "audio"
	case *waConsumerApplication.ConsumerApplication_Content_DocumentMessage:
		p.Rec.Other = "file"
	case *waConsumerApplication.ConsumerApplication_Content_ViewOnceMessage:
		p.Rec.Other = "view_once"
	case *waConsumerApplication.ConsumerApplication_Content_LocationMessage,
		*waConsumerApplication.ConsumerApplication_Content_LiveLocationMessage:
		p.Rec.Other = "location"
	default:
		return p, false
	}
	if p.Rec.Text == "" && len(p.Images) == 0 && p.Rec.Other == "" {
		return p, false
	}
	return p, true
}

// imageKey is a safe file name stem for one image of one message.
func imageKey(messageID string, index int) string {
	var b strings.Builder
	for _, r := range messageID {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteRune('_')
		}
	}
	return b.String() + "_" + strconv.Itoa(index)
}

// ExtFromMime maps an image mime type to a file extension.
func ExtFromMime(mime string) string {
	switch mime {
	case "image/png":
		return "png"
	case "image/gif":
		return "gif"
	case "image/webp":
		return "webp"
	}
	return "jpg"
}
