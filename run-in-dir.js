'use strict';

// Runs a program from a given working directory, says so if it crashed, and exits
// with its exit code.
//
// The terminal reports a program that was killed by a signal as having ended
// with exit code 0, so a segmentation fault would look like a normal end. A
// shell would name the signal, so this script does.
//
// Also, the editor won't start a task terminal outside the home folder when no
// folder is open (https://github.com/microsoft/vscode/issues/293399), so in
// that case extension.js starts this script there instead, on the editor's
// own copy of Node, and the script switches to the source file's folder.
//
// Usage: run-in-dir.js [--echo] <directory> <program> [arguments]
// --echo prints the command first, as the editor does for its own tasks.

const { spawn } = require('child_process');
const os = require('os');

const params = process.argv.slice(2);
const echo = params[0] === '--echo';
if (echo) params.shift();
const [dir, program, ...args] = params;
if (echo) console.log(`> ${[program, ...args].join(' ')}\n`);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE; // meant for this script, not for the program
const child = spawn(program, args, { cwd: dir, env, stdio: 'inherit' });

// The terminal sends Ctrl+C and Ctrl+\ to the program as well, so this script
// only has to survive them and wait for what the program does.
for (const signal of ['SIGINT', 'SIGQUIT']) {
  process.on(signal, () => {});
}
// These two are sent to this script alone when the terminal closes.
let stopping = false;
for (const signal of ['SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    stopping = true;
    child.kill(signal);
    setTimeout(() => child.kill('SIGKILL'), 2000);
  });
}

const CRASHES = {
  SIGSEGV: 'Segmentation fault',
  SIGBUS: 'Bus error',
  SIGABRT: 'Aborted',
  SIGFPE: 'Floating point exception',
  SIGILL: 'Illegal instruction',
  SIGTRAP: 'Trace/breakpoint trap',
  SIGSYS: 'Bad system call',
  SIGKILL: 'Killed',
  SIGTERM: 'Terminated',
};

child.on('error', (err) => {
  console.error(`Couldn't start ${program}: ${err.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (CRASHES[signal] && !stopping) console.error(CRASHES[signal]);
  // Same convention as a shell: 128 + the signal number.
  process.exit(code !== null ? code : 128 + (os.constants.signals[signal] || 0));
});
