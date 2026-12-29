'use strict';

// Checks what the extension would do on Windows, from any system: it is loaded
// with Windows paths and a made-up drive C:, and the tasks it starts are
// recorded instead of run. Part of test/headless.js, or on its own:
//
// Usage: node test/windows.js

const assert = require('assert');
const Module = require('module');
const path = require('path');
const { createEditor } = require('./standInEditor');

const win = path.win32;
const MINGW = 'C:\\msys64\\ucrt64\\bin';
const load = Module._load;

// A drive that ignores capitals, like Windows does. locked maps a file to how
// many times opening it for writing fails first.
function createDrive(files, locked = {}) {
  const entries = new Map();
  const key = (p) => win.normalize(p).toLowerCase();
  const get = (p) => {
    const entry = entries.get(key(p));
    if (!entry) throw Object.assign(new Error(`no such file: ${p}`), { code: 'ENOENT' });
    return entry;
  };
  let writes = 0;
  const drive = {
    write: (p, text) => entries.set(key(p), { name: entries.has(key(p)) ? get(p).name : p, text, written: ++writes }),
    existsSync: (p) => entries.has(key(p)),
    statSync: (p) => {
      const { text, written } = get(p);
      return { isFile: () => true, ino: 1, size: text.length, mtimeMs: written };
    },
    readFileSync: (p) => get(p).text,
    realpathSync: { native: (p) => get(p).name },
    openSync: (p) => {
      get(p);
      if (locked[p] > 0) {
        locked[p]--;
        throw Object.assign(new Error('in use'), { code: 'EBUSY' });
      }
      return 1;
    },
    closeSync: () => {},
  };
  for (const [p, text] of Object.entries(files)) drive.write(p, text);
  return drive;
}

// Clicks the button on `file` and returns the tasks that were started.
async function click(file, { files, settings = {}, PATH = MINGW, folder, locked, removed = false }) {
  const drive = createDrive({ [`${MINGW}\\g++.exe`]: '', ...files }, locked);
  const editor = createEditor({ folders: folder ? [folder] : [] });
  const { vscode } = editor;
  const tasks = [];
  const started = [];
  const ended = [];
  const endedProcess = [];
  const listen = (list) => (listener) => {
    list.push(listener);
    return { dispose: () => list.splice(list.indexOf(listener), 1) };
  };
  vscode.tasks = {
    taskExecutions: [],
    onDidStartTaskProcess: listen(started),
    onDidEndTaskProcess: listen(endedProcess),
    onDidEndTask: listen(ended),
    executeTask: async (task) => {
      const { args, options } = task.execution;
      tasks.push({ step: task.definition.step, program: task.execution.process, args, options, locked: { ...locked } });
      if (task.definition.step === 'build' && !removed) drive.write(args[args.length - 1], 'MZ');
      const event = { execution: { task }, exitCode: 0, processId: 1 };
      setTimeout(() => {
        for (const listener of [...started, ...endedProcess, ...ended]) listener(event);
      });
    },
  };
  vscode.workspace.openTextDocument = async (uri) => ({ uri, languageId: 'cpp', getText: () => drive.readFileSync(uri.fsPath) });
  vscode.workspace.getWorkspaceFolder = () => undefined;
  for (const [name, value] of Object.entries(settings)) {
    await vscode.workspace.getConfiguration('cppRunButton').update(name, value, 'Global');
  }

  const modules = { vscode, fs: drive, path: win };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const savedPath = process.env.PATH;
  Module._load = (request, ...rest) => modules[request] || load(request, ...rest);
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  process.env.PATH = PATH;
  try {
    for (const name of ['../extension', '../cpptools']) delete require.cache[require.resolve(name)];
    require('../extension').activate({ subscriptions: [], globalState: { get() {} } });
    await vscode.commands.executeCommand('cppRunButton.run', vscode.Uri.file(file));
  } finally {
    Module._load = load;
    Object.defineProperty(process, 'platform', platform);
    process.env.PATH = savedPath;
    for (const name of ['../extension', '../cpptools']) delete require.cache[require.resolve(name)];
  }
  return { tasks, messages: editor.messages };
}

