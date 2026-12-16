package main

import (
	"encoding/json"
	"os"
	"sync"
)

// Contacts is the id => name cache, kept in the state directory so names
// survive restarts (encrypted messages carry ids, not names).
type Contacts struct {
	mu    sync.Mutex
	names map[string]string
	path  string
	dirty bool
}

func NewContacts(path string) *Contacts {
	c := &Contacts{names: map[string]string{}, path: path}
	if path == "" {
		return c
	}
	if data, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(data, &c.names)
		if c.names == nil {
			c.names = map[string]string{}
		}
	}
	return c
}

func (c *Contacts) Name(id string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.names[id]
}

// Set stores a name and reports whether it changed.
func (c *Contacts) Set(id, name string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.names[id] == name {
		return false
	}
	c.names[id] = name
	c.dirty = true
	return true
}

// Save writes the cache when it changed (0600: names are private data).
func (c *Contacts) Save() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.dirty || c.path == "" {
		return nil
	}
	data, err := json.Marshal(c.names)
	if err != nil {
		return err
	}
	tmp := c.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, c.path); err != nil {
		return err
	}
	c.dirty = false
	return nil
}
