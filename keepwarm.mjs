#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

process.removeAllListeners('warning');
const { DatabaseSync } = await import('node:sqlite');

const WINDOWS = process.platform === 'win32';
const HOME = os.homedir();
const SCRIPT = fileURLToPath(import.meta.url);

const DATA_DIR = process.env.KEEPWARM_HOME || path.join(HOME, '.keepwarm');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const LOCK_FILE = path.join(DATA_DIR, 'state.lock');
const LOG_FILE = path.join(DATA_DIR, 'keepwarm.log');

const T3_HOME = process.env.T3CODE_HOME || path.join(HOME, '.t3');
const T3_DB = path.join(T3_HOME, 'userdata', 'statev2.sqlite');
const T3_SERVER_FILE = path.join(T3_HOME, 'userdata', 'server-runtime.json');
const T3_CLI = findT3Cli();
const CLAUDE_PROJECTS = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), 'projects');

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const PING_MARKER = '[keep-warm ping]';
const DEFAULT_SETTINGS = {
  intervalMinutes: 50,
  staleMinutes: 59,
  defaultHours: 6,
  checkSeconds: 60,
  startServer: true,
  pingMessage: `${PING_MARKER} Reply with exactly OK. Do not use any tools.`,
};
const SETTING_KEYS = {
  interval: 'intervalMinutes',
  stale: 'staleMinutes',
  hours: 'defaultHours',
  check: 'checkSeconds',
  server: 'startServer',
  message: 'pingMessage',
};

const FIRST_RUN_NOTICE = `==================== IMPORTANT ====================
keepwarm sends automatic messages to Claude from your account.

With a Claude subscription, this is a grey area. Anthropic's Consumer Terms don't allow access
through a bot or script, unless you use an API key or Anthropic explicitly permits it, and they
don't mention pings like these. Anthropic could limit or suspend your account.

You are responsible for how you use keepwarm. This message will not be shown again.
===================================================
`;

const THREAD_ID = /^[\w:-]{8,200}$/;
const BUSY_STATUSES = ['preparing', 'queued', 'starting', 'running'];
const PING_TIMEOUT = 10 * MINUTE;
const CLAIM_TIMEOUT = 15 * MINUTE;

const HELP = `keepwarm - keeps the Claude prompt cache of T3 Code threads warm

  Made for API keys with the one-hour cache. It also works with a Claude subscription, but that is
  a grey area in Anthropic's terms (see the README).

  keepwarm                            show the list. Every thread on it is kept warm
  keepwarm add [id] [options]         pick threads from a menu, or give a thread id
      --here                          the thread of this T3 terminal
      --hours N                       take it off the list after N hours without activity from you
      --default                       don't ask for the hours, use the default
      --project TEXT                  only show projects with TEXT in their name or folder
      --all                           also show threads whose cache is already cold
  keepwarm rm <#|id|all>              take threads off the list (same as "remove")
  keepwarm ping <#|id>                ping now and show if it hit the cache
  keepwarm log [N]                    what happened, and why threads left the list (last N lines, default 30)
  keepwarm set [key value]            show or change settings: ${Object.keys(SETTING_KEYS).join(', ')}
  keepwarm autostart [on|off|status]  continue with the list after you log in

  # is the number of the thread in the list, starting at 1.`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function formatDuration(ms) {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
  return minutes >= 1 ? `${minutes} min` : `${Math.floor(ms / SECOND)} s`;
}

function formatTime(timestamp) {
  if (!timestamp) return '-';
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatTokens(n) {
  if (n == null) return '-';
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function cut(text, length) {
  if (!text) return '';
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

function log(message) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    if (fs.statSync(LOG_FILE).size > 1_000_000) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch {}
  const time = new Date().toLocaleString('sv-SE');
  fs.appendFileSync(LOG_FILE, `${time} ${message}\n`);
}

function readState() {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`cannot read ${STATE_FILE}: ${error.message}`);
    state = {};
  }
  return { noticeShown: false, daemon: null, server: null, threads: [], ...state, settings: { ...DEFAULT_SETTINGS, ...state.settings } };
}

