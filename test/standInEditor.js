'use strict';

// A stand-in for the parts of the editor's API that the extension and its
// tests use, for running the test suite without an editor (test/headless.js).
// The processes it starts are real: the compiler compiles and the program
// runs. What it copies from the real editor are the habits the extension has
// to live with:
//
// - A task is listed in tasks.taskExecutions only after a round trip to the
//   main process, and terminate() is ignored until the task has started.
// - terminate() sends SIGHUP to the process the task started, and only to it.
//   The task then ends without an exit code.
// - A process killed by a signal is reported with exit code 0, because the
//   terminal keeps the exit code and drops the signal number.
// - Tasks get the window's environment, not later changes to process.env in
//   the extension host.
// - A task whose program doesn't exist starts, but never reports an end.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const turn = () => new Promise((resolve) => setTimeout(resolve, 5));

class Emitter {
  constructor() {
    this.listeners = new Set();
    this.event = (listener) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
  }
  fire(e) {
    for (const listener of [...this.listeners]) listener(e);
  }
}

class Uri {
  constructor(scheme, fsPath) {
    this.scheme = scheme;
    this.fsPath = fsPath;
    this.path = fsPath;
  }
  static file(p) {
    return new Uri('file', p);
  }
  toString() {
    return `${this.scheme}://${this.fsPath}`;
  }
}

class Document {
  constructor(uri, text, languageId) {
    this.uri = uri;
    this.text = text;
    this.languageId = languageId;
    this.isUntitled = uri.scheme === 'untitled';
    this.isDirty = false;
  }
  getText() {
    return this.text;
  }
  lineAt(line) {
    const lines = this.text.split('\n');
    const start = lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0);
    return { range: { start, end: start + lines[line].length } };
  }
  async save() {
    await turn();
    try {
      fs.writeFileSync(this.uri.fsPath, this.text);
    } catch {
      return false;
    }
    this.isDirty = false;
    return true;
  }
}

class WorkspaceEdit {
  constructor() {
    this.edits = [];
  }
  replace(uri, range, text) {
    this.edits.push({ uri, range, text });
  }
}

class ProcessExecution {
  constructor(process, args, options) {
    Object.assign(this, { process, args, options });
  }
}

class Task {
  constructor(definition, scope, name, source, execution, problemMatchers) {
    Object.assign(this, { definition, scope, name, source, execution, problemMatchers, presentationOptions: {} });
  }
}

