'use strict';

// Loaded by the editor through --extensionTestsPath. Uses node:assert only,
// so the project stays free of npm dependencies.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

const dir = process.env.CPP_RUN_TEST_DIR;
const folderOpen = Boolean(vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length);
const hasCpptools = Boolean(vscode.extensions.getExtension('ms-vscode.cpptools'));

// Thrown by a test that doesn't apply to this editor setup.
class Skip extends Error {}

function extension() {
  return vscode.extensions.getExtension('xalrk.cpp-run-button').exports;
}

function write(name, source) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return file;
}

async function open(file) {
  const document = await vscode.workspace.openTextDocument(file);
  await vscode.window.showTextDocument(document);
  return document;
}

function runButton() {
  return vscode.commands.executeCommand('cppRunButton.run');
}

// Answers the "hide Microsoft's Run button" question with `answer` and
// records each time it is asked. Starts a fresh editor session for it.
function answerCpptoolsQuestion(answer) {
  const { cpptools } = extension();
  const calls = [];
  cpptools.ui.ask = async (message, ...items) => {
    calls.push({ message, items });
    return answer;
  };
  cpptools.session.asked = false;
  return calls;
}

function findOnPath(name) {
  return (process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, name)).find((p) => fs.existsSync(p));
}

// Runs the button with g++ hidden from the extension's PATH lookup, and
// returns the result along with the compiler the build step ran.
async function runWithoutGxxOnPath() {
  let compiler;
  const subscription = vscode.tasks.onDidStartTask((e) => {
    if (e.execution.task.definition.step === 'build') compiler = e.execution.task.execution.process;
  });
  const savedPath = process.env.PATH;
  process.env.PATH = '';
  try {
    return { result: await runButton(), compiler };
  } finally {
    process.env.PATH = savedPath;
    subscription.dispose();
  }
}

function waitFor(condition, timeout = 20000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (condition()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - start > timeout) {
        clearInterval(timer);
        reject(new Error('timed out'));
      }
    }, 100);
  });
}

