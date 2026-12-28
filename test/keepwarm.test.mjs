import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.removeAllListeners('warning');
const { DatabaseSync } = await import('node:sqlite');

const KEEPWARM = fileURLToPath(new URL('../keepwarm.mjs', import.meta.url));
const FAKE_T3 = fileURLToPath(new URL('./fake-t3.mjs', import.meta.url));
const THREAD = 'import:claudeAgent:11111111-1111-4111-8111-111111111111';
const SESSION = '22222222-2222-4222-8222-222222222222';
const MINUTE = 60_000;

const HIT = { usage: { cache_read_input_tokens: 200_000, cache_creation_input_tokens: 60 } };
const MISS = { usage: { cache_read_input_tokens: 15_000, cache_creation_input_tokens: 185_000 } };

let folder, env, t3Server;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'keepwarm-test-'));
  env = {
    ...process.env,
    KEEPWARM_HOME: path.join(folder, 'keepwarm'),
    T3CODE_HOME: path.join(folder, 't3'),
    CLAUDE_CONFIG_DIR: path.join(folder, 'claude'),
  };
  delete env.T3CODE_CLI_PATH;
  for (const name of ['keepwarm', 't3/bin', 't3/userdata', 'claude/projects/demo']) {
    fs.mkdirSync(path.join(folder, name), { recursive: true });
  }
  createT3Command();
  createT3Database();
  configureFakeT3({});
});