function writeState(state) {
  const temporary = `${STATE_FILE}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2));
  retryWhileBlocked(() => fs.renameSync(temporary, STATE_FILE));
}

function retryWhileBlocked(action) {
  for (let attempt = 1; ; attempt++) {
    try {
      return action();
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 40) throw error;
      sleepSync(25);
    }
  }
}

function acquireLock() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const giveUpAt = Date.now() + 15 * SECOND;
  for (;;) {
    try {
      fs.closeSync(retryWhileBlocked(() => fs.openSync(LOCK_FILE, 'wx')));
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() > giveUpAt) throw new Error('the state file is locked (is another keepwarm process stuck?)');
      try {
        if (Date.now() - fs.statSync(LOCK_FILE).mtimeMs > 10 * SECOND) fs.unlinkSync(LOCK_FILE);
      } catch {}
      sleepSync(50);
    }
  }
}

function withState(change) {
  acquireLock();
  try {
    const state = readState();
    const result = change(state);
    writeState(state);
    return result;
  } finally {
    retryWhileBlocked(() => fs.rmSync(LOCK_FILE, { force: true }));
  }
}

function patchThread(threadId, patch) {
  return withState((state) => {
    const thread = state.threads.find((t) => t.threadId === threadId);
    if (!thread) return null;
    return Object.assign(thread, typeof patch === 'function' ? patch(thread) : patch);
  });
}

function removeThread(threadId, reason) {
  const removed = withState((state) => {
    const index = state.threads.findIndex((t) => t.threadId === threadId);
    return index === -1 ? null : state.threads.splice(index, 1)[0];
  });
  if (removed) log(`removed "${cut(removed.title, 60)}": ${reason}`);
}

function countFailure(threadId, note) {
  const thread = patchThread(threadId, (t) => ({ note, failures: (t.failures || 0) + 1 }));
  if (thread?.failures >= 3) removeThread(threadId, `3 failures in a row, the last one: ${note}`);
}

function queryT3(query) {
  if (!fs.existsSync(T3_DB)) throw new Error(`no T3 Code database at ${T3_DB}`);
  const db = new DatabaseSync(T3_DB, { readOnly: true });
  try {
    return query(db);
  } finally {
    db.close();
  }
}

function parseSession(payloadJson) {
  const payload = JSON.parse(payloadJson);
  const sessionId = payload.nativeThreadRef?.nativeId;
  if (payload.driver !== 'claudeAgent' || !sessionId) return null;
  return { sessionId, contextTokens: payload.contextUsage?.usedTokens ?? null };
}

function findSession(threadId) {
  const row = queryT3((db) => db.prepare(
    `select payload_json from orchestration_v2_projection_provider_threads
     where thread_id = ? and owner_node_id is null order by updated_at desc limit 1`).get(threadId));
  return row ? parseSession(row.payload_json) : null;
}

function isT3Busy() {
  const statuses = BUSY_STATUSES.map((status) => `'${status}'`).join(', ');
  return queryT3((db) => db.prepare(
    `select 1 from orchestration_v2_projection_runs where status in (${statuses}) limit 1`).get()) !== undefined;
}

function listThreads() {
  const { threads, sessions, projects } = queryT3((db) => ({
    threads: db.prepare(
      `select thread_id, project_id, title, payload_json from orchestration_v2_projection_threads
       where archived_at is null and deleted_at is null`).all(),
    sessions: db.prepare(
      `select thread_id, payload_json from orchestration_v2_projection_provider_threads
       where owner_node_id is null order by updated_at`).all(),
    projects: db.prepare('select project_id, title, workspace_root from projection_projects').all(),
  }));
  const projectById = new Map(projects.map((p) => [p.project_id, p]));
  const sessionByThread = new Map();
  for (const row of sessions) {
    const session = parseSession(row.payload_json);
    if (session) sessionByThread.set(row.thread_id, session);
  }
  const transcripts = listTranscripts();

  const result = [];
  for (const thread of threads) {
    if (JSON.parse(thread.payload_json).lineage?.parentThreadId) continue;
    const session = sessionByThread.get(thread.thread_id);
    const transcript = session && transcripts.get(session.sessionId);
    if (!transcript) continue;
    const project = projectById.get(thread.project_id);
    result.push({
      threadId: thread.thread_id,
      title: thread.title,
      project: project?.title ?? '?',
      folder: project?.workspace_root ?? '',
      contextTokens: session.contextTokens,
      transcript,
      usedAt: fs.statSync(transcript).mtimeMs,
    });
  }
  return result.sort((a, b) => b.usedAt - a.usedAt);
}

function listTranscripts() {
  const files = new Map();
  if (!fs.existsSync(CLAUDE_PROJECTS)) return files;
  for (const folder of fs.readdirSync(CLAUDE_PROJECTS, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    const folderPath = path.join(CLAUDE_PROJECTS, folder.name);
    for (const name of fs.readdirSync(folderPath)) {
      if (name.endsWith('.jsonl')) files.set(path.basename(name, '.jsonl'), path.join(folderPath, name));
    }
  }
  return files;
}

function readTail(file, maxBytes) {
  const handle = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(handle);
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    fs.readSync(handle, buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8');
    return start === 0 ? text : text.slice(text.indexOf('\n') + 1);
  } finally {
    fs.closeSync(handle);
  }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
}

function readTranscript(file, maxBytes = 4 * 1024 * 1024) {
  const result = { lastApiAt: null, lastRealAt: null, lastUsage: null, shortCache: false, ping: null };
  let answersPing = false;
  for (const line of readTail(file, maxBytes).split('\n')) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.isSidechain || !entry.message) continue;
    const { content, model, usage } = entry.message;
    const at = Date.parse(entry.timestamp);

    if (entry.type === 'user' && !entry.isMeta) {
      const text = textOf(content);
      if (!text) continue;
      answersPing = text.includes(PING_MARKER);
      if (answersPing) result.ping = { sentAt: at, usage: null, error: null };
      else result.lastRealAt = at;
    } else if (entry.type === 'assistant' && model === '<synthetic>') {
      if (answersPing) result.ping.error = textOf(content);
    } else if (entry.type === 'assistant' && usage) {
      result.lastApiAt = at;
      result.lastUsage = usage;
      if (answersPing) result.ping.usage ??= usage;
      else result.lastRealAt = at;
      const oneHour = usage.cache_creation?.ephemeral_1h_input_tokens;
      const fiveMinutes = usage.cache_creation?.ephemeral_5m_input_tokens;
      if (oneHour || fiveMinutes) result.shortCache = !oneHour;
    }
  }
  return result;
}

function contextSize(usage) {
  if (!usage) return null;
  return (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
}

function inspectThread(threadId, knownTranscript) {
  const session = findSession(threadId);
  if (!session) return { error: 'not a Claude thread, or not in the T3 database' };
  const isKnown = knownTranscript && path.basename(knownTranscript, '.jsonl') === session.sessionId && fs.existsSync(knownTranscript);
  const transcript = isKnown ? knownTranscript : listTranscripts().get(session.sessionId);
  if (!transcript) return { error: `no Claude transcript for session ${session.sessionId}` };
  const info = readTranscript(transcript);
  return { ...info, transcript, contextTokens: session.contextTokens ?? contextSize(info.lastUsage) };
}

function findT3Cli() {
  if (process.env.T3CODE_CLI_PATH) return process.env.T3CODE_CLI_PATH;
  const launcher = path.join(T3_HOME, 'bin', WINDOWS ? 't3.cmd' : 't3');
  return fs.existsSync(launcher) ? launcher : 't3';
}

function t3Command(...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(T3CODE_|ELECTRON_RUN_AS_NODE$)/i.test(name)));
  env.T3CODE_HOME = T3_HOME;
  if (WINDOWS) return [`"${T3_CLI}" ${args.join(' ')}`, [], { shell: true, windowsHide: true, env }];
  return [T3_CLI, args, { env }];
}

function showThread(threadId) {
  const [command, args, options] = t3Command('thread', 'show', threadId, '--json');
  const result = spawnSync(command, args, { ...options, encoding: 'utf8', timeout: MINUTE });
  if (result.status !== 0) return { error: (result.stderr || result.stdout || String(result.error ?? 'no output')).trim() };
  try {
    return JSON.parse(result.stdout).thread;
  } catch {
    return { error: 'unexpected output from t3' };
  }
}

function sendMessage(threadId, message) {
  return new Promise((resolve) => {
    const child = spawn(...t3Command('thread', 'send', threadId, '-', '--wait', '--json'));
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    const timer = setTimeout(() => killProcess(child.pid), PING_TIMEOUT);
    const finish = (ok) => {
      clearTimeout(timer);
      resolve({ ok, output: output.trim() });
    };
    child.on('error', (error) => {
      output += error.message;
      finish(false);
    });
    child.on('close', (code) => finish(code === 0));
    child.stdin.on('error', () => {});
    child.stdin.end(message);
  });
}

function killProcess(pid) {
  if (WINDOWS) {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {}
}

function readT3Server() {
  return JSON.parse(fs.readFileSync(T3_SERVER_FILE, 'utf8'));
}

async function isT3Running() {
  try {
    await fetch(readT3Server().origin, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(5 * SECOND) });
    return true;
  } catch {
    return false;
  }
}

async function startT3Server() {
  log('T3 is closed, starting its server');
  const startedAt = Date.now();
  const [command, args, options] = t3Command('serve', '--host', '127.0.0.1');
  const child = spawn(command, args, { ...options, cwd: HOME, detached: !WINDOWS, stdio: 'ignore' });
  let exited = false;
  child.on('exit', () => (exited = true));
  child.on('error', () => (exited = true));
  child.unref();
  withState((state) => { state.server = { pid: child.pid, startedAt }; });

  while (!exited && Date.now() < startedAt + MINUTE) {
    await sleep(500);
    if (await isT3Running()) return true;
  }
  if (!exited) killProcess(child.pid);
  withState((state) => { state.server = null; });
  return false;
}

async function stopT3Server() {
  const server = withState((state) => {
    const { server } = state;
    state.server = null;
    return server;
  });
  if (!server || !(await isT3Running())) return;
  const delay = Date.parse(readT3Server().startedAt) - server.startedAt;
  if (!(delay >= 0 && delay < MINUTE)) return;
  killProcess(server.pid);
  log('stopped the T3 server');
}

async function stopUnusedT3Server() {
  const { server, threads } = readState();
  if (!server) return true;
  if (threads.some(isBeingPinged) || isT3Busy()) return false;
  await stopT3Server();
  return true;
}

const isBeingPinged = (thread) => Boolean(thread.pingStartedAt) && Date.now() - thread.pingStartedAt < CLAIM_TIMEOUT;

function refreshThread(threadId) {
  const { settings, threads } = readState();
  const thread = threads.find((t) => t.threadId === threadId);
  if (!thread) return null;
  if (isBeingPinged(thread)) return thread;

  const info = inspectThread(threadId, thread.transcript);
  const lastApiAt = info.lastApiAt ?? thread.lastApiAt;
  const lastRealAt = Math.max(info.lastRealAt ?? 0, thread.lastRealAt);
  const idle = Date.now() - lastApiAt;
  let reason = info.error;
  if (!reason && Date.now() - lastRealAt >= thread.hours * HOUR) {
    reason = `no activity from you for ${thread.hours} h`;
  }
  if (!reason && idle >= settings.staleMinutes * MINUTE) {
    reason = `the cache is probably gone, the last API call was ${formatDuration(idle)} ago${thread.note ? ` (${thread.note})` : ''}`;
  }
  if (reason) {
    removeThread(threadId, reason);
    return null;
  }
  const { transcript, contextTokens, shortCache } = info;
  return patchThread(threadId, { transcript, contextTokens, lastApiAt, lastRealAt, shortCache });
}

async function pingThread(thread) {
  const { threadId, title } = thread;
  const claimed = withState((state) => {
    const current = state.threads.find((t) => t.threadId === threadId);
    if (!current || isBeingPinged(current)) return false;
    current.pingStartedAt = Date.now();
    return true;
  });
  if (!claimed) return 'not pinged, because another ping is still running';
  try {
    log(`pinging "${cut(title, 60)}", idle ${formatDuration(Date.now() - thread.lastApiAt)}`);
    const { text, lastPing, failed, remove } = await sendPing(thread);
    log(`pinged "${cut(title, 60)}": ${text}`);
    if (lastPing) patchThread(threadId, (t) => ({ lastPing, lastApiAt: lastPing.at, pings: t.pings + 1, failures: 0, note: '' }));
    else if (failed) countFailure(threadId, text);
    else patchThread(threadId, { note: text });
    if (!remove) return text;
    removeThread(threadId, text);
    return `${text}. Taken off the list.`;
  } finally {
    patchThread(threadId, { pingStartedAt: null });
  }
}

async function sendPing({ threadId, transcript, shortCache }) {
  const { settings } = readState();
  if (shortCache) return { text: 'the thread uses the 5-minute cache now, which pings cannot keep warm', remove: true };
  if (!(await isT3Running())) {
    if (!settings.startServer) return { text: 'T3 is closed' };
    if (!(await startT3Server())) return { text: 'T3 is closed and its server did not start' };
  }
  const t3Thread = showThread(threadId);
  if (t3Thread.error) return { text: `T3 gave an error: ${cut(t3Thread.error, 100)}` };
  if (t3Thread.archived) return { text: 'the thread was archived', remove: true };
  if (BUSY_STATUSES.includes(t3Thread.status)) return { text: `the thread is ${t3Thread.status}` };
  if (t3Thread.pendingRequestCount > 0) return { text: 'the thread is waiting for your answer' };

  const startedAt = Date.now();
  const sent = await sendMessage(threadId, settings.pingMessage);
  if (!sent.ok) return { text: `sending the ping failed: ${cut(sent.output, 120)}`, failed: true };

  let answer = null;
  for (let attempt = 0; attempt < 30 && !answer; attempt++) {
    const newest = readTranscript(transcript).ping;
    if (newest && newest.sentAt >= startedAt - MINUTE && (newest.usage || newest.error)) answer = newest;
    else await sleep(2 * SECOND);
  }
  if (!answer) return { text: 'the ping was sent, but its answer is not in the transcript', failed: true };
  if (!answer.usage) return { text: `Claude did not answer the ping: ${cut(answer.error, 120)}`, failed: true };

  const read = answer.usage.cache_read_input_tokens || 0;
  const written = answer.usage.cache_creation_input_tokens || 0;
  const hit = read > 0 && written <= read;
  return {
    text: `cache ${hit ? 'HIT' : 'MISS'}, read ${formatTokens(read)} tokens, wrote ${formatTokens(written)}`,
    lastPing: { at: answer.sentAt, read, written },
    remove: !hit,
  };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

const CODE_ID = createHash('sha256').update(fs.readFileSync(SCRIPT)).digest('hex').slice(0, 12);

function isDaemonRunning({ daemon }) {
  return Boolean(daemon) && daemon.code === CODE_ID && isAlive(daemon.pid) && Date.now() - daemon.seenAt < CLAIM_TIMEOUT;
}

async function runDaemon() {
  const registered = withState((state) => {
    if (isDaemonRunning(state)) return false;
    state.daemon = { pid: process.pid, code: CODE_ID, seenAt: Date.now() };
    return true;
  });
  if (!registered) return;
  log(`daemon started (pid ${process.pid})`);
  for (;;) {
    let pause = MINUTE;
    try {
      if (await runDaemonRound()) return;
      pause = readState().settings.checkSeconds * SECOND;
    } catch (error) {
      log(`error: ${error.stack}`);
    }
    await sleep(pause);
  }
}

async function runDaemonRound() {
  const isMine = (state) => state.daemon?.pid === process.pid;
  const { daemon, settings, threads } = readState();
  if (!isMine({ daemon })) {
    log('another daemon took over, exiting');
    return true;
  }
  for (const { threadId, title } of threads) {
    try {
      const thread = refreshThread(threadId);
      if (thread && Date.now() - thread.lastApiAt >= settings.intervalMinutes * MINUTE) await pingThread(thread);
    } catch (error) {
      log(`error in "${cut(title, 60)}": ${error.stack}`);
      countFailure(threadId, `error: ${cut(error.message, 100)}`);
    }
    withState((state) => { if (isMine(state)) state.daemon.seenAt = Date.now(); });
  }
  if (!(await stopUnusedT3Server())) return false;
  const done = withState((state) => {
    if (!isMine(state) || state.threads.length) return false;
    state.daemon = null;
    return true;
  });
  if (done) log('the list is empty, daemon exits');
  return done;
}

function ensureDaemon() {
  const isSettled = (state) => isDaemonRunning(state) || (!state.threads.length && !state.server);
  if (isSettled(readState())) return;
  if (!WINDOWS || !startDaemonOnWindows()) {
    spawn(process.execPath, [SCRIPT, '__daemon'], { cwd: HOME, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  }
  for (let attempt = 0; attempt < 60; attempt++) {
    sleepSync(250);
    if (isSettled(readState())) return;
  }
  log('the daemon did not start');
  console.log('\n! The background process did not start, so nothing is pinged. `keepwarm log` may tell you why.');
}

function startDaemonOnWindows() {
  const result = runPowerShell(`
    $startup = New-CimInstance -ClientOnly -ClassName Win32_ProcessStartup -Property @{
      ShowWindow = [uint16]0
      EnvironmentVariables = [string[]](Get-ChildItem env: | ForEach-Object { "$($_.Name)=$($_.Value)" })
    }
    (Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
      CommandLine = ${quotePs(`"${process.execPath}" "${SCRIPT}" __daemon`)}
      CurrentDirectory = ${quotePs(HOME)}
      ProcessStartupInformation = $startup
    }).ReturnValue`);
  return result.status === 0 && result.stdout.trim() === '0';
}

function runPowerShell(script) {
  const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'; ${script}`, 'utf16le').toString('base64');
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8', windowsHide: true, timeout: MINUTE });
}