const tests = {
  async 'builds, runs in the file\'s folder and reports the exit code'() {
    const file = write('hello.cpp', [
      '#include <fstream>',
      'int main() { std::ofstream("ran.txt") << "ok"; return 3; }',
      '',
    ].join('\n'));
    await open(file);
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 3 });
    assert.strictEqual(fs.readFileSync(path.join(dir, 'ran.txt'), 'utf8'), 'ok');
    const exe = process.platform === 'win32' ? 'hello.exe' : 'hello';
    assert.ok(fs.existsSync(path.join(dir, exe)), 'executable sits next to the source');
  },

  async 'saves unsaved edits before building'() {
    const file = write('edited.cpp', 'int main() { return 1; }\n');
    const document = await open(file);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, document.lineAt(0).range, 'int main() { return 4; }');
    await vscode.workspace.applyEdit(edit);
    assert.ok(document.isDirty);
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 4 });
    assert.ok(!document.isDirty);
  },

  async 'handles spaces in the path'() {
    const file = write(path.join('my folder', 'with space.cpp'), 'int main() { return 5; }\n');
    await open(file);
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 5 });
  },

  async 'does not run anything when compilation fails'() {
    const file = write('broken.cpp', 'int main() { return oops; }\n');
    await open(file);
    const result = await runButton();
    assert.strictEqual(result.built, false);
    assert.notStrictEqual(result.exitCode, 0);
    assert.ok(!fs.existsSync(path.join(dir, 'broken')) && !fs.existsSync(path.join(dir, 'broken.exe')));
  },

  async 'passes compilerArgs to the compiler'() {
    const config = vscode.workspace.getConfiguration('cppRunButton');
    await config.update('compilerArgs', ['-DANSWER=6'], vscode.ConfigurationTarget.Global);
    try {
      const file = write('defines.cpp', 'int main() { return ANSWER; }\n');
      await open(file);
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 6 });
    } finally {
      await config.update('compilerArgs', undefined, vscode.ConfigurationTarget.Global);
    }
  },

  async 'clears the terminal unless clearTerminal is off'() {
    const cleared = [];
    const subscription = vscode.tasks.onDidStartTask((e) => {
      if (e.execution.task.definition.step === 'build') cleared.push(e.execution.task.presentationOptions.clear);
    });
    const config = vscode.workspace.getConfiguration('cppRunButton');
    try {
      await open(write('clear.cpp', 'int main() { return 0; }\n'));
      await runButton();
      await config.update('clearTerminal', false, vscode.ConfigurationTarget.Global);
      await runButton();
      assert.deepStrictEqual(cleared, [true, false]);
    } finally {
      subscription.dispose();
      await config.update('clearTerminal', undefined, vscode.ConfigurationTarget.Global);
    }
  },

  async 'compiles the .cpp files that go with included headers'() {
    write(path.join('multi', 'util.h'), 'int twice(int);\n');
    write(path.join('multi', 'util.cpp'), '#include "util.h"\nint twice(int x) { return x * 2; }\n');
    const file = write(path.join('multi', 'main.cpp'), '#include "util.h"\nint main() { return twice(5); }\n');
    await open(file);
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 10 });
  },

  async 'follows includes through several headers'() {
    write(path.join('chain', 'a.h'), '#include "b.h"\nint a();\n');
    write(path.join('chain', 'a.cpp'), '#include "a.h"\nint a() { return b() + 1; }\n');
    write(path.join('chain', 'b.h'), 'int b();\n');
    write(path.join('chain', 'b.cpp'), '#include "b.h"\nint b() { return 11; }\n');
    const file = write(path.join('chain', 'main.cpp'), '#include "a.h"\nint main() { return a(); }\n');
    await open(file);
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 12 });
  },

  async 'does not add sources when followIncludes is off'() {
    const config = vscode.workspace.getConfiguration('cppRunButton');
    await config.update('followIncludes', false, vscode.ConfigurationTarget.Global);
    try {
      write(path.join('off', 'util.h'), 'int twice(int);\n');
      write(path.join('off', 'util.cpp'), '#include "util.h"\nint twice(int x) { return x * 2; }\n');
      const file = write(path.join('off', 'main.cpp'), '#include "util.h"\nint main() { return twice(5); }\n');
      await open(file);
      assert.strictEqual((await runButton()).built, false, 'linking fails without util.cpp');
    } finally {
      await config.update('followIncludes', undefined, vscode.ConfigurationTarget.Global);
    }
  },

  async 'compiles the files listed in extraSources'() {
    write(path.join('extra', 'helpers.cpp'), 'int seven() { return 7; }\n');
    const file = write(path.join('extra', 'main.cpp'), 'int seven();\nint main() { return seven(); }\n');
    const config = vscode.workspace.getConfiguration('cppRunButton');
    await config.update('extraSources', ['helpers.cpp'], vscode.ConfigurationTarget.Global);
    try {
      await open(file);
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 7 });
    } finally {
      await config.update('extraSources', undefined, vscode.ConfigurationTarget.Global);
    }
  },

  async 'leaves out a source that a header #includes itself'() {
    // Templates are often written as stack.h ending in #include "stack.cpp".
    write(path.join('tmpl', 'stack.h'), [
      '#pragma once',
      'template <class T> T top(T x);',
      '#include "stack.cpp"',
      '',
    ].join('\n'));
    write(path.join('tmpl', 'stack.cpp'), 'int helper() { return 13; }\ntemplate <class T> T top(T x) { return x + helper(); }\n');
    const file = write(path.join('tmpl', 'main.cpp'), '#include "stack.h"\nint main() { return top(0); }\n');
    await open(file);
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 13 });
  },

  async 'saves unsaved edits in included headers'() {
    const header = write(path.join('dirty', 'value.h'), 'inline int value() { return 1; }\n');
    const file = write(path.join('dirty', 'main.cpp'), '#include "value.h"\nint main() { return value(); }\n');
    const document = await open(header);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, document.lineAt(0).range, 'inline int value() { return 14; }');
    await vscode.workspace.applyEdit(edit);
    await open(file);
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 14 });
    assert.ok(!document.isDirty);
  },

  async 'reports a compiler that cannot be started'() {
    const config = vscode.workspace.getConfiguration('cppRunButton');
    await config.update('compiler', 'no-such-compiler-xyz', vscode.ConfigurationTarget.Global);
    try {
      await open(write('no-compiler.cpp', 'int main() { return 0; }\n'));
      assert.deepStrictEqual(await runButton(), { built: false });
    } finally {
      await config.update('compiler', undefined, vscode.ConfigurationTarget.Global);
    }
  },

  async 'passes what you type in the terminal to the program'() {
    const file = write('echo.cpp', '#include <iostream>\nint main() { int x; std::cin >> x; return x * 2; }\n');
    await open(file);
    const running = runButton();
    await waitFor(() => vscode.tasks.taskExecutions.some(
      (e) => e.task.definition.type === 'cppRunButton' && e.task.definition.step === 'run'
    ));
    // Give the program a moment to start reading before typing into it.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    vscode.window.activeTerminal.sendText('21');
    assert.deepStrictEqual(await running, { built: true, exitCode: 42 });
  },

  async 'a quick second click wins and the first one runs nothing'() {
    const file = write('twice.cpp', '#include <fstream>\nint main() { std::ofstream("count.txt", std::ios::app) << "x"; return 8; }\n');
    await open(file);
    const first = runButton();
    const second = runButton();
    assert.deepStrictEqual(await second, { built: true, exitCode: 8 });
    const firstResult = await first;
    assert.strictEqual(firstResult.exitCode, undefined);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'count.txt'), 'utf8'), 'x');
  },

  async 'clicking again stops a program that is still waiting for input'() {
    const waiting = write('waits.cpp', '#include <iostream>\nint main() { int x; std::cin >> x; return 0; }\n');
    await open(waiting);
    const first = runButton();
    await waitFor(() => vscode.tasks.taskExecutions.some(
      (e) => e.task.definition.type === 'cppRunButton' && e.task.definition.step === 'run'
    ));
    await open(write('after.cpp', 'int main() { return 7; }\n'));
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 7 });
    const firstResult = await first;
    assert.strictEqual(firstResult.built, true);
    assert.notStrictEqual(firstResult.exitCode, 0);
  },
};


