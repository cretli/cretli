import { recordOllamaCall } from './ollama-diagnostics.js';

const origin = 'http://127.0.0.1:11434';
export const DEFAULT_OLLAMA_MODEL = 'qwen3:8b';

// Only offer installed models. A local Ollama daemon can also expose cloud models.
export async function listLocalOllamaModels(signal = AbortSignal.timeout(1800), selected = null) {
  const response = await fetch(origin + '/api/tags', { redirect: 'error', signal });
  if (!response.ok) throw ollamaError(`Ollama HTTP ${response.status}`, 'http', response.status);
  const { models } = await response.json();
  const candidates = models.filter((row) => typeof row?.name === 'string' && row.name
    && (!selected || row.name === selected)
    && !row.remote_host && !row.remote_model && !/cloud/i.test(row.name))
    .map(({ name }) => ({ id: name, label: name }));
  // Embedding models can share the same family as a chat model.
  const available = await Promise.all(candidates.map(async ({ id }) => {
    try {
      const info = await fetch(origin + '/api/show', {
        method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: id }),
      });
      if (!info.ok) return false;
      const details = await info.json();
      return !details.remote_host && !details.remote_model && details.capabilities?.includes('completion');
    } catch {
      return false;
    }
  }));
  return candidates.filter((_, index) => available[index]);
}

export async function generateOllamaTitle(input) {
  const start = performance.now();
  let errorCode = '';
  try {
    return await requestCompletion(input);
  } catch (error) {
    errorCode = input.signal?.aborted ? 'timeout' : error.ollamaCode || 'connection';
    throw error;
  } finally {
    recordOllamaCall(input.model, performance.now() - start, errorCode, input.feature);
  }
}

function ollamaError(message, ollamaCode, status = 0) {
  return Object.assign(new Error(message), { ollamaCode, status });
}

async function requestCompletion({ model, prompt, signal, maxOutputTokens, feature, format }) {
  const models = await listLocalOllamaModels(signal, model);
  if (!models.some((row) => row.id === model)) throw ollamaError('Local Ollama model unavailable', 'model');
  const isTitle = feature === 'auto-title' || feature === 'title';
  const send = (repeatPenalty) => fetch(origin + '/api/chat', {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model, stream: false, think: false, messages: [{ role: 'user', content: prompt }],
      ...(isTitle ? { format: {
        type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false,
      } } : feature === 'admin-review' ? { format } : feature === 'quick-replies' || feature === 'archive-local' ? { format: 'json' } : {}),
      // Keep one runner warm when archive jobs alternate with titles and replies.
      options: {
        num_ctx: 16384, num_predict: maxOutputTokens,
        ...(isTitle || feature === 'archive-local' || feature === 'admin-review' ? { temperature: 0 } : {}),
        ...(repeatPenalty ? { repeat_penalty: repeatPenalty } : {}),
      },
    }),
  });
  let response = await send(undefined);
  // Retry only a decoding loop, using the original deadline and local model.
  if (feature === 'quick-replies' && response.status === 500) {
    const failure = await response.json().catch(() => null);
    if (!signal?.aborted && failure?.error === 'prediction aborted, token repeat limit reached') {
      response = await send(1.3);
    }
  }
  if (!response.ok) throw ollamaError(`Ollama HTTP ${response.status}`, 'http', response.status);
  const body = await response.json();
  const text = body.message?.content || '';
  if (body.done_reason === 'length' || /<think>/i.test(text) || !text.trim()) {
    throw ollamaError('Incomplete Ollama response', 'incomplete');
  }
  return text;
}
