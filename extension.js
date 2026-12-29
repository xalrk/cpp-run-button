'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');
const cpptools = require('./cpptools');

const TASK_TYPE = 'cppRunButton';
const TASK_SOURCE = 'C++ Run Button';

let extensionContext;

// Replaced by the tests, which can't see notifications.
const ui = {
  error: (message) => vscode.window.showErrorMessage(message),
  warning: (message) => vscode.window.showWarningMessage(message),
};

function activate(context) {
  extensionContext = context;
  context.subscriptions.push(
    vscode.commands.registerCommand('cppRunButton.run', buildAndRun)
  );
  // What vscode.extensions.getExtension(...).exports gives, for the tests.
  return { cpptools, ui };
}

function deactivate() {}

// Counts clicks, so an older click that is still building can tell that a
// newer one has taken over and must not start its program. A click takes over
// only once it has something to build: one that ends in an error message
// leaves an earlier click's build alone.
let clicks = 0;
let latestClick = 0;

// Files the editor treats as C++ but that are only ever #included.
const HEADER = /\.(h|hpp|hh|hxx|h\+\+|inl|ipp|tpp|txx)$/i;

// Compiles the file with the configured compiler, then runs the executable
// next to it. The result is returned so tests can check what happened.
async function buildAndRun(uri) {
  const click = ++clicks;
  const document = await findDocument(uri);
  if (!document) {
    ui.error('Open a C++ file to build and run it.');
    return { built: false };
  }
  if (document.isUntitled || document.uri.scheme !== 'file') {
    ui.warning('Save this file to disk before running it.');
    return { built: false };
  }
  if (HEADER.test(document.uri.fsPath)) {
    // g++ would turn it into a precompiled header, under the program's name.
    ui.warning(
      `${path.basename(document.uri.fsPath)} is a header file, which can't run by itself. ` +
        'Open the .cpp file that has main() and run that.'
    );
    return { built: false };
  }
  if (document.isDirty && !(await document.save())) {
    return { built: false };
  }
  // Not awaited: the build goes ahead while the question is showing.
  cpptools.offerToHideRunButton(extensionContext, document.uri).catch(() => {});

  const file = document.uri.fsPath;
  const dir = path.dirname(file);
  const exe = programPath(file);
  if (!exe) {
    return { built: false };
  }

  const config = vscode.workspace.getConfiguration('cppRunButton', document.uri);
  const compiler = findCompiler(config, document.uri);
  if (!compiler) {
    return { built: false };
  }
  // Other source files the program needs: the ones that go with the headers
  // it includes, plus any the user listed.
  const extra = asList(config.get('extraSources', [])).map((p) => path.resolve(dir, p));
  const found = findIncludedSources([file, ...extra], config.get('followIncludes', true));
  const sources = uniquePaths([file, ...found.sources, ...extra]).slice(1);
  if (!(await saveDirty([...found.visited, ...sources]))) {
    return { built: false };
  }
  // The editor replaces ${...} in a task's arguments, and nothing escapes it.
  const unusable = [file, ...found.sources].find((p) => p.includes('${'));
  if (unusable) {
    ui.error(`Can't build ${unusable}: rename it so that its path doesn't contain "\${".`);
    return { built: false };
  }
  const compilerArgs = asList(config.get('compilerArgs', []));
  const stopsEarly = optionWithoutProgram(compilerArgs);
  if (stopsEarly) {
    ui.error(
      `The option "${stopsEarly}" in "cppRunButton.compilerArgs" makes the compiler stop before there is ` +
        'a program to run. Remove it to build and run this file.'
    );
    return { built: false };
  }
  const { options, libraries } = splitCompilerArgs(compilerArgs);
  const args = [...options, file, ...sources, ...libraries, '-o', exe];
  const scope = vscode.workspace.getWorkspaceFolder(document.uri) || vscode.TaskScope.Workspace;

  // A program still waiting for input would keep its terminal busy, and on
  // Windows it would lock the .exe we are about to overwrite.
  if (click < latestClick) {
    return { built: false };
  }
  latestClick = click;
  await stopRunningTasks();
  await untilUnlocked(exe);
  if (click !== latestClick) {
    return { built: false };
  }

  // With no folder open the editor refuses to start a task terminal anywhere
  // but the home folder (https://github.com/microsoft/vscode/issues/293399),
  // and leaving cwd out makes it look for a workspace folder that isn't there.
  // So both steps start in the home folder, and the program is started through
  // run-in-dir.js, which moves into the file's folder first. The compiler gets
  // absolute paths and doesn't care, unless the user's own arguments have
  // relative ones in them (-Iinclude): then it is started that way too.
  const noFolderOpen = !vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0;
  const env = compilerEnv(compiler);
  const cwdOptions = { cwd: noFolderOpen ? os.homedir() : dir, env };
  const inDir = (...params) =>
    new vscode.ProcessExecution(process.execPath, [path.join(__dirname, 'run-in-dir.js'), ...params], {
      ...cwdOptions,
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    });
  // Windows starts .cmd and .bat files only through a shell, which the script
  // doesn't use.
  const compilerFile = findExecutable(compiler);
  const compileInDir = noFolderOpen && compilerArgs.length > 0 && !/\.(cmd|bat)$/i.test(compilerFile);

  const earlier = fileState(exe);
  const buildStart = Date.now();
  const build = await runTask(
    { type: TASK_TYPE, step: 'build', file },
    scope,
    compileInDir
      ? inDir('--echo', dir, compilerFile, ...args)
      : new vscode.ProcessExecution(compiler, args, cwdOptions),
    { clear: config.get('clearTerminal', true), focus: false, echo: !compileInDir }
  );
  if (!build.started) {
    ui.error(`Couldn't start the compiler "${compiler}".`);
    return { built: false };
  }
  if (build.exitCode !== 0) {
    return { built: false, exitCode: build.exitCode };
  }
  if (click !== latestClick) {
    return { built: true };
  }

  // An earlier program that the compiler left alone must not pass for the new
  // one. It counts as left alone only if it is also older than this build,
  // since some USB sticks round times to two seconds.
  const built = fileState(exe);
  const leftAlone = built && built === earlier && fs.statSync(exe).mtimeMs < buildStart - 2000;
  if (!built || leftAlone) {
    ui.error(
      `The compiler finished without an error, but there is no ${leftAlone ? 'new ' : ''}program at ${exe}. ` +
        'Check "cppRunButton.compilerArgs" for options that skip linking, such as -c, ' +
        'and check that your antivirus didn\'t remove the program.'
    );
    return { built: false, exitCode: 0 };
  }

  // Outside Windows the program always goes through run-in-dir.js, because the
  // terminal reports a program killed by a signal (a segmentation fault, say)
  // as having ended with exit code 0, and there is no shell to say otherwise.
  const execution = noFolderOpen || process.platform !== 'win32'
    ? inDir(dir, exe)
    : new vscode.ProcessExecution(exe, [], cwdOptions);
  // The build step already echoed what is going on, and the command line would
  // mostly show the editor's own executable. It shares the build's terminal, so
  // clearing there (cppRunButton.clearTerminal) already covers this step.
  const run = await runTask(
    { type: TASK_TYPE, step: 'run', file },
    scope,
    execution,
    { clear: false, focus: true, echo: false }
  );
  return { built: true, exitCode: run.exitCode };
}