Object.assign(tests, {
  async 'turns C compiler paths into the matching C++ driver'() {
    const { cxxDriver } = extension().cpptools;
    const cases = [
      ['/usr/bin/gcc', path.join('/usr/bin', 'g++')],
      ['/usr/bin/g++', path.join('/usr/bin', 'g++')],
      ['/usr/bin/clang-18', path.join('/usr/bin', 'clang++-18')],
      ['/usr/bin/cc', path.join('/usr/bin', 'c++')],
      ['/opt/mingw/bin/x86_64-w64-mingw32-gcc', path.join('/opt/mingw/bin', 'x86_64-w64-mingw32-g++')],
      ['C:/msys64/ucrt64/bin/gcc.exe', path.join('C:/msys64/ucrt64/bin', 'g++.exe')],
      ['C:/VS/bin/Hostx64/x64/cl.exe', undefined],
      ['', undefined],
      [null, undefined],
    ];
    for (const [input, expected] of cases) assert.strictEqual(cxxDriver(input), expected, String(input));
  },

  async 'reads c_cpp_properties.json with comments and trailing commas'() {
    const { parseJsonc } = extension().cpptools;
    const text = '{\n  // a comment\n  "url": "http://example.com", /* another */\n' +
      '  "list": [1, 2,],\n  "tricky": "a \\" ,] // b",\n}\n';
    assert.deepStrictEqual(parseJsonc(text), { url: 'http://example.com', list: [1, 2], tricky: 'a " ,] // b' });
  },

  async 'uses the compiler from c_cpp_properties.json when g++ is not on PATH'() {
    if (!folderOpen) throw new Skip('needs a folder open');
    const gcc = findOnPath('gcc');
    const name = { linux: 'Linux', darwin: 'Mac', win32: 'Win32' }[process.platform];
    write(path.join('.vscode', 'c_cpp_properties.json'), [
      '{',
      '  // Written by Microsoft C/C++',
      '  "configurations": [',
      `    { "name": "${name}", "compilerPath": ${JSON.stringify(gcc)}, },`,
      '  ],',
      '  "version": 4',
      '}',
    ].join('\n'));
    try {
      await open(write('props.cpp', 'int main() { return 9; }\n'));
      const { result, compiler } = await runWithoutGxxOnPath();
      assert.deepStrictEqual(result, { built: true, exitCode: 9 });
      assert.strictEqual(compiler, path.join(path.dirname(gcc), 'g++'));
    } finally {
      fs.rmSync(path.join(dir, '.vscode'), { recursive: true, force: true });
    }
  },

  async 'uses C_Cpp.default.compilerPath when g++ is not on PATH'() {
    if (!hasCpptools) throw new Skip('needs Microsoft C/C++');
    const gcc = findOnPath('gcc');
    const config = vscode.workspace.getConfiguration('C_Cpp');
    await config.update('default.compilerPath', gcc, vscode.ConfigurationTarget.Global);
    try {
      await open(write('default-path.cpp', 'int main() { return 10; }\n'));
      const { result, compiler } = await runWithoutGxxOnPath();
      assert.deepStrictEqual(result, { built: true, exitCode: 10 });
      assert.strictEqual(compiler, path.join(path.dirname(gcc), 'g++'));
    } finally {
      await config.update('default.compilerPath', undefined, vscode.ConfigurationTarget.Global);
    }
  },

  async 'does not ask about Microsoft\'s Run button when it is not installed'() {
    if (hasCpptools) throw new Skip('Microsoft C/C++ is installed');
    const calls = answerCpptoolsQuestion('Hide it');
    await open(write('no-cpptools.cpp', 'int main() { return 0; }\n'));
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 0 });
    assert.strictEqual(calls.length, 0);
  },

  async '"Keep both" leaves Microsoft\'s Run button and asks again next session'() {
    if (!hasCpptools) throw new Skip('needs Microsoft C/C++');
    const calls = answerCpptoolsQuestion('Keep both');
    await open(write('keep.cpp', 'int main() { return 0; }\n'));
    await runButton();
    await runButton();
    assert.strictEqual(calls.length, 1, 'asked once per session');
    assert.match(calls[0].message, /Microsoft C\/C\+\+ also shows a Run button/);
    assert.deepStrictEqual(calls[0].items, ['Hide it', 'Keep both', "Don't ask again"]);
    assert.strictEqual(vscode.workspace.getConfiguration('C_Cpp').get('debugShortcut'), true);
    extension().cpptools.session.asked = false;
    await runButton();
    assert.strictEqual(calls.length, 2, 'asked again in a new session');
  },

  async '"Hide it" turns off Microsoft\'s Run button and is remembered'() {
    if (!hasCpptools) throw new Skip('needs Microsoft C/C++');
    const config = () => vscode.workspace.getConfiguration('C_Cpp');
    const calls = answerCpptoolsQuestion('Hide it');
    try {
      await open(write('hide.cpp', 'int main() { return 0; }\n'));
      await runButton();
      await waitFor(() => config().get('debugShortcut') === false);
      assert.strictEqual(config().inspect('debugShortcut').globalValue, false);
      // Turning it back on later must not bring the question back.
      await config().update('debugShortcut', undefined, vscode.ConfigurationTarget.Global);
      extension().cpptools.session.asked = false;
      await runButton();
      assert.strictEqual(calls.length, 1);
    } finally {
      await config().update('debugShortcut', undefined, vscode.ConfigurationTarget.Global);
    }
  },
});

