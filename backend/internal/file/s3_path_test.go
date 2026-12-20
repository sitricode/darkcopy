package file

import (
	"context"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestCDNObjectPath(t *testing.T) {
	store, err := NewS3Storage("bucket", "us-east-1", "https://origin.example.org", "test", "test")
	if err != nil {
		t.Fatal(err)
	}
	store.SetCustomDomain("cdn.example.org/file/")
	for _, tc := range []struct{ key, escaped string }{
		{"uploads/dami8j5s/What If I Call (Merry Christmas, i miss you) (Slowed).mp3", "uploads/dami8j5s/What%20If%20I%20Call%20%28Merry%20Christmas%2C%20i%20miss%20you%29%20%28Slowed%29.mp3"},
		{"uploads/x/a+b #?%2C 雪.mp3", "uploads/x/a%2Bb%20%23%3F%252C%20%E9%9B%AA.mp3"},
	} {
		for _, public := range []bool{false, true} {
			store.SetIsPublic(public)
			for _, inline := range []bool{false, true} {
				raw, err := store.PresignURL(context.Background(), tc.key, time.Hour, inline)
				if err != nil {
					t.Fatal(err)
				}
				u, err := url.Parse(raw)
				if err != nil {
					t.Fatal(err)
				}
				if u.Host != "cdn.example.org" || u.EscapedPath() != "/file/bucket/"+tc.escaped || u.Fragment != "" {
					t.Errorf("public=%t inline=%t: incorrect path %s", public, inline, u.EscapedPath())
				}
				q := u.Query()
				if public {
					if q.Has("download") == inline || q.Has("X-Amz-Signature") {
						t.Error("unexpected public query")
					}
					continue
				}
				mode := "attachment"
				if inline {
					mode = "inline"
				}
				if q.Get("X-Amz-Signature") == "" || !strings.HasPrefix(q.Get("response-content-disposition"), mode+";") || q.Has("response-content-type") == inline {
					t.Error("missing signature or incorrect response overrides")
				}
			}
		}
	}
}
