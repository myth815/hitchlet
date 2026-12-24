package main

import (
	"fmt"
	"io"
	"strings"
)

type command struct {
	name        string
	description string
	arguments   string
	children    []command
	run         func([]string) error
}

func (c command) dispatch(out io.Writer, path string, args []string) error {
	if len(args) == 0 && c.run == nil {
		return c.help(out, path)
	}
	if len(args) > 0 {
		switch args[0] {
		case "-h", "--help":
			return c.help(out, path)
		case "help":
			if c.run == nil {
				return c.helpFor(out, path, args[1:])
			}
		}
	}
	if c.run != nil {
		return c.run(args)
	}
	next, found := c.child(args[0])
	if !found {
		return fmt.Errorf("unknown command %q under %s; see %s --help", args[0], path, path)
	}
	return next.dispatch(out, path+" "+next.name, args[1:])
}

func (c command) child(name string) (command, bool) {
	for _, child := range c.children {
		if child.name == name {
			return child, true
		}
	}
	return command{}, false
}

func (c command) helpFor(out io.Writer, path string, names []string) error {
	for _, name := range names {
		next, found := c.child(name)
		if !found {
			return fmt.Errorf("unknown command %q under %s; see %s --help", name, path, path)
		}
		path += " " + next.name
		c = next
	}
	return c.help(out, path)
}

func (c command) help(out io.Writer, path string) error {
	var page strings.Builder
	fmt.Fprintf(&page, "%s\n\nUsage: %s", c.description, path)
	if c.run == nil {
		page.WriteString(" <command>")
	} else if c.arguments != "" {
		fmt.Fprintf(&page, " %s", c.arguments)
	}
	page.WriteString("\n")
	if len(c.children) != 0 {
		page.WriteString("\nCommands:\n")
		for _, child := range c.children {
			fmt.Fprintf(&page, "  %-12s %s\n", child.name, child.description)
		}
	}
	_, err := io.WriteString(out, page.String())
	return err
}