// Sets one of our settings for the duration of `action`.
async function withSetting(name, value, action) {
  const config = vscode.workspace.getConfiguration('cppRunButton');
  await config.update(name, value, vscode.ConfigurationTarget.Global);
  try {
    return await action();
  } finally {
    await config.update(name, undefined, vscode.ConfigurationTarget.Global);
  }
}

// Collects the notifications shown while `action` runs.
async function notificationsDuring(action) {
  const { ui } = extension();
  const shown = [];
  const saved = { ...ui };
  ui.error = ui.warning = (message) => shown.push(message);
  try {
    await action();
  } finally {
    Object.assign(ui, saved);
  }
  return shown;
}

async function replaceFirstLine(document, text) {
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, document.lineAt(0).range, text);
  await vscode.workspace.applyEdit(edit);
}

// What a student runs into: odd names, crashes, files in the way.
Object.assign(tests, {
  async 'handles quotes, symbols and other alphabets in the path'() {
    const names = ["it's", 'say "hi"', 'Übung ñ 日本語', '$HOME `id` $(id)', 'a&b;c|d', '-dash', '100% #1', 'back\\slash'];
    for (const name of process.platform === 'win32' ? [names[0], names[2], names[3], names[5]] : names) {
      write(path.join(name, 'util.h'), 'int five();\n');
      write(path.join(name, 'util.cpp'), 'int five() { return 5; }\n');
      await open(write(path.join(name, `${name}.cpp`), '#include "util.h"\nint main() { return five(); }\n'));
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 5 }, name);
    }
  },

  async 'reports a crash instead of a clean exit'() {
    if (process.platform === 'win32') throw new Skip('Windows has no signals');
    await open(write('crash.cpp', '#include <csignal>\nint main() { std::raise(SIGSEGV); }\n'));
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 139 });
    await open(write('abort.cpp', '#include <stdexcept>\nint main() { throw std::runtime_error("no"); }\n'));
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 134 });
  },

  async 'names the crash in the terminal'() {
    if (!global.standInEditor) throw new Skip('the editor does not show tests what the terminal printed');
    await open(write('divide.cpp', '#include <csignal>\n#include <iostream>\nint main() { std::cout << "before" << std::endl; std::raise(SIGFPE); }\n'));
    await runButton();
    assert.match(global.standInEditor.terminal.output, /before\n[^]*Floating point exception/);
  },

  async 'refuses a path in which the editor would replace something'() {
    if (process.platform === 'win32') throw new Skip('a file name can\'t contain a colon on Windows');
    await open(write('${env:HOME}.cpp', 'int main() { return 0; }\n'));
    let result;
    const shown = await notificationsDuring(async () => {
      result = await runButton();
    });
    assert.deepStrictEqual(result, { built: false });
    assert.match(shown.join(), /rename/);
  },

  async 'says that a header can\'t be run'() {
    write(path.join('header', 'shape.cpp'), '#include "shape.h"\nint area() { return 1; }\n');
    await open(write(path.join('header', 'shape.h'), '#pragma once\nint area();\n'));
    let result;
    const shown = await notificationsDuring(async () => {
      result = await runButton();
    });
    assert.deepStrictEqual(result, { built: false });
    assert.match(shown.join(), /shape\.h.*header/);
    assert.ok(!fs.existsSync(path.join(dir, 'header', 'shape')), 'no precompiled header left behind');
  },

  async 'does not overwrite a file that is not a program'() {
    if (process.platform === 'win32') throw new Skip('programs end in .exe on Windows');
    const data = write(path.join('data', 'grades'), 'Ana 97\n');
    await open(write(path.join('data', 'grades.cpp'),
      '#include <fstream>\n#include <string>\nint main() { std::string n; int g; std::ifstream("grades") >> n >> g; return g; }\n'));
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 97 });
    assert.strictEqual(fs.readFileSync(data, 'utf8'), 'Ana 97\n');
    // The second click finds its own program from the first one.
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 97 });
  },

  async 'leaves an empty file and a text starting with MZ alone'() {
    if (process.platform === 'win32') throw new Skip('programs end in .exe on Windows');
    for (const [name, text] of [['empty', ''], ['initials', 'MZ 97\n']]) {
      const data = write(path.join('kept', name), text);
      await open(write(path.join('kept', `${name}.cpp`), 'int main() { return 29; }\n'));
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 29 }, name);
      assert.strictEqual(fs.readFileSync(data, 'utf8'), text, name);
    }
  },

  async 'does not wait on or replace a named pipe'() {
    if (process.platform === 'win32') throw new Skip('Windows has no pipes in folders');
    const pipe = path.join(dir, 'fifo');
    require('child_process').execFileSync('mkfifo', [pipe]);
    await open(write('fifo.cpp', 'int main() { return 24; }\n'));
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 24 });
    assert.ok(fs.statSync(pipe).isFIFO());
  },

  async 'builds next to a folder with the same name'() {
    fs.mkdirSync(path.join(dir, 'samename', 'game'), { recursive: true });
    await open(write(path.join('samename', 'game.cpp'), 'int main() { return 21; }\n'));
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 21 });
  },

  async 'leaves the .in and .out files of a contest program alone'() {
    fs.mkdirSync(path.join(dir, 'contest', 'ride'), { recursive: true });
    write(path.join('contest', 'ride.in'), '26\n');
    await open(write(path.join('contest', 'ride.cpp'),
      '#include <fstream>\nint main() { int n = 0; std::ifstream("ride.in") >> n; std::ofstream out("ride.out"); out << n << "\\n"; return out ? n : 1; }\n'));
    for (let click = 0; click < 2; click++) assert.deepStrictEqual(await runButton(), { built: true, exitCode: 26 });
    assert.strictEqual(fs.readFileSync(path.join(dir, 'contest', 'ride.out'), 'utf8'), '26\n');
  },

  async 'says so when an option leaves no program to run'() {
    for (const option of ['-c', '-S', '-E', '-fsyntax-only']) {
      const folder = `option${option}`;
      const source = write(path.join(folder, 'part.cpp'), 'int main() { return 30; }\n');
      const document = await open(source);
      const clickWithOption = () => withSetting('compilerArgs', ['-Wall', option], async () => {
        let result;
        const before = fs.readdirSync(path.join(dir, folder));
        const shown = await notificationsDuring(async () => {
          result = await runButton();
        });
        assert.deepStrictEqual(result, { built: false }, option);
        assert.ok(shown.length === 1 && shown[0].includes(`"${option}"`), shown.join());
        assert.deepStrictEqual(fs.readdirSync(path.join(dir, folder)), before, option);
      });
      // Several times, since a leftover would only be in the way of a later click.
      for (let click = 0; click < 3; click++) await clickWithOption();
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 30 }, option);
      const names = fs.readdirSync(path.join(dir, folder)).sort();
      assert.deepStrictEqual(names, [process.platform === 'win32' ? 'part.exe' : 'part', 'part.cpp']);
      // Now there is an earlier program that could be run by mistake.
      await replaceFirstLine(document, 'int main() { return 31; }');
      await clickWithOption();
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 31 }, option);
    }
  },

  async 'passes an option for the linker that looks like -E'() {
    if (process.platform !== 'linux') throw new Skip('needs the GNU linker');
    await withSetting('compilerArgs', ['-Xlinker', '-E'], async () => {
      await open(write('exports.cpp', 'int main() { return 32; }\n'));
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 32 });
    });
  },

  async 'does not run an earlier program when the compiler made no new one'() {
    const file = write('checked.cpp', 'int main() { return 33; }\n');
    const exe = path.join(dir, process.platform === 'win32' ? 'checked.exe' : 'checked');
    await open(file);
    const clickWithoutBuilding = () => withSetting('compilerArgs', ['--version'], async () => {
      let result;
      const shown = await notificationsDuring(async () => {
        result = await Promise.race([runButton(), new Promise((r) => setTimeout(r, 8000, 'stuck'))]);
      });
      assert.deepStrictEqual(result, { built: false, exitCode: 0 });
      assert.match(shown.join(), /no (new )?program at .*checked/);
    });
    await clickWithoutBuilding();
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 33 });
    const yesterday = Date.now() / 1000 - 86400;
    fs.utimesSync(exe, yesterday, yesterday);
    await clickWithoutBuilding();
    assert.ok(fs.existsSync(exe), 'the earlier program is still there');
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 33 });
  },

  async 'links libraries named in compilerArgs'() {
    if (!findOnPath('ar')) throw new Skip('needs ar');
    const { execFileSync } = require('child_process');
    const source = write(path.join('lib', 'triple.cc'), 'int triple(int x) { return x * 3; }\n');
    const object = path.join(dir, 'lib', 'triple.o');
    execFileSync('g++', ['-c', source, '-o', object]);
    execFileSync('ar', ['rcs', path.join(dir, 'lib', 'libtriple.a'), object]);
    await open(write(path.join('lib', 'uses.cpp'), 'int triple(int);\nint main() { return triple(5) + EXTRA; }\n'));
    for (const args of [
      [`-L${path.join(dir, 'lib')}`, '-ltriple', '-DEXTRA=1'],
      ['-DEXTRA=1', path.join(dir, 'lib', 'libtriple.a')],
      ['-DEXTRA=1', '-L', path.join(dir, 'lib'), '-l', 'triple'],
    ]) {
      await withSetting('compilerArgs', args, async () => {
        assert.deepStrictEqual(await runButton(), { built: true, exitCode: 16 }, args.join(' '));
      });
    }
  },
});