// folders: the folders open in the window. properties: the settings in
// package.json, by full name.
function createEditor({ folders, properties = {} }) {
  const messages = [];
  const documents = [];
  const settings = { Global: new Map(), Workspace: new Map(), WorkspaceFolder: new Map() };
  const extensions = new Map();
  const commands = new Map();
  const executions = new Set();
  const windowEnv = { ...process.env };
  const events = {
    onDidStartTask: new Emitter(),
    onDidStartTaskProcess: new Emitter(),
    onDidEndTaskProcess: new Emitter(),
    onDidEndTask: new Emitter(),
  };
  // Everything printed by tasks, for the tests to look at.
  const terminal = { output: '', child: undefined, sendText: (text) => terminal.child.stdin.write(`${text}\n`) };

  const window = {
    activeTextEditor: undefined,
    activeTerminal: terminal,
    showTextDocument: async (document) => {
      window.activeTextEditor = { document };
      return window.activeTextEditor;
    },
  };
  for (const kind of ['showErrorMessage', 'showWarningMessage', 'showInformationMessage']) {
    window[kind] = async (message) => {
      messages.push(message);
    };
  }

  const workspace = {
    workspaceFolders: folders.length
      ? folders.map((f, index) => ({ uri: Uri.file(f), name: path.basename(f), index }))
      : undefined,
    textDocuments: documents,
    getWorkspaceFolder: (uri) => (workspace.workspaceFolders || []).find(
      (f) => uri.scheme === 'file' && uri.fsPath.startsWith(f.uri.fsPath + path.sep)
    ),
    openTextDocument: async (target) => {
      const uri = typeof target === 'string' ? Uri.file(target) : target;
      let document = documents.find((d) => String(d.uri) === String(uri));
      if (!document) {
        const text = uri.scheme === 'file' ? fs.readFileSync(uri.fsPath, 'utf8') : '';
        const cpp = /\.(cpp|cc|cxx|c\+\+|h|hpp|hh|hxx|h\+\+|inl|ipp|tpp|txx)$/i.test(uri.fsPath);
        document = new Document(uri, text, cpp ? 'cpp' : 'plaintext');
        documents.push(document);
      }
      return document;
    },
    applyEdit: async ({ edits }) => {
      for (const { uri, range, text } of edits) {
        const document = await workspace.openTextDocument(uri);
        document.text = document.text.slice(0, range.start) + text + document.text.slice(range.end);
        document.isDirty = true;
      }
      return true;
    },
    getConfiguration: (section) => {
      const inspect = (key) => {
        const full = `${section}.${key}`;
        return {
          defaultValue: (properties[full] || {}).default,
          globalValue: settings.Global.get(full),
          workspaceValue: settings.Workspace.get(full),
          workspaceFolderValue: settings.WorkspaceFolder.get(full),
        };
      };
      return {
        inspect,
        get: (key, fallback) => {
          const v = inspect(key);
          return [v.workspaceFolderValue, v.workspaceValue, v.globalValue, v.defaultValue, fallback]
            .find((x) => x !== undefined);
        },
        update: async (key, value, target) => {
          await turn();
          // As in the editor: "window" is the scope a setting has by default.
          if (target === 'WorkspaceFolder' && (properties[`${section}.${key}`] || {}).scope !== 'resource') {
            throw new Error(`${section}.${key} can't be set for one folder`);
          }
          settings[target].set(`${section}.${key}`, value);
        },
      };
    },
  };

  async function executeTask(task) {
    await turn();
    let child;
    let terminated = false;
    const execution = {
      task,
      terminate: () => {
        if (!child) return;
        terminated = true;
        child.kill('SIGHUP');
      },
    };
    executions.add(execution);
    (async () => {
      await turn();
      const { process: program, args, options } = task.execution;
      if (task.presentationOptions.clear) terminal.output = '';
      if (task.presentationOptions.echo) terminal.output += `Executing task: ${[program, ...args].join(' ')}\n`;
      events.onDidStartTask.fire({ execution });
      const started = spawn(program, args, {
        cwd: options.cwd,
        env: { ...windowEnv, ...options.env },
        // Its own process group, as in a terminal, so that a test can press
        // Ctrl+C by signalling the group.
        detached: process.platform !== 'win32',
      });
      for (const stream of [started.stdout, started.stderr]) {
        stream.on('data', (data) => {
          terminal.output += data;
        });
      }
      started.stdin.on('error', () => {});
      started.on('error', () => events.onDidStartTaskProcess.fire({ execution, processId: undefined }));
      if (started.pid === undefined) return;
      await turn();
      child = started;
      terminal.child = started;
      events.onDidStartTaskProcess.fire({ execution, processId: started.pid });
      const exitCode = await new Promise((resolve) => {
        if (started.exitCode !== null || started.signalCode !== null) resolve(started.exitCode || 0);
        else started.on('exit', (code) => resolve(code || 0));
      });
      await turn();
      events.onDidEndTaskProcess.fire({ execution, exitCode: terminated ? undefined : exitCode });
      events.onDidEndTask.fire({ execution });
      executions.delete(execution);
    })();
    return execution;
  }

  const vscode = {
    Uri,
    WorkspaceEdit,
    ProcessExecution,
    Task,
    TaskScope: { Global: 1, Workspace: 2 },
    TaskRevealKind: { Always: 1, Silent: 2, Never: 3 },
    TaskPanelKind: { Shared: 1, Dedicated: 2, New: 3 },
    ConfigurationTarget: { Global: 'Global', Workspace: 'Workspace', WorkspaceFolder: 'WorkspaceFolder' },
    window,
    workspace,
    commands: {
      registerCommand: (name, handler) => {
        commands.set(name, handler);
        return { dispose: () => commands.delete(name) };
      },
      executeCommand: async (name, ...args) => commands.get(name)(...args),
    },
    extensions: { getExtension: (id) => extensions.get(id) },
    tasks: {
      executeTask,
      get taskExecutions() {
        return [...executions];
      },
      ...Object.fromEntries(Object.entries(events).map(([name, emitter]) => [name, emitter.event])),
    },
  };
  return { vscode, messages, terminal, extensions };
}

module.exports = { createEditor };
