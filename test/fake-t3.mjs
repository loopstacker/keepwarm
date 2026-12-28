import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const home = process.env.T3CODE_HOME;
const serverFile = path.join(home, 'userdata', 'server-runtime.json');
const { thread, transcript, answer } = JSON.parse(fs.readFileSync(path.join(home, 'fake.json'), 'utf8'));
const [command, action] = process.argv.slice(2);

if (command === 'serve') {
  const server = http.createServer((request, response) => response.end());
  server.listen(0, '127.0.0.1', () => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const startedAt = new Date().toISOString();
    fs.writeFileSync(serverFile, JSON.stringify({ pid: process.pid, origin, startedAt }));
  });
} else {
  const { origin } = JSON.parse(fs.readFileSync(serverFile, 'utf8'));
  await fetch(origin);
  if (action === 'show') console.log(JSON.stringify({ thread }));
  if (action === 'send') {
    const message = fs.readFileSync(0, 'utf8');
    const timestamp = new Date().toISOString();
    fs.appendFileSync(transcript, [
      { type: 'user', timestamp, message: { content: message } },
      { type: 'assistant', timestamp, message: answer },
    ].map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  }
}