// Finding the other files of a program.
Object.assign(tests, {
  async 'ignores includes that are commented out'() {
    write(path.join('comments', 'old.h'), 'int answer();\n');
    write(path.join('comments', 'old.cpp'), 'int answer() { return 1; }\n');
    write(path.join('comments', 'new.h'), 'int answer();\n');
    write(path.join('comments', 'new.cpp'), 'int answer() { return 2; }\n');
    await open(write(path.join('comments', 'main.cpp'), [
      'const char *url = "http://example.com/*"; // it\'s "fine',
      '/*',
      '#include "old.h"',
      '*/',
      'const char *text = R"(',
      '#include "old.h"',
      ')";',
      '/* the new one */ #include "new.h" // not old.h',
      'int main() { return answer() + 1\'0; }',
      '',
    ].join('\n')));
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 12 });
  },

  async 'compiles a source once when it is reached by two paths'() {
    if (process.platform === 'win32') throw new Skip('symbolic links need extra rights on Windows');
    write(path.join('twopaths', 'shared', 'util.h'), '#pragma once\nint one();\n');
    write(path.join('twopaths', 'shared', 'util.cpp'), 'int one() { return 1; }\n');
    fs.symlinkSync('shared', path.join(dir, 'twopaths', 'link'));
    await open(write(path.join('twopaths', 'main.cpp'),
      '#include "shared/util.h"\n#include "link/util.h"\nint main() { return one(); }\n'));
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 1 });
    await withSetting('extraSources', ['link/util.cpp', 'main.cpp', './shared/util.cpp'], async () => {
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 1 });
    });
  },

  async 'follows the includes of extraSources'() {
    write(path.join('extra2', 'deep.h'), 'int deep();\n');
    write(path.join('extra2', 'deep.cpp'), 'int deep() { return 17; }\n');
    write(path.join('extra2', 'helpers.cpp'), '#include "deep.h"\nint help() { return deep(); }\n');
    await open(write(path.join('extra2', 'main.cpp'), 'int help();\nint main() { return help(); }\n'));
    await withSetting('extraSources', ['helpers.cpp'], async () => {
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 17 });
    });
  },

  async 'accepts the open file anywhere in extraSources'() {
    write(path.join('listed', 'util.cpp'), 'int util() { return 28; }\n');
    await open(write(path.join('listed', 'main.cpp'), 'int util();\nint main() { return util(); }\n'));
    for (const list of [['util.cpp', 'main.cpp'], ['main.cpp', 'util.cpp']]) {
      await withSetting('extraSources', list, async () => {
        assert.deepStrictEqual(await runButton(), { built: true, exitCode: 28 }, list.join());
      });
    }
  },

  async 'saves unsaved headers when followIncludes is off'() {
    const header = await open(write(path.join('dirty2', 'value.h'), 'inline int value() { return 1; }\n'));
    await replaceFirstLine(header, 'inline int value() { return 15; }');
    await open(write(path.join('dirty2', 'main.cpp'), '#include "value.h"\nint main() { return value(); }\n'));
    await withSetting('followIncludes', false, async () => {
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 15 });
    });
    assert.ok(!header.isDirty);
  },
});

