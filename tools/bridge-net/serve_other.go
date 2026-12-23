//go:build !windows

package main

import "errors"

func serve() error { return errors.New("named pipe mode requires Windows") }
