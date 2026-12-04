// Your own program, played as the agent "custom": an agent you wrote, a script around a model, anything that reads a
// prompt and prints an answer. The person running the bridge names it (--command or CLANKOFF_COMMAND), never the site.
// Each turn runs it once, as the CLIs are run (agents.js): no shell, in a fresh empty folder, without the API keys and
// the bridge token, killed with everything it started when the turn ends. The prompt goes in on stdin, the model and
// effort the player picked in CLANKOFF_MODEL and CLANKOFF_EFFORT, and whatever it prints on stdout is the answer.
// What it does in between is up to it: the bridge can't turn tools off in a program it didn't write.
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { cliAgent } from './agents.js';
import { CLI_META } from './meta.js';

/**
 * The agent "custom" for `command`: the program and its arguments, split on spaces (no shell, so no quotes, pipes or
 * variables: put anything fancier in a script). A word naming a file in `cwd` becomes its full path, as the program
 * runs in an empty folder. Throws if the command is empty.
 * @param {string} command                       e.g. "python3 my_agent.py --fast"
 * @param {{name?: string, cwd?: string}} [o]    name: what the player is called on the site; cwd: where words are
 *                                               looked up (the folder the bridge was started in)
 */
export function commandAgent(command, { name, cwd = process.cwd() } = {}) {
  const words = String(command ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (!isAbsolute(w) && !w.startsWith('-') && existsSync(resolve(cwd, w)) ? resolve(cwd, w) : w));
  if (!words.length) throw new Error('--command is empty: give the program to run, e.g. --command "python3 agent.py"');
  const [bin, ...args] = words;
  const label = String(name ?? '')
    .trim()
    .slice(0, 40);
  return cliAgent('custom', {
    ...CLI_META.custom,
    ...(label ? { name: label } : {}),
    bin,
    build: ({ prompt, model, effort }) => ({
      args,
      stdin: prompt,
      env: { CLANKOFF_MODEL: model || '', CLANKOFF_EFFORT: effort || '' },
    }),
  });
}
