// The Task Scheduler action stays alive until its single worker exits.
package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

func run() int {
	if len(os.Args) != 2 || !filepath.IsAbs(os.Args[1]) || !strings.EqualFold(filepath.Base(os.Args[1]), "node.exe") {
		return 2
	}
	self, err := os.Executable()
	if err != nil {
		return 2
	}
	dir := filepath.Dir(self)
	// No shell or caller-provided workload: the worker and heartbeat paths are fixed.
	cmd := exec.Command(filepath.Clean(os.Args[1]), filepath.Join(dir, "background-runner-agent.cjs"), filepath.Join(dir, "heartbeat.json"))
	cmd.Dir = dir
	const createNoWindow = 0x08000000
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow, HideWindow: true}
	if err := cmd.Run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			return exit.ExitCode()
		}
		return 1
	}
	return 0
}

func main() { os.Exit(run()) }
