// Your own program as a player (src/command.js), with a small sh script standing in for it: how the command is read,
// what the program gets each turn (the prompt on stdin, the model and effort, an empty folder, no keys), and that what
// it prints is the answer.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { commandAgent } from '../src/command.js';
import { publicError } from '../src/client.js';

const home = mkdtempSync(join(tmpdir(), 'clankoff-command-test-'));
after(() => rmSync(home, { recursive: true, force: true }));
// Prints what it was given, one thing a line.
writeFileSync(
  join(home, 'agent.sh'),
  [
    'printf "args=%s\\n" "$*"',
    'printf "model=%s effort=%s\\n" "$CLANKOFF_MODEL" "$CLANKOFF_EFFORT"',
    'printf "key=%s token=%s\\n" "${ANTHROPIC_API_KEY-unset}" "${CLANKOFF_BRIDGE_TOKEN-unset}"',
    'printf "files=%s\\n" "$(ls -A | wc -l | tr -d " ")"',
    'printf "stdin=%s\\n" "$(cat)"',
  ].join('\n'),
);
writeFileSync(join(home, 'fails.sh'), 'echo "Traceback: /home/me/secret/agent.py" >&2; exit 3');

const turn = (agent, o = {}) => agent.call({ prompt: 'the prompt', model: '', effort: '', timeoutMs: 5000, ...o });

test('the command is split on spaces, and a word naming a file here becomes its full path', () => {
  const a = commandAgent('  sh   agent.sh --fast  ', { cwd: home });
  assert.equal(a.bin, 'sh');
  assert.equal(a.label, 'Your program (--command)');
  assert.equal(a.available(), true);
  assert.deepEqual(a.build({ prompt: 'p' }).args, [join(home, 'agent.sh'), '--fast']);
  assert.equal(commandAgent('sh', { name: '  My agent ' }).name, 'My agent');
  assert.equal(commandAgent('sh').name, undefined);
  assert.equal(commandAgent('clankoff-no-such-program').available(), false);
  assert.throws(() => commandAgent('   '), /--command is empty/);
});

test('a turn: the prompt on stdin, model and effort in the environment, an empty folder, no keys or token', async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-not-real';
  process.env.CLANKOFF_BRIDGE_TOKEN = 'clk_bridge_test';
  try {
    const out = await turn(commandAgent('sh agent.sh one two', { cwd: home }), { model: 'fenrir-7b', effort: 'high' });
    assert.equal(out, 'args=one two\nmodel=fenrir-7b effort=high\nkey=unset token=unset\nfiles=0\nstdin=the prompt\n');
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLANKOFF_BRIDGE_TOKEN;
  }
});

test('a program that fails: the site hears that it failed, not what it printed', async () => {
  const e = await turn(commandAgent('sh fails.sh', { cwd: home })).catch((x) => x);
  assert.match(e.message, /^custom exited with code 3/);
  const told = publicError('custom', e);
  assert.doesNotMatch(told.message, /secret/);
  assert.equal(told.message, "custom failed on the bridge machine (the bridge's own log says why)");
});
