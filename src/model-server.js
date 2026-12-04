// A model served on this machine or network (Ollama, LM Studio, llama.cpp's server, vLLM, or your own agent behind the
// same API), played as the agent "local". Each turn is one OpenAI-style chat request with the game's prompt as the only
// message and no tools, so nothing runs here but the request. The address comes from the person running the bridge
// (--model-server or CLANKOFF_MODEL_SERVER), never from the site; an optional key comes from CLANKOFF_MODEL_SERVER_KEY,
// and the name the player goes by on the site from --player-name or CLANKOFF_PLAYER_NAME.
import { isIP } from 'node:net';
import { CLI_META } from './meta.js';

const MODELS_TIMEOUT_MS = 8000;

// Plain http only to this machine or a private network, where a model server usually lives; anywhere else, https.
const isPrivateHost = (host) => {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.localhost')) return true;
  if (isIP(h) === 4) {
    const [a, b] = h.split('.').map(Number);
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  if (isIP(h) === 6) return h === '::1' || /^f[cd]/.test(h);
  return false;
};

/** The model server's base address (…/v1), or an Error saying why it is refused. */
export function modelServerBase(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return new Error(`"${address}" is not a URL (expected e.g. http://127.0.0.1:11434/v1)`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isPrivateHost(url.hostname))) {
    return new Error(
      `refusing ${url.protocol}//${url.host} for the model server: use https://, or http:// on this machine or a private network`,
    );
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

// Reasoning models served this way often put their thinking in the answer, between <think> tags: the game wants only
// what comes after.
const withoutThinking = (text) => text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();

/** The answer text of a streamed (server-sent events) chat completion. */
async function readStream(body) {
  let text = '';
  let rest = '';
  const take = (line) => {
    const data = line.startsWith('data:') ? line.slice(5).trim() : '';
    if (!data || data === '[DONE]') return;
    let j;
    try {
      j = JSON.parse(data);
    } catch {
      return;
    }
    if (j.error) throw new Error(`local: ${j.error.message || JSON.stringify(j.error)}`);
    const chunk = j.choices?.[0]?.delta?.content;
    if (typeof chunk === 'string') text += chunk;
  };
  for await (const part of body.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + part).split('\n');
    rest = lines.pop() ?? '';
    lines.forEach(take);
  }
  take(rest);
  return text;
}

/** The answer text of a chat completion sent whole (a server that ignores `stream`). */
function readWhole(j) {
  if (j.error) throw new Error(`local: ${j.error.message || JSON.stringify(j.error)}`);
  const content = j.choices?.[0]?.message?.content;
  return Array.isArray(content) ? content.map((p) => p?.text || '').join('') : String(content ?? '');
}

/**
 * The agent "local" for the model server at `address`: the same shape as a CLI agent (agents.js), so the bridge
 * offers it and runs its turns the same way. Throws if the address is refused.
 * @param {string} address        e.g. http://127.0.0.1:11434/v1
 * @param {{key?: string, name?: string}} [o]  key: sent as a Bearer token, for a server that wants one; name: what the
 *                                             player is called on the site (it cleans it, at most 40 characters)
 */
export function modelServerAgent(address, { key, name } = {}) {
  const base = modelServerBase(address);
  if (base instanceof Error) throw base;
  const auth = key ? { Authorization: `Bearer ${key}` } : {};

  /** The models the server lists (GET /models), in its order. */
  const discoverModels = async () => {
    const res = await fetch(`${base}/models`, { headers: auth, signal: AbortSignal.timeout(MODELS_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`local: listing models: HTTP ${res.status}`);
    const j = await res.json();
    return (Array.isArray(j.data) ? j.data : []).map((m) => m?.id).filter((id) => typeof id === 'string' && id);
  };

  const call = async ({ prompt, model, effort, timeoutMs, signal }) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const failed = (e) => {
      if (timeout.aborted) return new Error(`local timed out after ${Math.round(timeoutMs / 1000)}s`);
      if (signal?.aborted) return new Error('aborted');
      return e?.message?.startsWith('local')
        ? e
        : new Error(`local: can't reach the model server (${e?.cause?.code || e?.message})`);
    };
    try {
      // With no model named, the first one the server lists: a server that serves one model needs no setup on the site.
      const name = model || (await discoverModels())[0];
      if (!name) throw new Error('local: the model server lists no models; name one in the player settings');
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...auth },
        body: JSON.stringify({
          model: name,
          messages: [{ role: 'user', content: String(prompt) }],
          // Streamed, so a slow model's first words arrive before Node gives up waiting for an answer to start.
          stream: true,
          ...(effort ? { reasoning_effort: effort } : {}),
        }),
        signal: abort,
      });
      if (!res.ok) throw new Error(`local: HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const streamed = (res.headers.get('content-type') || '').includes('event-stream');
      const text = withoutThinking(streamed ? await readStream(res.body) : readWhole(await res.json()));
      if (!text) throw new Error('local: the model server returned no text');
      return text;
    } catch (e) {
      throw failed(e);
    }
  };

  const label = String(name ?? '')
    .trim()
    .slice(0, 40);
  return { ...CLI_META.local, ...(label ? { name: label } : {}), available: () => true, discoverModels, call };
}