// Where the program for a source file goes: next to it, under the same name.
// On Linux and macOS that name has no extension, so it can already belong to a
// folder or to a file of the user's (grades.cpp reading a file called grades),
// and the compiler would overwrite the file. The program is then called
// grades.run. Shows an error and returns undefined if that is taken too.
function programPath(file) {
  const base = path.join(path.dirname(file), path.parse(file).name);
  if (process.platform === 'win32') return `${base}.exe`;
  const candidates = [base, `${base}.run`];
  const exe = candidates.find(isFreeForProgram);
  if (!exe) {
    ui.error(
      `Can't write the program: ${candidates.join(' and ')} already exist and aren't compiled programs.`
    );
  }
  return exe;
}

// The first bytes of compiled programs (ELF, and Mach-O in its variants), and of
// the precompiled headers that version 0.4.0 and older left behind when the
// button was clicked in a header. Windows programs aren't among them: they end
// in .exe, and all that marks them is "MZ", which a text can start with too.
const PROGRAM_MAGIC = /^(7f454c46|feedfac[ef]|c[ef]faedfe|cafebabe|67706368)/;

function isFreeForProgram(p) {
  let fd;
  try {
    // Opening a named pipe would wait for someone to write to it.
    if (!fs.statSync(p).isFile()) return false;
    fd = fs.openSync(p, 'r');
    const start = Buffer.alloc(4);
    const length = fs.readSync(fd, start, 0, 4, 0);
    return PROGRAM_MAGIC.test(start.toString('hex', 0, length));
  } catch (err) {
    return err.code === 'ENOENT';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Something that changes when a file is written again, or undefined if there is
// no such file.
function fileState(p) {
  try {
    const { ino, size, mtimeMs } = fs.statSync(p);
    return [ino, size, mtimeMs].join();
  } catch {
    return undefined;
  }
}

// The first option that makes the compiler stop before linking, if any. With
// most of these it would write something else under the program's name: an
// object file, assembler code, or preprocessed source.
function optionWithoutProgram(args) {
  return args.find((arg, i) =>
    /^(-c|-S|-E|-MM?|-fsyntax-only|--compile|--assemble|--preprocess)$/.test(arg) &&
    // -Xlinker -E is an option for the linker.
    !/^-X(linker|assembler|preprocessor|clang)$/.test(args[i - 1]));
}

// A list setting may hold a single string, since nothing stops people from
// writing "compilerArgs": "-Wall".
function asList(value) {
  return value ? [].concat(value) : [];
}

// Libraries only count if they come after the files that use them, so from the
// first library on, compilerArgs go behind the source files.
function splitCompilerArgs(args) {
  const first = args.findIndex((a) => /^-l|^-Wl,|\.(a|lib|dylib|so(\.\d+)*)$/.test(a));
  return first < 0
    ? { options: args, libraries: [] }
    : { options: args.slice(0, first), libraries: args.slice(first) };
}

// On Windows, a MinGW compiler needs the DLLs in its own folder, and so do the
// programs it makes (libstdc++-6.dll). Without them both end without a word.
// They are found through PATH, so a compiler given by its path gets its folder
// added there.
function compilerEnv(compiler) {
  if (process.platform !== 'win32' || !/[\\/]/.test(compiler)) return {};
  return { PATH: `${path.dirname(compiler)};${process.env.PATH || ''}` };
}

// Windows locks the .exe of a running program, and the editor reports a task
// as ended slightly before its process is gone.
async function untilUnlocked(exe) {
  if (process.platform !== 'win32') return;
  for (let tries = 0; tries < 30; tries++) {
    try {
      fs.closeSync(fs.openSync(exe, 'r+'));
      return;
    } catch (err) {
      if (err.code === 'ENOENT') return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// The compiler to use: the cppRunButton.compiler setting if the user set it,
// otherwise g++ from PATH, otherwise the compiler Microsoft C/C++ is set up
// with. Checked up front because a task whose program doesn't exist never
// reports that it ended. Shows an error and returns undefined if none is found.
function findCompiler(config, uri) {
  const setting = config.inspect('compiler') || {};
  // Without the quotes that "Copy as path" in Windows puts around a path.
  const chosen = [setting.workspaceFolderValue, setting.workspaceValue, setting.globalValue]
    .map((value) => (typeof value === 'string' ? value.trim().replace(/^"(.*)"$/, '$1') : ''))
    .find(Boolean);
  if (chosen) {
    if (findExecutable(chosen)) return chosen;
    ui.error(
      `Couldn't find the compiler "${chosen}" set in "cppRunButton.compiler". ` +
        'Check that it is installed, and use its full path if it is not on your PATH.'
    );
    return undefined;
  }

  if (findExecutable('g++')) return 'g++';
  const configured = cpptools.configuredCompiler(uri);
  if (configured && findExecutable(configured)) return configured;

  ui.error(
    'Couldn\'t find g++. Install it and make sure it is on your PATH, ' +
      'or set "cppRunButton.compiler" to the full path of your compiler.'
  );
  return undefined;
}

const SOURCE_EXTENSIONS = ['.cpp', '.cc', '.cxx'];

// The source files that go with the headers a file includes. For each
// #include "foo.h" (looked up from the including file's folder), foo.cpp,
// foo.cc or foo.cxx next to the header is added to the build, and the search
// continues through that header and source, so main -> a.h -> b.h is followed
// all the way. A file that is itself #included somewhere (the
// `#include "stack.cpp"` pattern for templates) is left out, since compiling it
// again on its own would define everything twice.
//
// The search starts from all of `files`. With followSources off it only goes
// through the headers.
//
// Returns { sources, visited }: visited is every file read on the way, so
// their unsaved edits can be saved before the build.
function findIncludedSources(files, followSources) {
  const seen = new Set(files.map(fileKey));
  const included = new Set();
  const sources = [];
  const visited = [...files];
  const queue = [...files];
  const visit = (p) => {
    const key = fileKey(p);
    if (seen.has(key) || !isFile(p)) return false;
    seen.add(key);
    visited.push(p);
    queue.push(p);
    return true;
  };
  while (queue.length) {
    const current = queue.pop();
    const text = readCurrent(current);
    if (text === undefined) continue;
    for (const match of withoutComments(text).matchAll(/^\s*#\s*include\s*"([^"\n]+)"/gm)) {
      const header = path.resolve(path.dirname(current), match[1]);
      included.add(fileKey(header));
      visit(header); // headers can include other headers
      if (!followSources) continue;
      const base = header.replace(/\.(h|hpp|hh|hxx|h\+\+)$/i, '');
      if (base === header) continue; // not a header, e.g. #include "impl.cpp"
      // Only the first match, so foo.cpp and a stray foo.cc aren't both linked.
      const source = SOURCE_EXTENSIONS.map((ext) => base + ext).find(isFile);
      if (source && visit(source)) sources.push(source);
    }
  }
  return { sources: sources.filter((s) => !included.has(fileKey(s))), visited };
}

// C++ code with its comments and raw strings blanked out, so that an #include
// inside one doesn't count. Ordinary strings and character literals are matched
// too, since they can contain what looks like the start of a comment.
function withoutComments(text) {
  const token =
    /(?<!\w)(?:u8|[uUL])?R"([^()\\\s]{0,16})\([\s\S]*?(?:\)\1"|$)|"(?:\\[\s\S]|[^"\\\n])*"?|(?<![0-9a-fA-F])'(?:\\.|[^'\\\n]){1,12}'|\/\/.*|\/\*[\s\S]*?(?:\*\/|$)/g;
  return text.replace(token, (t) => (/^["']/.test(t) ? t : ' '));
}

// A file's text as the editor has it, so includes added but not yet saved
// count too, or else as it is on disk.
function readCurrent(file) {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && samePath(d.uri.fsPath, file));
  if (open) return open.getText();
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// The same text for every path that leads to the same file: through a symbolic
// link, or in other capitals where the file system ignores those (Windows, and
// macOS by default).
function fileKey(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.normalize(p);
  }
}

function samePath(a, b) {
  return fileKey(a) === fileKey(b);
}

function uniquePaths(paths) {
  const seen = new Set();
  return paths.filter((p) => {
    const key = fileKey(p);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Saves unsaved edits in these files, so the build doesn't compile stale
// copies. Only these, not everything that is open. False if a save failed.
async function saveDirty(files) {
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.isDirty && doc.uri.scheme === 'file' && files.some((f) => samePath(f, doc.uri.fsPath))) {
      if (!(await doc.save())) return false;
    }
  }
  return true;
}

async function findDocument(uri) {
  if (uri instanceof vscode.Uri) {
    return vscode.workspace.openTextDocument(uri);
  }
  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document.languageId === 'cpp') {
    return editor.document;
  }
  return undefined;
}

// Looks a command up the way the OS would: a path is checked directly, a bare
// name is searched for on PATH (with PATHEXT extensions on Windows).
function findExecutable(command) {
  const extensions = process.platform === 'win32'
    ? ['', ...(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';')]
    : [''];
  const candidates = command.includes('/') || command.includes(path.sep)
    ? [command]
    : (process.env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, command));
  for (const candidate of candidates) {
    const found = extensions.map((ext) => candidate + ext).find(isFile);
    if (found) return found;
  }
  return undefined;
}

// Starts at the time so that it can't repeat the ids of tasks that were left
// running when the extension was restarted.
let nextTaskId = Date.now();

// The ids of the tasks started below that haven't ended. The editor lists a
// task in tasks.taskExecutions only a moment after it was asked to start it,
// and a click in that moment has to know about the task too.
const unfinished = new Set();

// The ids of tasks that never reported their end after they were stopped. The
// editor goes on listing them, but no click waits for one a second time.
const givenUp = new Set();

// Runs one task and resolves when it ends. Tasks are matched by an id in
// their definition rather than by TaskExecution, since the end events can
// arrive before executeTask() resolves for a process that exits immediately.
function runTask(definition, scope, execution, { clear, focus, echo }) {
  const id = nextTaskId++;
  const task = new vscode.Task({ ...definition, id }, scope, definition.step, TASK_SOURCE, execution, []);
  task.presentationOptions = {
    reveal: vscode.TaskRevealKind.Always,
    panel: vscode.TaskPanelKind.Shared,
    showReuseMessage: false,
    echo,
    clear,
    focus,
  };

  const isOurs = (e) =>
    e.execution.task.definition.type === TASK_TYPE && e.execution.task.definition.id === id;

  unfinished.add(id);
  return new Promise((resolve, reject) => {
    let started = false;
    let exitCode;
    const subscriptions = [
      // A process that fails to launch still gets a start event, just
      // without a process id.
      vscode.tasks.onDidStartTaskProcess((e) => {
        if (isOurs(e) && e.processId !== undefined) started = true;
      }),
      vscode.tasks.onDidEndTaskProcess((e) => {
        if (isOurs(e)) exitCode = e.exitCode;
      }),
      vscode.tasks.onDidEndTask((e) => {
        if (!isOurs(e)) return;
        subscriptions.forEach((s) => s.dispose());
        resolve({ started, exitCode });
      }),
    ];
    vscode.tasks.executeTask(task).then(undefined, (err) => {
      subscriptions.forEach((s) => s.dispose());
      reject(err);
    });
  }).finally(() => unfinished.delete(id));
}

// Stops our tasks that are still running and resolves once they have ended.
//
// tasks.taskExecutions lists a task as soon as it is requested, but a
// terminate() sent before the task has really started is silently ignored,
// so it is repeated until the end event arrives. The end events are counted
// rather than polling tasks.taskExecutions, which still lists a task while
// its end event is being delivered.
function stopRunningTasks() {
  const ours = () => vscode.tasks.taskExecutions.filter((e) => e.task.definition.type === TASK_TYPE);
  const listed = () => ours().filter((e) => !givenUp.has(e.task.definition.id));
  // In case one is running after all.
  ours().filter((e) => givenUp.has(e.task.definition.id)).forEach((e) => e.terminate());
  const running = new Set([...unfinished, ...listed().map((e) => e.task.definition.id)]);
  if (running.size === 0) return Promise.resolve();

  return new Promise((resolve) => {
    const done = () => {
      subscription.dispose();
      clearInterval(retry);
      clearTimeout(giveUp);
      resolve();
    };
    const subscription = vscode.tasks.onDidEndTask((e) => {
      if (e.execution.task.definition.type !== TASK_TYPE) return;
      running.delete(e.execution.task.definition.id);
      if (running.size === 0) done();
    });
    const terminate = () => listed()
      .filter((e) => running.has(e.task.definition.id))
      .forEach((e) => e.terminate());
    const retry = setInterval(terminate, 250);
    // Never leave the button stuck if an end event goes missing, and don't
    // wait for the same one again on the next click.
    const giveUp = setTimeout(() => {
      running.forEach((id) => {
        unfinished.delete(id);
        givenUp.add(id);
      });
      done();
    }, 5000);
    terminate();
  });
}

module.exports = { activate, deactivate };