function quotePs(text) {
  return `'${text.replaceAll("'", "''")}'`;
}

const TASK_NAME = 'keepwarm';
const LAUNCH_AGENT = path.join(HOME, 'Library', 'LaunchAgents', 'keepwarm.plist');
const SYSTEMD_UNIT = path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'systemd', 'user', 'keepwarm.service');

const AUTOSTART = {
  win32: {
    isOn: () => runPowerShell(`Get-ScheduledTask -TaskName ${TASK_NAME}`).status === 0,
    on() {
      const command = `& ${quotePs(process.execPath)} ${quotePs(SCRIPT)}`;
      const result = runPowerShell(`
        $action = New-ScheduledTaskAction -Execute powershell.exe -Argument ${quotePs(`-NoProfile -WindowStyle Hidden -Command "${command}"`)}
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\\$env:USERNAME"
        $trigger.Delay = 'PT1M'
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        Register-ScheduledTask -TaskName ${TASK_NAME} -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null`);
      if (result.status !== 0) throw new Error(`could not create the scheduled task: ${result.stderr.trim()}`);
    },
    off: () => runPowerShell(`Unregister-ScheduledTask -TaskName ${TASK_NAME} -Confirm:$false`),
  },
  darwin: {
    isOn: () => fs.existsSync(LAUNCH_AGENT),
    on() {
      const xml = (text) => `<string>${text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</string>`;
      const variables = Object.entries(autostartEnv()).map(([name, value]) => `<key>${name}</key>${xml(value)}`);
      fs.mkdirSync(path.dirname(LAUNCH_AGENT), { recursive: true });
      fs.writeFileSync(LAUNCH_AGENT, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>keepwarm</string>
  <key>RunAtLoad</key><true/>
  <key>ProgramArguments</key><array>${[process.execPath, SCRIPT, '__daemon'].map(xml).join('')}</array>
  <key>EnvironmentVariables</key><dict>${variables.join('')}</dict>
</dict>
</plist>
`);
    },
    off: () => fs.rmSync(LAUNCH_AGENT, { force: true }),
  },
  linux: {
    isOn: () => fs.existsSync(SYSTEMD_UNIT),
    on() {
      const quote = (text) => `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;
      const variables = Object.entries(autostartEnv()).map(([name, value]) => `Environment=${quote(`${name}=${value}`)}`);
      fs.mkdirSync(path.dirname(SYSTEMD_UNIT), { recursive: true });
      fs.writeFileSync(SYSTEMD_UNIT, `[Unit]
Description=keepwarm daemon

[Service]
${variables.join('\n')}
ExecStart=${[process.execPath, SCRIPT, '__daemon'].map(quote).join(' ')}

[Install]
WantedBy=default.target
`);
      const result = spawnSync('systemctl', ['--user', 'enable', 'keepwarm.service'], { encoding: 'utf8' });
      if (result.status !== 0) {
        fs.rmSync(SYSTEMD_UNIT);
        throw new Error(`systemctl failed: ${(result.stderr || String(result.error)).trim()}`);
      }
    },
    off() {
      spawnSync('systemctl', ['--user', 'disable', 'keepwarm.service']);
      fs.rmSync(SYSTEMD_UNIT, { force: true });
    },
  },
}[process.platform];

function autostartEnv() {
  const names = ['PATH', 'KEEPWARM_HOME', 'T3CODE_HOME', 'CLAUDE_CONFIG_DIR'];
  return Object.fromEntries(names.filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
}

function findThreads(reference) {
  const { threads } = readState();
  if (!reference) throw new Error('give a number from the list, a thread id, or "all"');
  if (reference === 'all') return threads;
  if (/^\d{1,3}$/.test(reference)) {
    const thread = threads[Number(reference) - 1];
    if (!thread) throw new Error(`there is no thread #${reference} on the list`);
    return [thread];
  }
  const matches = threads.filter((t) => t.threadId.startsWith(reference));
  if (matches.length !== 1) throw new Error(`"${reference}" matches ${matches.length} threads on the list`);
  return matches;
}

function parseHours(text) {
  const hours = Number(text);
  if (!(hours > 0 && hours <= 72)) throw new Error('the hours must be more than 0 and at most 72');
  return hours;
}

function showList() {
  for (const { threadId } of readState().threads) {
    try {
      refreshThread(threadId);
    } catch {}
  }
  const { settings, threads } = readState();
  if (!threads.length) console.log('The list is empty, so nothing is kept warm. Add a thread with `keepwarm add`.');
  threads.forEach((t, index) => {
    const nextPingAt = t.lastApiAt + settings.intervalMinutes * MINUTE;
    console.log(`#${index + 1}  ${cut(t.title, 60)}`);
    console.log(`    next ping ${nextPingAt > Date.now() ? formatTime(nextPingAt) : 'now'}, on the list until ${formatTime(t.lastRealAt + t.hours * HOUR)} (${t.hours} h after your last activity)`);
    console.log(`    context ${formatTokens(t.contextTokens)} tokens, last API call ${formatTime(t.lastApiAt)}`);
    if (t.lastPing) {
      const { at, read, written } = t.lastPing;
      console.log(`    pings so far: ${t.pings}, the last one at ${formatTime(at)} (read ${formatTokens(read)} tokens from the cache, wrote ${formatTokens(written)})`);
    }
    if (t.note) console.log(`    note: ${t.note}`);
  });
  ensureDaemon();
  console.log('\nIs a thread gone? `keepwarm log` tells you why. All commands: `keepwarm help`');
}

function addThread(threadId, title, hours) {
  if (!THREAD_ID.test(threadId)) return 'not added, its id has unexpected characters';
  const { staleMinutes } = readState().settings;
  const info = inspectThread(threadId);
  if (info.error) return `not added, ${info.error}`;
  if (!info.lastApiAt) return 'not added, there was no API call in this thread yet';
  if (info.shortCache) return 'not added, it uses the 5-minute cache. Set CLAUDE_CODE_PROMPT_CACHE_TTL to 1h for the 1-hour one (see the README)';
  const idle = Date.now() - info.lastApiAt;
  if (idle >= staleMinutes * MINUTE) {
    return `not added, the last API call was ${formatDuration(idle)} ago, so the cache is probably cold already. Send a message in the thread first.`;
  }
  withState((state) => {
    let thread = state.threads.find((t) => t.threadId === threadId);
    if (!thread) state.threads.push(thread = { threadId, title: threadId, pings: 0 });
    Object.assign(thread, {
      title: title || thread.title,
      hours,
      failures: 0,
      note: '',
      transcript: info.transcript,
      contextTokens: info.contextTokens,
      lastApiAt: info.lastApiAt,
      lastRealAt: Date.now(),
    });
  });
  log(`added "${cut(title, 60)}" for ${hours} h (${threadId})`);
  return `added for ${hours} h (last API call ${formatDuration(idle)} ago, context ${formatTokens(info.contextTokens)} tokens)`;
}

async function addThreads(args) {
  const { values: options, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      here: { type: 'boolean' },
      default: { type: 'boolean' },
      all: { type: 'boolean' },
      hours: { type: 'string' },
      project: { type: 'string' },
    },
  });
  let hours = options.hours === undefined ? readState().settings.defaultHours : parseHours(options.hours);
  const threadId = positionals[0] ?? (options.here ? process.env.T3CODE_THREAD_ID : undefined);
  if (options.here && !threadId) console.log('T3 did not say which thread this is, so here is the menu:');
  if (threadId && !THREAD_ID.test(threadId)) throw new Error('that is not a thread id');

  const input = readline.createInterface({ input: process.stdin });
  const lines = input[Symbol.asyncIterator]();
  const ask = async (question) => {
    process.stdout.write(question);
    const { value = '' } = await lines.next();
    return value.trim();
  };
  try {
    const picked = threadId ? [{ threadId, title: findTitle(threadId) }] : await pickThreads(options, ask);
    if (!picked.length) return;
    if (options.hours === undefined && !options.default && !positionals[0]) {
      const answer = await ask(`For how many hours? The count restarts whenever you use the thread [${hours}]: `);
      if (answer) hours = parseHours(answer);
    }
    for (const { threadId, title } of picked) {
      console.log(`${cut(title || threadId, 50)}: ${addThread(threadId, title, hours)}`);
    }
    ensureDaemon();
  } finally {
    input.close();
  }
}