const HOME = 'c:\\Users\\Zoë O\'Neil\\My Code';
const tests = {
  async 'builds an .exe next to the source and runs it directly'() {
    const file = `${HOME}\\hello.cpp`;
    const { tasks } = await click(file, { folder: HOME, files: { [file]: 'int main() {}' } });
    const [build, run] = tasks;
    assert.strictEqual(build.program, 'g++');
    assert.deepStrictEqual(build.args, [file, '-o', `${HOME}\\hello.exe`]);
    assert.strictEqual(build.options.cwd, HOME);
    assert.strictEqual(run.program, `${HOME}\\hello.exe`);
    assert.strictEqual(run.options.cwd, HOME);
  },

  async 'starts both steps through run-in-dir.js when no folder is open'() {
    const file = `${HOME}\\hello.cpp`;
    const { tasks } = await click(file, { files: { [file]: '' }, settings: { compilerArgs: ['-Iinclude', '-lm'] } });
    const [build, run] = tasks;
    assert.strictEqual(build.program, process.execPath);
    const [, echo, dir, compiler, ...args] = build.args;
    assert.deepStrictEqual([echo, dir, compiler.toLowerCase()], ['--echo', HOME, `${MINGW}\\g++.exe`.toLowerCase()]);
    assert.deepStrictEqual(args, ['-Iinclude', file, '-lm', '-o', `${HOME}\\hello.exe`]);
    assert.deepStrictEqual(run.args.slice(1), [HOME, `${HOME}\\hello.exe`]);
  },

  async 'compiles a source once when names differ only in capitals'() {
    const file = `${HOME}\\main.cpp`;
    const { tasks } = await click(file, {
      folder: HOME,
      files: {
        [file]: '#include "util.h"\n#include "UTIL.H"\n#include "Main.h"\n',
        [`${HOME}\\Util.h`]: '',
        [`${HOME}\\Util.cpp`]: '#include "Util.h"',
        [`${HOME}\\main.h`]: '',
      },
      settings: { extraSources: [`${HOME.replace('c:', 'C:')}\\util.cpp`] },
    });
    assert.deepStrictEqual(tasks[0].args.map((a) => a.toLowerCase()),
      [file, `${HOME}\\util.cpp`, '-o', `${HOME}\\main.exe`].map((a) => a.toLowerCase()));
  },

  async 'puts the folder of a compiler that is not on PATH on it'() {
    const file = `${HOME}\\hello.cpp`;
    const { tasks } = await click(file, {
      folder: HOME,
      files: { [file]: '' },
      PATH: 'C:\\Windows',
      settings: { compiler: `"${MINGW}\\g++.exe"` },
    });
    assert.strictEqual(tasks[0].program, `${MINGW}\\g++.exe`);
    for (const { step, options } of tasks) assert.strictEqual(options.env.PATH, `${MINGW};C:\\Windows`, step);
  },

  async 'waits until Windows lets go of the program that was stopped'() {
    const file = `${HOME}\\hello.cpp`;
    const exe = `${HOME}\\hello.exe`;
    const { tasks } = await click(file, { folder: HOME, files: { [file]: '', [exe]: 'MZ' }, locked: { [exe]: 3 } });
    assert.strictEqual(tasks[0].step, 'build');
    assert.strictEqual(tasks[0].locked[exe], 0, 'the build started while the program was locked');
  },

  async 'says so when the program disappears after the build'() {
    const file = `${HOME}\\hello.cpp`;
    const { tasks, messages } = await click(file, { folder: HOME, files: { [file]: '' }, removed: true });
    assert.deepStrictEqual(tasks.map((t) => t.step), ['build']);
    assert.match(messages.join(), /antivirus/);
  },

  async 'does not run an earlier .exe when the build made no new one'() {
    const file = `${HOME}\\hello.cpp`;
    const files = { [file]: '', [`${HOME}\\hello.exe`]: 'MZ' };
    const { tasks, messages } = await click(file, { folder: HOME, files, removed: true });
    assert.deepStrictEqual(tasks.map((t) => t.step), ['build']);
    assert.match(messages.join(), /no new program/);
    assert.deepStrictEqual((await click(file, { folder: HOME, files })).tasks.map((t) => t.step), ['build', 'run']);
  },
};

async function run() {
  let failures = 0;
  for (const [name, test] of Object.entries(tests)) {
    try {
      await test();
      console.log(`  ok    ${name}`);
    } catch (err) {
      failures++;
      console.log(`  FAIL  ${name}\n        ${err.stack}`);
    }
  }
  return failures === 0;
}

module.exports = { run };

if (require.main === module) {
  run().then((ok) => process.exit(ok ? 0 : 1));
}
