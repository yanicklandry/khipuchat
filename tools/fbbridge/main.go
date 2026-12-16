// fbbridge: a read-only Facebook Messenger bridge for khipuchat.
//
// It is built on mautrix-meta's messagix package and whatsmeow (both
// AGPL-3.0 / MPL-2.0), so this program is AGPL-3.0 (see LICENSE). khipuchat
// never links it: it reads the NDJSON spool file this program writes.
//
//	fbbridge login  --state-dir DIR --cookies FILE   check cookies, register one E2EE device
//	fbbridge run    --state-dir DIR [--max-seconds N] [--launchd] stay connected, append to DIR/spool.ndjson
//	fbbridge status --state-dir DIR                  print DIR/status.json
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	_ "github.com/mattn/go-sqlite3"
	"github.com/rs/zerolog"
)

const usage = `Usage:
  fbbridge login  --state-dir DIR --cookies FILE
  fbbridge run    --state-dir DIR [--max-seconds N] [--launchd]
  fbbridge status --state-dir DIR`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	cmd := os.Args[1]
	fs := flag.NewFlagSet(cmd, flag.ExitOnError)
	stateDir := fs.String("state-dir", "", "state directory (session, device keys, spool)")
	cookieFile := fs.String("cookies", "", "cookie file (JSON object, JSON array or Cookie header)")
	maxSeconds := fs.Int("max-seconds", 0, "stop after this many seconds (0 = run until stopped)")
	verbose := fs.Bool("verbose", false, "debug logging")
	launchd := fs.Bool("launchd", false, "exit 0 instead of 3 when the session needs the owner, so a KeepAlive agent does not restart it")
	_ = fs.Parse(os.Args[2:])
	if *stateDir == "" {
		fmt.Fprintln(os.Stderr, "--state-dir is required\n"+usage)
		os.Exit(2)
	}
	level := zerolog.InfoLevel
	if *verbose {
		level = zerolog.DebugLevel
	}
	log := zerolog.New(zerolog.ConsoleWriter{Out: os.Stderr, NoColor: true}).Level(level).With().Timestamp().Logger()
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	ctx = log.WithContext(ctx)
	p := Paths{Dir: *stateDir}

	var err error
	switch cmd {
	case "login":
		if *cookieFile == "" {
			fmt.Fprintln(os.Stderr, "--cookies is required\n"+usage)
			os.Exit(2)
		}
		err = Login(ctx, p, *cookieFile, log)
	case "run":
		err = Run(ctx, p, time.Duration(*maxSeconds)*time.Second, log)
	case "status":
		var data []byte
		data, err = os.ReadFile(p.Status())
		if err == nil {
			fmt.Println(string(data))
		}
	default:
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "fbbridge:", err)
		// 3 = needs the owner (logged out or checkpoint): a supervisor must not restart it.
		if state, permanent := classify(err); permanent {
			fmt.Fprintln(os.Stderr, "fbbridge: state", state, "- sign in to messenger.com in a browser, then run fbbridge login again")
			if *launchd {
				os.Exit(0)
			}
			os.Exit(3)
		}
		os.Exit(1)
	}
}