function findTitle(threadId) {
  return queryT3((db) => db.prepare('select title from orchestration_v2_projection_threads where thread_id = ?').get(threadId))?.title;
}

async function pickThreads(options, ask) {
  const { settings, threads: list } = readState();
  const now = Date.now();
  const isCold = (thread) => now - thread.usedAt >= settings.staleMinutes * MINUTE;
  const filter = (options.project ?? '').toLowerCase();
  const all = listThreads().filter((t) => t.project.toLowerCase().includes(filter) || t.folder.toLowerCase().includes(filter));
  const threads = all.filter((t) => options.all || !isCold(t)).slice(0, 25);
  if (!threads.length) {
    console.log(`No Claude thread was used in the last ${settings.staleMinutes} min, so there is no warm cache to keep. (${all.length} cold ones, see them with --all.)`);
    return [];
  }
  threads.forEach((thread, index) => {
    const tokens = thread.contextTokens ?? contextSize(readTranscript(thread.transcript, 512 * 1024).lastUsage);
    const isOnList = list.some((t) => t.threadId === thread.threadId);
    console.log([
      `${String(index + 1).padStart(3)}. ${cut(thread.title, 42).padEnd(42)}`,
      cut(thread.project, 18).padEnd(18),
      `${formatTokens(tokens).padStart(5)} tokens`,
      `idle ${formatDuration(now - thread.usedAt)}${isCold(thread) ? ' (cold)' : ''}${isOnList ? ' [on the list]' : ''}`,
    ].join('  '));
  });
  const answer = await ask('\nNumbers to keep warm, separated by commas (empty = cancel): ');
  const picked = [];
  for (const number of answer.split(',').map((part) => part.trim()).filter(Boolean)) {
    const thread = threads[Number(number) - 1];
    if (thread) picked.push(thread);
    else console.log(`${number} is not in this menu, ignored`);
  }
  return picked;
}

