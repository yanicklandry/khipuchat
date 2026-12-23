package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// RequiredCookies are the cookies messagix needs for a Messenger web session.
var RequiredCookies = []string{"c_user", "xs", "datr"}

// KeptCookies are the only cookies read from the owner's file; anything else in it
// is ignored. The stored session also holds the cookies Facebook sets later.
var KeptCookies = map[string]bool{"c_user": true, "xs": true, "datr": true, "fr": true, "sb": true}

// ParseCookies reads cookies in one of three shapes:
//   - a JSON object {"c_user": "...", "xs": "...", "datr": "..."}
//   - a JSON array of browser cookie objects [{"name": "xs", "value": "..."}, ...]
//     (what cookie-export browser extensions write)
//   - a Cookie header string "c_user=...; xs=...; datr=..."
//
// It returns only the cookies in KeptCookies and fails when a required one is
// missing. Error messages name cookies, never values.
func ParseCookies(data []byte) (map[string]string, error) {
	text := strings.TrimSpace(string(data))
	if text == "" {
		return nil, errors.New("the cookie file is empty")
	}
	all := map[string]string{}
	switch text[0] {
	case '{':
		var obj map[string]any
		if err := json.Unmarshal([]byte(text), &obj); err != nil {
			return nil, errors.New("the cookie file starts with { but is not valid JSON")
		}
		for k, v := range obj {
			if s, ok := v.(string); ok {
				all[k] = s
			}
		}
	case '[':
		var arr []map[string]any
		if err := json.Unmarshal([]byte(text), &arr); err != nil {
			return nil, errors.New("the cookie file starts with [ but is not a JSON array of objects")
		}
		for _, c := range arr {
			name, _ := c["name"].(string)
			value, _ := c["value"].(string)
			if name != "" {
				all[name] = value
			}
		}
	default:
		for _, part := range strings.Split(text, ";") {
			name, value, ok := strings.Cut(strings.TrimSpace(part), "=")
			if ok && name != "" {
				all[strings.TrimSpace(name)] = strings.TrimSpace(value)
			}
		}
	}
	kept := map[string]string{}
	for k, v := range all {
		if KeptCookies[k] && v != "" {
			kept[k] = v
		}
	}
	var missing []string
	for _, name := range RequiredCookies {
		if kept[name] == "" {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf("missing required cookies: %s (copy them from facebook.com while signed in)", strings.Join(missing, ", "))
	}
	return kept, nil
}
