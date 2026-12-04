// The model server player (src/model-server.js), against a stand-in OpenAI-style server on 127.0.0.1: which addresses
// it accepts, the models it offers, the one request each turn makes, how it reads streamed and whole answers, and how
// a turn fails (a missing model, a server that is down, a timeout, a game that was stopped).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { modelServerAgent, modelServerBase } from '../src/model-server.js';
import { publicError } from '../src/client.js';

let server;
let base;
const seen = []; // {method, url, headers, body} of every request, in order
let answer; // (req, body, res) => void: how the next chat request is answered

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url === '/v1/models') {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ data: [{ id: 'qwen3:8b' }, { id: 'llama3.2:3b' }] }));
      }
      answer(req, body, res);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/v1`;
});
after(() => server.close());

const sse = (res, chunks) => {
  res.setHeader('content-type', 'text/event-stream');
  for (const c of chunks) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`);
  res.end('data: [DONE]\n\n');
};
const turn = (o = {}) =>
  modelServerAgent(base, o.key ? { key: o.key } : {}).call({ prompt: 'p', model: '', timeoutMs: 5000, ...o });

test('plain http only to this machine or a private network', () => {
  for (const ok of [
    'http://127.0.0.1:11434/v1',
    'http://localhost:1234/v1/',
    'http://192.168.1.20:8000/v1',
    'http://10.0.0.5/v1',
    'http://gpu-box.local:11434/v1',
    'http://[::1]:8080/v1',
    'https://models.example.com/v1',
  ])
    assert.equal(typeof modelServerBase(ok), 'string', ok);
  assert.equal(modelServerBase('http://localhost:1234/v1/'), 'http://localhost:1234/v1');
  for (const bad of ['http://models.example.com/v1', 'http://8.8.8.8/v1', 'ftp://127.0.0.1/v1', 'not a url'])
    assert.ok(modelServerBase(bad) instanceof Error, bad);
  assert.throws(() => modelServerAgent('http://models.example.com/v1'), /refusing http:\/\/models\.example\.com/);
});

test('offers the models the server lists', async () => {
  const a = modelServerAgent(base);
  assert.equal(a.label, 'Local model (your model server)');
  assert.equal(a.available(), true);
  assert.equal(a.name, undefined, 'no name unless one is given');
  assert.equal(modelServerAgent(base, { name: '  Fenrir 7B  ' }).name, 'Fenrir 7B');
  assert.equal(modelServerAgent(base, { name: 'x'.repeat(60) }).name.length, 40);
  assert.deepEqual(await a.discoverModels(), ['qwen3:8b', 'llama3.2:3b']);
});

test('one streamed chat request per turn: the prompt as the only message, no tools, the key as a Bearer token', async () => {
  seen.length = 0;
  answer = (req, body, res) => sse(res, ['{"moves": ', '["R"]}']);
  const text = await turn({ model: 'llama3.2:3b', effort: 'high', key: 'sk-local' });
  assert.equal(text, '{"moves": ["R"]}');
  const [chat] = seen;
  assert.equal(chat.url, '/v1/chat/completions');
  assert.equal(chat.headers.authorization, 'Bearer sk-local');
  assert.deepEqual(chat.body, {
    model: 'llama3.2:3b',
    messages: [{ role: 'user', content: 'p' }],
    stream: true,
    reasoning_effort: 'high',
  });
});

test('with no model named, the first one the server lists; no effort, no reasoning_effort', async () => {
  seen.length = 0;
  answer = (req, body, res) => sse(res, ['ok']);
  assert.equal(await turn(), 'ok');
  assert.deepEqual(
    seen.map((r) => r.url),
    ['/v1/models', '/v1/chat/completions'],
  );
  assert.equal(seen[1].body.model, 'qwen3:8b');
  assert.ok(!('reasoning_effort' in seen[1].body));
  assert.equal(seen[1].headers.authorization, undefined);
});

test('a whole (unstreamed) answer is read too, and <think> blocks are left out', async () => {
  answer = (req, body, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: '<think>R then U</think>\n{"moves": ["U"]}' } }] }));
  };
  assert.equal(await turn({ model: 'qwen3:8b' }), '{"moves": ["U"]}');
});

test('how a turn fails, and what the site hears', async () => {
  answer = (req, body, res) => {
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: 'model "nope" not found, try pulling it first' } }));
  };
  const missing = await turn({ model: 'nope' }).catch((e) => e);
  assert.match(missing.message, /^local: HTTP 404/);
  assert.deepEqual(publicError('local', missing), { message: 'local does not have that model', fatal: true });

  answer = (req, body, res) => sse(res, ['   ']);
  await assert.rejects(turn({ model: 'qwen3:8b' }), /returned no text/);

  const down = await modelServerAgent('http://127.0.0.1:9/v1')
    .call({ prompt: 'p', model: 'm', timeoutMs: 5000 })
    .catch((e) => e);
  assert.match(down.message, /^local: can't reach the model server/);
  assert.deepEqual(publicError('local', down), { message: "local can't reach its model server", fatal: true });
});

test('a turn that takes too long times out, and a stopped game aborts it', async () => {
  const pending = [];
  answer = (req, body, res) => pending.push(res); // never answers
  await assert.rejects(turn({ model: 'm', timeoutMs: 200 }), /^Error: local timed out after 0s$/);
  const ctl = new AbortController();
  const stopped = turn({ model: 'm', signal: ctl.signal });
  setTimeout(() => ctl.abort(), 50);
  await assert.rejects(stopped, /^Error: aborted$/);
  for (const res of pending) res.destroy();
});