function removeThreads(references) {
  const threads = references.length ? references.flatMap(findThreads) : findThreads();
  if (!threads.length) console.log('The list is already empty.');
  for (const { threadId, title } of threads) {
    removeThread(threadId, 'you ran `keepwarm rm`');
    console.log(`${cut(title, 50)}: taken off the list`);
  }
}

async function pingNow([reference]) {
  if (reference === 'all') throw new Error('`keepwarm ping` takes one thread');
  const [{ threadId }] = findThreads(reference);
  const thread = refreshThread(threadId);
  if (!thread) throw new Error('that thread was just taken off the list, `keepwarm log` tells you why');
  console.log('Pinging, this can take a moment...');
  console.log(await pingThread(thread));
  if (await stopUnusedT3Server()) return;
  console.log('T3 was closed and is now doing other work too. Waiting for that before stopping its server...');
  while (!(await stopUnusedT3Server())) await sleep(2 * SECOND);
}

function changeSettings([key, value]) {
  if (!key) {
    const { settings } = readState();
    for (const [name, field] of Object.entries(SETTING_KEYS)) console.log(`${name.padEnd(9)} ${formatSetting(settings[field])}`);
    return;
  }
  const field = SETTING_KEYS[key];
  if (!field) throw new Error(`unknown setting "${key}", use one of: ${Object.keys(SETTING_KEYS).join(', ')}`);
  if (value === undefined) throw new Error('give a value too');
  withState(({ settings }) => {
    if (field === 'pingMessage') settings[field] = value.includes(PING_MARKER) ? value : `${PING_MARKER} ${value}`;
    else if (field === 'startServer') settings[field] = parseOnOff(value);
    else settings[field] = Number(value);

    const { intervalMinutes, staleMinutes, defaultHours, checkSeconds } = settings;
    if (!(intervalMinutes >= 5 && intervalMinutes < staleMinutes && staleMinutes <= 60)) {
      throw new Error('it must be: 5 <= interval < stale <= 60 (minutes), because the cache lives for 60 minutes');
    }
    parseHours(defaultHours);
    if (!(checkSeconds >= 15 && checkSeconds <= 600)) throw new Error('check must be from 15 to 600 (seconds)');
  });
  console.log(`${key} = ${formatSetting(readState().settings[field])}`);
}

