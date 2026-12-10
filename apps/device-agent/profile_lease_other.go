//go:build darwin || windows

package main

import (
	"context"
	"errors"
)

func readLeaseProfileCounters() (profileCounters, error) {
	return profileCounters{}, errors.New("the allocation-scoped collector uses Linux cgroups")
}

func reportLeaseProfile(context.Context, string) error {
	_, err := readLeaseProfileCounters()
	return err
}