// Clicking while something is still going on.
Object.assign(tests, {
  async 'only the last of several quick clicks builds and runs'() {
    let building = 0;
    let most = 0;
    const count = (change) => (e) => {
      if (e.execution.task.definition.step !== 'build') return;
      building += change;
      most = Math.max(most, building);
    };
    const subscriptions = [vscode.tasks.onDidStartTask(count(1)), vscode.tasks.onDidEndTask(count(-1))];
    try {
      await open(write('clicks.cpp',
        '#include <iostream>\n#include <fstream>\nint main() { std::ofstream("clicks.txt", std::ios::app) << "x"; return 8; }\n'));
      const clicks = [];
      for (const pause of [0, 1, 4, 8, 15, 30, 60]) {
        clicks.push(runButton());
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
      const results = await Promise.all(clicks);
      assert.deepStrictEqual(results.pop(), { built: true, exitCode: 8 });
      assert.ok(results.every((r) => r.exitCode !== 8), JSON.stringify(results));
      assert.strictEqual(fs.readFileSync(path.join(dir, 'clicks.txt'), 'utf8'), 'x');
      assert.strictEqual(most, 1, 'two builds were writing the same program at once');
    } finally {
      subscriptions.forEach((s) => s.dispose());
    }
  },

  async 'a click that can\'t build leaves the running build alone'() {
    await open(write('first.cpp', '#include <iostream>\nint main() { return 18; }\n'));
    const first = runButton();
    await open(write('notes.h', '\n'));
    await notificationsDuring(runButton);
    assert.deepStrictEqual(await first, { built: true, exitCode: 18 });
  },

  async 'clicking again stops a program in an endless loop'() {
    if (process.platform === 'win32') throw new Skip('Windows has no signals');
    const pidFile = path.join(dir, 'loop.pid');
    await open(write('loop.cpp',
      '#include <csignal>\n#include <fstream>\n#include <unistd.h>\nint main() { std::signal(SIGHUP, SIG_IGN); std::ofstream("loop.pid") << getpid() << std::endl; for (;;) usleep(1000); }\n'));
    const first = runButton();
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').endsWith('\n'));
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    try {
      await open(write('next.cpp', 'int main() { return 19; }\n'));
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 19 });
      await first;
      await waitFor(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      }, 5000);
    } catch (err) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
      throw err;
    }
  },

  async 'waits only once for a task whose end is never reported'() {
    if (!global.standInEditor) throw new Skip('needs an editor that never reports the end');
    if (process.platform === 'win32') throw new Skip('Windows has no execute permission');
    const broken = write('not-a-compiler', 'no execute permission\n');
    fs.chmodSync(broken, 0o644);
    await open(write('patient.cpp', 'int main() { return 34; }\n'));
    let started = false;
    const subscription = vscode.tasks.onDidStartTask(() => {
      started = true;
    });
    await withSetting('compiler', broken, async () => {
      runButton(); // never finishes
      await waitFor(() => started);
    });
    subscription.dispose();
    const click = async () => {
      const start = Date.now();
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 34 });
      return Date.now() - start;
    };
    const first = await click();
    const second = await click();
    assert.ok(first >= 4900, `the first click waits for the task to end, but took ${first} ms`);
    assert.ok(second < 4900, `the second click took ${second} ms`);
  },

  async 'Ctrl+C reaches the program once'() {
    if (process.platform === 'win32') throw new Skip('Windows has no signals');
    await open(write('ctrlc.cpp', [
      '#include <csignal>',
      '#include <fstream>',
      '#include <unistd.h>',
      'volatile std::sig_atomic_t n = 0;',
      'int main() {',
      '  std::signal(SIGINT, [](int) { n = n + 1; });',
      '  std::ofstream("ctrlc.ready") << "1";',
      '  while (n == 0) usleep(1000);',
      '  usleep(300000); usleep(300000);',
      '  return 40 + n;',
      '}',
      '',
    ].join('\n')));
    let pid;
    const subscription = vscode.tasks.onDidStartTaskProcess((e) => {
      if (e.execution.task.definition.step === 'run') pid = e.processId;
    });
    try {
      const running = runButton();
      await waitFor(() => fs.existsSync(path.join(dir, 'ctrlc.ready')) && pid !== undefined);
      // The terminal sends Ctrl+C to every process in the group.
      process.kill(-pid, 'SIGINT');
      assert.deepStrictEqual(await running, { built: true, exitCode: 41 });
    } finally {
      subscription.dispose();
    }
  },

  async 'does not pass its own environment on to the program'() {
    await open(write('env.cpp', '#include <cstdlib>\nint main() { return std::getenv("ELECTRON_RUN_AS_NODE") ? 1 : 0; }\n'));
    assert.deepStrictEqual(await runButton(), { built: true, exitCode: 0 });
  },
});