const formatSetting = (value) => (typeof value === 'boolean' ? (value ? 'on' : 'off') : value);

function parseOnOff(text) {
  if (!['on', 'off'].includes(text)) throw new Error('use "on" or "off"');
  return text === 'on';
}

function showLog([count = '30']) {
  if (!fs.existsSync(LOG_FILE)) return console.log('The log is empty.');
  console.log(fs.readFileSync(LOG_FILE, 'utf8').trimEnd().split('\n').slice(-Number(count)).join('\n'));
}

function controlAutostart([action = 'status']) {
  if (!AUTOSTART) throw new Error(`autostart does not support ${process.platform}`);
  if (action !== 'status') AUTOSTART[parseOnOff(action) ? 'on' : 'off']();
  console.log(`Autostart: ${AUTOSTART.isOn() ? 'on' : 'off'}`);
}

function showNoticeOnce() {
  try {
    if (readState().noticeShown) return;
    const isFirst = withState((state) => {
      const { noticeShown } = state;
      state.noticeShown = true;
      return !noticeShown;
    });
    if (isFirst) console.log(FIRST_RUN_NOTICE);
  } catch {}
}

const COMMANDS = {
  list: showList,
  status: showList,
  add: addThreads,
  rm: removeThreads,
  remove: removeThreads,
  ping: pingNow,
  set: changeSettings,
  log: showLog,
  autostart: controlAutostart,
  help: () => console.log(HELP),
  '--help': () => console.log(HELP),
  '-h': () => console.log(HELP),
  __daemon: runDaemon,
};

const [name = 'list', ...args] = process.argv.slice(2);
try {
  if (!Object.hasOwn(COMMANDS, name)) throw new Error(`unknown command "${name}", see \`keepwarm help\``);
  if (name !== '__daemon') showNoticeOnce();
  await COMMANDS[name](args);
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}
