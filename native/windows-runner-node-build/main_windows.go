//go:build windows

package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"unsafe"
)

const createSuspended = 0x4
const createNoWindow = 0x08000000
const createUnicodeEnvironment = 0x400
const killOnClose = 0x2000
const extendedLimitClass = 9

var kernel = syscall.NewLazyDLL("kernel32.dll")
var createJob = kernel.NewProc("CreateJobObjectW")
var setJob = kernel.NewProc("SetInformationJobObject")
var assignJob = kernel.NewProc("AssignProcessToJobObject")
var resumeThread = kernel.NewProc("ResumeThread")

type basicLimits struct {
	perProcessTime, perJobTime   int64
	flags                        uint32
	minWorkingSet, maxWorkingSet uintptr
	activeProcesses              uint32
	affinity                     uintptr
	priority, scheduling         uint32
}
type extendedLimits struct {
	basic                                                      basicLimits
	io                                                         [6]uint64
	processMemory, jobMemory, peakProcessMemory, peakJobMemory uintptr
}

func localFile(path string, directory bool) bool {
	if !filepath.IsAbs(path) || strings.HasPrefix(path, `\\`) || len(filepath.VolumeName(path)) != 2 {
		return false
	}
	info, err := os.Lstat(path)
	return err == nil && info.Mode()&os.ModeSymlink == 0 &&
		((directory && info.IsDir()) || (!directory && info.Mode().IsRegular()))
}

func run(node, cli, project, script string) bool {
	job, _, _ := createJob.Call(0, 0)
	if job == 0 {
		return false
	}
	defer syscall.CloseHandle(syscall.Handle(job))
	limits := extendedLimits{basic: basicLimits{flags: killOnClose}}
	ok, _, _ := setJob.Call(job, extendedLimitClass,
		uintptr(unsafe.Pointer(&limits)), unsafe.Sizeof(limits))
	if ok == 0 {
		return false
	}

	program, err := syscall.UTF16PtrFromString(node)
	if err != nil {
		return false
	}
	work, err := syscall.UTF16PtrFromString(project)
	if err != nil {
		return false
	}
	system := os.Getenv("SystemRoot")
	cmdShell := filepath.Join(system, "System32", "cmd.exe")
	temp := os.TempDir()
	if !localFile(cmdShell, false) || !localFile(temp, true) {
		return false
	}
	args := []string{node, cli, "--offline", "--ignore-scripts", "--loglevel=error",
		"--script-shell", cmdShell, "run", script}
	for i, arg := range args {
		args[i] = syscall.EscapeArg(arg)
	}
	command, err := syscall.UTF16PtrFromString(strings.Join(args, " "))
	if err != nil {
		return false
	}
	env := []uint16{}
	for _, item := range []string{
		"ComSpec=" + cmdShell, "PATH=" + filepath.Dir(node) + ";" + filepath.Join(system, "System32"),
		"SystemRoot=" + system, "TEMP=" + temp, "TMP=" + temp, "WINDIR=" + system,
	} {
		part, err := syscall.UTF16FromString(item)
		if err != nil {
			return false
		}
		env = append(env, part...)
	}
	env = append(env, 0)
	var startup syscall.StartupInfo
	startup.Cb = uint32(unsafe.Sizeof(startup))
	var process syscall.ProcessInformation
	err = syscall.CreateProcess(program, command, nil, nil, false,
		createSuspended|createNoWindow|createUnicodeEnvironment, &env[0], work, &startup, &process)
	runtime.KeepAlive(env)
	if err != nil {
		return false
	}
	defer syscall.CloseHandle(process.Process)
	defer syscall.CloseHandle(process.Thread)
	ok, _, _ = assignJob.Call(job, uintptr(process.Process))
	if ok == 0 {
		// A process not contained in our job must never be allowed to start.
		syscall.TerminateProcess(process.Process, 1)
		return false
	}
	resumed, _, _ := resumeThread.Call(uintptr(process.Thread))
	if uint32(resumed) == 0xffffffff {
		return false
	}
	if event, err := syscall.WaitForSingleObject(process.Process, 0xffffffff); err != nil || event != 0 {
		return false
	}
	var status uint32
	return syscall.GetExitCodeProcess(process.Process, &status) == nil && status == 0
}

func main() {
	if len(os.Args) != 4 || runtime.GOARCH != "amd64" {
		os.Exit(64)
	}
	node, cli, project := os.Args[1], os.Args[2], os.Args[3]
	if !localFile(node, false) || !localFile(cli, false) || !localFile(project, true) ||
		filepath.Base(project) == filepath.VolumeName(project)+`\` ||
		!strings.EqualFold(filepath.Base(node), "node.exe") || !strings.EqualFold(filepath.Base(cli), "npm-cli.js") {
		os.Exit(65)
	}
	if !run(node, cli, project, "build") {
		os.Exit(66)
	}
	if !run(node, cli, project, "test") {
		os.Exit(67)
	}
}