// Settings and Microsoft's configuration, as people write them.
Object.assign(tests, {
  async 'accepts the compiler path with the quotes "Copy as path" adds'() {
    await withSetting('compiler', `"${findOnPath('g++')}" `, async () => {
      await open(write('quoted.cpp', 'int main() { return 22; }\n'));
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 22 });
    });
  },

  async 'takes relative paths in compilerArgs from the file\'s folder'() {
    write(path.join('relative', 'my include', 'answer.h'), '#define ANSWER 27\n');
    await open(write(path.join('relative', 'main.cpp'), '#include <answer.h>\nint main() { return ANSWER; }\n'));
    await withSetting('compilerArgs', ['-Imy include'], async () => {
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 27 });
      if (global.standInEditor) assert.match(global.standInEditor.terminal.output, /g\+\+ .*main\.cpp/);
    });
  },

  async 'uses the settings of the folder the file is in'() {
    if (!folderOpen) throw new Skip('needs a folder open');
    const file = write('scoped.cpp', 'int main() { return ANSWER; }\n');
    const config = vscode.workspace.getConfiguration('cppRunButton', vscode.Uri.file(file));
    const target = vscode.ConfigurationTarget.WorkspaceFolder;
    await config.update('compilerArgs', ['-DANSWER=25'], target);
    try {
      await open(file);
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 25 });
    } finally {
      await config.update('compilerArgs', undefined, target);
    }
  },

  async 'accepts a single string where a setting wants a list'() {
    write(path.join('strings', 'more.cpp'), 'int more() { return ANSWER; }\n');
    await open(write(path.join('strings', 'main.cpp'), 'int more();\nint main() { return more(); }\n'));
    await withSetting('compilerArgs', '-DANSWER=23', () => withSetting('extraSources', 'more.cpp', async () => {
      assert.deepStrictEqual(await runButton(), { built: true, exitCode: 23 });
    }));
  },

  async 'reads a trailing comma that is followed by a comment'() {
    const { parseJsonc } = extension().cpptools;
    assert.deepStrictEqual(parseJsonc('\ufeff{ "a": [1, // one\n /* two */ ], // end\n}'), { a: [1] });
  },

  async 'reads the compiler from a folder with a $ in its name'() {
    if (!global.standInEditor) throw new Skip('the real editor can\'t switch folders during a test');
    const { workspace } = vscode;
    const saved = workspace.workspaceFolders;
    // $& and $' mean something in the replacement of String.replace.
    const folder = path.join(dir, "cash $& $' $$");
    const name = { linux: 'Linux', darwin: 'Mac', win32: 'Win32' }[process.platform];
    const properties = (compilerPath) => write(path.join(path.basename(folder), '.vscode', 'c_cpp_properties.json'),
      JSON.stringify({ configurations: [{ name, compilerPath }] }));
    workspace.workspaceFolders = [{ uri: vscode.Uri.file(folder), name: 'cash', index: 0 }];
    const config = workspace.getConfiguration('C_Cpp');
    try {
      const uri = vscode.Uri.file(path.join(folder, 'main.cpp'));
      const { configuredCompiler } = extension().cpptools;
      properties('${workspaceFolder}/bin/gcc');
      assert.strictEqual(configuredCompiler(uri), path.join(folder, 'bin', 'g++'));
      await config.update('default.compilerPath', path.join(folder, 'gcc'), vscode.ConfigurationTarget.Global);
      // The suffix tells it from the default itself, which is tried next.
      properties('${default}-13');
      assert.strictEqual(configuredCompiler(uri), path.join(folder, 'g++-13'));
    } finally {
      workspace.workspaceFolders = saved;
      await config.update('default.compilerPath', undefined, vscode.ConfigurationTarget.Global);
    }
  },

  async 'reads a file full of comments quickly'() {
    // The size is far beyond a real file, so that any search that starts over
    // at each comma or bracket takes minutes instead of a fraction of a second.
    const { parseJsonc } = extension().cpptools;
    const lines = 20000;
    const text = `{ "a": 1,\n${'// "x": 1, // old\n'.repeat(lines)}${'/* y */ '.repeat(lines)}//${'/'.repeat(lines)}\n` +
      `"list": [${'[1, /* z */ ],\n'.repeat(lines)}], "b": 2,${' '.repeat(lines)}}`;
    const start = Date.now();
    const { a, b, list } = parseJsonc(text);
    assert.deepStrictEqual([a, b, list.length, list[lines - 1]], [1, 2, lines, [1]]);
    const took = Date.now() - start;
    assert.ok(took < 3000, `took ${took} ms`);
  },
});

async function run() {
  await vscode.extensions.getExtension('xalrk.cpp-run-button').activate();
  // No real notifications: tests that care about the question set their own.
  answerCpptoolsQuestion(undefined);
  const results = [];
  const only = process.env.CPP_RUN_TEST_GREP;
  for (const [name, test] of Object.entries(tests)) {
    if (only && !new RegExp(only).test(name)) continue;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out after 60 s')), 60000);
    });
    try {
      await Promise.race([test(), timeout]);
      results.push({ name });
    } catch (err) {
      results.push(err instanceof Skip
        ? { name, skipped: err.message }
        : { name, error: String(err && err.stack ? err.stack : err) });
    } finally {
      clearTimeout(timer);
    }
    // The editor's console output doesn't reliably reach the terminal, so the
    // results go to a file that test/runTest.js prints. It is rewritten after
    // every test so a hang still leaves a record of how far it got.
    fs.writeFileSync(process.env.CPP_RUN_TEST_RESULTS, JSON.stringify(results));
  }
  const failures = results.filter((r) => r.error).length;
  if (failures) throw new Error(`${failures} test(s) failed`);
}

module.exports = { run };
