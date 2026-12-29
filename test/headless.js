'use strict';

// Runs the test suite in plain Node, against the stand-in for the editor in
// standInEditor.js. It needs only g++, so it works without a desktop session
// or an editor, but it can't show how the real terminal panel behaves: run
// test/runTest.js too before a release.
//
// Usage: node test/headless.js
// CPP_RUN_TEST_GREP works as in test/runTest.js.

const { spawnSync } = require('child_process');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');

async function runSuite(mode) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const dir = process.env.CPP_RUN_TEST_DIR;
  const editor = require('./standInEditor').createEditor({
    folders: mode === 'folder' ? [dir] : [],
    properties: manifest.contributes.configuration.properties,
  });

  const load = Module._load;
  Module._load = (request, ...rest) => (request === 'vscode' ? editor.vscode : load(request, ...rest));

  const state = new Map();
  const extension = {
    exports: undefined,
    activate: async () => {
      extension.exports = require(path.join(root, manifest.main)).activate({
        subscriptions: [],
        globalState: { get: (key) => state.get(key), update: async (key, value) => state.set(key, value) },
      });
    },
  };
  editor.extensions.set(`${manifest.publisher}.${manifest.name}`, extension);
  global.standInEditor = editor;
  await require('./suite').run();
}

function launch(label, mode) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpp-run-button-')));
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work);
  const results = path.join(tmp, 'results.json');
  console.log(`\n=== ${label} ===`);
  const { status } = spawnSync(process.execPath, [__filename, mode], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, CPP_RUN_TEST_DIR: work, CPP_RUN_TEST_RESULTS: results },
  });
  const summary = fs.existsSync(results) ? JSON.parse(fs.readFileSync(results, 'utf8')) : [];
  for (const { name, error, skipped } of summary) {
    if (error) console.log(`  FAIL  ${name}\n        ${error}`);
    else if (skipped) console.log(`  skip  ${name} (${skipped})`);
    else console.log(`  ok    ${name}`);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  return status === 0 && summary.length > 0;
}

if (process.argv[2]) {
  runSuite(process.argv[2]).then(() => process.exit(0), (err) => {
    console.error(err.message);
    process.exit(1);
  });
} else {
  const passed = [launch('folder open', 'folder'), launch('no folder', 'loose')];
  console.log('\n=== what it would do on Windows ===');
  require('./windows').run().then((ok) => {
    const all = ok && passed.every(Boolean);
    console.log(all ? '\nAll tests passed.' : '\nSome tests failed.');
    if (!all) process.exit(1);
  });
}