afterEach(() => {
  stopDaemon();
  t3Server?.kill();
  t3Server = null;
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test('the notice is shown the first time only, and the daemon does not use it up', async () => {
  writeState({ threads: [] });
  await runDaemonUntil((state) => state.daemon === null);
  assert.match(keepwarm().stdout, /IMPORTANT[^]*grey area[^]*will not be shown again[^]*The list is empty/);
  assert.doesNotMatch(keepwarm().stdout, /IMPORTANT/);
  assert.doesNotMatch(keepwarm('help').stdout, /IMPORTANT/);
});

test('add --here puts the thread on the list and starts the daemon, rm takes it off', () => {
  writeTranscript({ idleMinutes: 5 });
  env.T3CODE_THREAD_ID = THREAD;
  assert.match(keepwarm('add', '--here', '--default').stdout, /Demo thread: added for 6 h/);
  assert.equal(readState().threads.length, 1);
  process.kill(readState().daemon.pid, 0);

  assert.match(keepwarm('rm', '1').stdout, /Demo thread: taken off the list/);
  assert.deepEqual(readState().threads, []);
});

test('add refuses a thread whose cache is already cold', () => {
  writeTranscript({ idleMinutes: 70 });
  assert.match(keepwarm('add', THREAD).stdout, /not added, the last API call was 1 h 10 min ago/);
  assert.match(keepwarm().stdout, /The list is empty/);
});

test('add refuses a thread that uses the 5-minute cache', () => {
  writeTranscript({ idleMinutes: 1, cacheType: 'ephemeral_5m_input_tokens' });
  assert.match(keepwarm('add', THREAD).stdout, /not added, it uses the 5-minute cache/);
});

test('showing the list starts the daemon if it is gone, for example after a reboot', () => {
  writeTranscript({ idleMinutes: 20 });
  watch();
  assert.match(keepwarm().stdout, /#1 {2}Demo thread/);
  process.kill(readState().daemon.pid, 0);
});

test('showing the list first takes off a thread that went cold', () => {
  writeTranscript({ idleMinutes: 65 });
  watch();
  assert.match(keepwarm().stdout, /The list is empty/);
  assert.deepEqual(readState().threads, []);
  assert.match(keepwarm('log').stdout, /removed "Demo thread": the cache is probably gone/);
});

test('after an update of keepwarm, a daemon with the old code is replaced', () => {
  writeTranscript({ idleMinutes: 20 });
  watch({}, { daemon: { pid: process.pid, code: 'old', seenAt: Date.now() } });
  keepwarm();
  assert.notEqual(readState().daemon.pid, process.pid);
});

test('a thread that was used recently is left alone', async () => {
  writeTranscript({ idleMinutes: 20 });
  watch();
  await runDaemonUntil((state) => state.threads[0].contextTokens);
  assert.equal(countPings(), 0);
  assert.equal(readState().threads.length, 1);
});

test('a huge tool result at the end of the transcript does not make a thread look cold', () => {
  writeTranscript({ idleMinutes: 20 });
  watch({ lastApiAt: Date.now() - 20 * MINUTE });
  const content = [{ type: 'tool_result', content: 'x'.repeat(5 * 1024 * 1024) }];
  fs.appendFileSync(transcriptFile(), `${JSON.stringify({ type: 'user', timestamp: new Date(), message: { content } })}\n`);
  assert.match(keepwarm().stdout, /#1 {2}Demo thread/);
});

test('a thread that is idle for 50 minutes gets a ping', async () => {
  await openT3();
  writeTranscript({ idleMinutes: 52 });
  watch();
  await runDaemonUntil((state) => state.threads[0].lastPing);
  assert.equal(countPings(), 1);
  assert.equal(readState().threads.length, 1);
});

test('a thread that went cold is taken off the list without a ping', async () => {
  await openT3();
  writeTranscript({ idleMinutes: 65 });
  watch();
  await runDaemonUntil((state) => state.daemon === null);
  assert.equal(countPings(), 0);
  assert.deepEqual(readState().threads, []);
  assert.match(keepwarm('log').stdout, /removed "Demo thread": the cache is probably gone/);
});

test('a thread is taken off the list when you have not used it for the chosen number of hours', async () => {
  writeTranscript({ idleMinutes: 20 });
  watch({ hours: 0.25, lastRealAt: 0 });
  await runDaemonUntil((state) => state.daemon === null);
  assert.deepEqual(readState().threads, []);
  assert.match(keepwarm('log').stdout, /removed "Demo thread": no activity from you for 0.25 h/);
});

test('when T3 is closed, its server is started for the ping and stopped after it', async () => {
  writeTranscript({ idleMinutes: 52 });
  watch();
  assert.match(keepwarm('ping', '1').stdout, /cache HIT, read 200k tokens/);
  assert.equal(readState().server, null);
  const { pid } = JSON.parse(fs.readFileSync(path.join(folder, 't3/userdata/server-runtime.json'), 'utf8'));
  await waitUntil(() => !isRunning(pid));
});

test('a T3 server that keepwarm did not start is never stopped', async () => {
  await openT3();
  const yesterday = Date.now() - 24 * 60 * MINUTE;
  writeState({ server: { pid: t3Server.pid, startedAt: yesterday } });
  await runDaemonUntil((state) => state.server === null && state.daemon === null);
  process.kill(t3Server.pid, 0);
});

test('with "set server off", a closed T3 stays closed', () => {
  writeTranscript({ idleMinutes: 52 });
  watch();
  keepwarm('set', 'server', 'off');
  assert.match(keepwarm('ping', '1').stdout, /T3 is closed/);
  assert.equal(countPings(), 0);
});

test('a ping that misses the cache takes the thread off the list', async () => {
  await openT3();
  configureFakeT3({ answer: MISS });
  writeTranscript({ idleMinutes: 52 });
  watch();
  assert.match(keepwarm('ping', '1').stdout, /cache MISS, read 15k tokens, wrote 185k. Taken off the list/);
  assert.deepEqual(readState().threads, []);
});

test('a thread with an open question is never pinged, because the ping would answer it', async () => {
  await openT3();
  configureFakeT3({ thread: { status: 'waiting', pendingRequestCount: 1 } });
  writeTranscript({ idleMinutes: 52 });
  watch();
  assert.match(keepwarm('ping', '1').stdout, /waiting for your answer/);
  assert.equal(countPings(), 0);
  assert.equal(readState().threads.length, 1);
});

test('a damaged state file gives an error and is not overwritten', () => {
  const file = path.join(folder, 'keepwarm/state.json');
  fs.writeFileSync(file, '{"threads": [');
  assert.match(keepwarm('set', 'hours', '3').stderr, /cannot read/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"threads": [');
});

test('changes made at the same moment are all saved', async () => {
  const threads = Array.from({ length: 12 }, (_, i) => ({ threadId: `${i}`.padStart(8, 'a'), title: `${i}` }));
  writeState({ threads });
  await Promise.all(threads.map(({ threadId }) => new Promise((resolve) => {
    spawn(process.execPath, [KEEPWARM, 'rm', threadId], { env, stdio: 'ignore' }).on('close', resolve);
  })));
  assert.deepEqual(readState().threads, []);
});

function keepwarm(...args) {
  return spawnSync(process.execPath, [KEEPWARM, ...args], { env, encoding: 'utf8', input: '' });
}

function readState() {
  return JSON.parse(fs.readFileSync(path.join(folder, 'keepwarm/state.json'), 'utf8'));
}

function writeState(state) {
  fs.writeFileSync(path.join(folder, 'keepwarm/state.json'), JSON.stringify(state));
}

function watch(changes = {}, state = {}) {
  const thread = { threadId: THREAD, title: 'Demo thread', hours: 6, pings: 0, lastRealAt: Date.now(), ...changes };
  writeState({ ...state, threads: [thread] });
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stopDaemon() {
  try {
    const { pid } = readState().daemon;
    if (pid !== process.pid) process.kill(pid);
  } catch {}
}

async function runDaemonUntil(isExpected) {
  const daemon = spawn(process.execPath, [KEEPWARM, '__daemon'], { env, stdio: 'ignore' });
  try {
    await waitUntil(() => isExpected(readState()));
  } finally {
    daemon.kill();
  }
}

async function waitUntil(condition) {
  const giveUpAt = Date.now() + 15_000;
  for (;;) {
    try {
      if (condition()) return;
    } catch {}
    assert.ok(Date.now() < giveUpAt, `gave up waiting for: ${condition}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const transcriptFile = () => path.join(folder, 'claude/projects/demo', `${SESSION}.jsonl`);
const countPings = () => fs.readFileSync(transcriptFile(), 'utf8').split('[keep-warm ping]').length - 1;

function writeTranscript({ idleMinutes, cacheType = 'ephemeral_1h_input_tokens' }) {
  const timestamp = new Date(Date.now() - idleMinutes * MINUTE).toISOString();
  const usage = { cache_read_input_tokens: 190_000, cache_creation_input_tokens: 10_000, cache_creation: { [cacheType]: 10_000 } };
  fs.writeFileSync(transcriptFile(), [
    { type: 'user', timestamp, message: { content: 'Hello' } },
    { type: 'assistant', timestamp, message: { usage } },
  ].map((entry) => `${JSON.stringify(entry)}\n`).join(''));
}

function configureFakeT3({ thread = {}, answer = HIT }) {
  fs.writeFileSync(path.join(folder, 't3/fake.json'), JSON.stringify({
    thread: { status: 'completed', archived: false, pendingRequestCount: 0, ...thread },
    transcript: transcriptFile(),
    answer,
  }));
}

async function openT3() {
  t3Server = spawn(process.execPath, [FAKE_T3, 'serve'], { env, stdio: 'ignore' });
  await waitUntil(() => fs.existsSync(path.join(folder, 't3/userdata/server-runtime.json')));
}

function createT3Command() {
  const bin = path.join(folder, 't3/bin');
  fs.writeFileSync(path.join(bin, 't3.cmd'), `@"${process.execPath}" "${FAKE_T3}" %*\r\n`);
  fs.writeFileSync(path.join(bin, 't3'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_T3}" "$@"\n`, { mode: 0o755 });
}

function createT3Database() {
  const db = new DatabaseSync(path.join(folder, 't3/userdata/statev2.sqlite'));
  db.exec(`
    create table orchestration_v2_projection_threads (thread_id, project_id, title, payload_json, archived_at, deleted_at);
    create table orchestration_v2_projection_provider_threads (thread_id, owner_node_id, updated_at, payload_json);
    create table orchestration_v2_projection_runs (status);
    create table projection_projects (project_id, title, workspace_root);
    insert into projection_projects values ('p1', 'Demo project', '/demo');`);
  db.prepare(`insert into orchestration_v2_projection_threads values (?, 'p1', 'Demo thread', '{}', null, null)`).run(THREAD);
  db.prepare('insert into orchestration_v2_projection_provider_threads values (?, null, 1, ?)')
    .run(THREAD, JSON.stringify({ driver: 'claudeAgent', nativeThreadRef: { nativeId: SESSION } }));
  db.close();
}
