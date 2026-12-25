import { resolveCommunicationLanguage } from '../communication-language.js';
import { msgLang } from '../messages.js';
import { publishNotification } from './notification-store.ts';

const providers = {
  gemini: ['Gemini', 'interface-voice-engines'],
  openai: ['OpenAI', 'interface-voice-engines'],
  'claude-api': ['Claude API', 'harness-claude-keys'],
  claude: ['Claude', 'harness-claude-keys'],
  codex: ['Codex', 'harness-codex-keys'],
  deepseek: ['DeepSeek', 'harness-deepseek-keys'],
  qwen: ['Qwen', 'harness-qwen-keys'],
  openrouter: ['OpenRouter', 'harness-openrouter-keys'],
  ollama: ['Ollama', 'chat-quick-replies'],
};

// Only controlled labels and numeric HTTP statuses may reach the notification store.
export function chatAiIssue(provider, error, feature) {
  const status = Number(error?.status);
  const missingKey = error?.reason === 'no_key' || error?.reason === 'invalid_key_format';
  const auth = status === 401 || status === 403 || missingKey;
  let kind = 'failed';
  if (status === 401) kind = 'auth';
  else if (status === 403) kind = 'forbidden';
  else if (status === 429) kind = 'limit';
  else if (missingKey) kind = 'missingKey';
  else if (error?.reason === 'http_only') kind = 'subscription';
  const [label, keys] = Object.hasOwn(providers, provider) ? providers[provider] : ['AI', ''];
  const tab = auth && keys ? keys : feature === 'titles' ? 'chat-titles' : 'chat-quick-replies';
  return { label, kind, tab, status: Number.isInteger(status) && status >= 400 && status < 600 ? status : 0 };
}

export function createChatAiReporter(publish = publishNotification, now = Date.now) {
  const episodes = new Map();
  return {
    success(feature, provider) {
      episodes.delete(feature + ':' + provider);
    },
    providerReady(feature) {
      for (const [key, issue] of episodes) {
        if (key.startsWith(feature + ':') && ['subscription', 'missingKey'].includes(issue.kind)) episodes.delete(key);
      }
    },
    failure(feature, provider, error) {
      const issue = chatAiIssue(provider, error, feature);
      const key = feature + ':' + provider;
      const previous = episodes.get(key);
      if (previous?.kind === issue.kind) return issue;
      episodes.set(key, issue);
      const lang = resolveCommunicationLanguage();
      const label = issue.status ? `${issue.label} (HTTP ${issue.status})` : issue.label;
      void publish({
        category: 'models', severity: 'warning',
        title: msgLang(lang, 'chatAi.' + feature, { provider: label }),
        body: msgLang(lang, 'chatAi.' + issue.kind),
        actionUrl: '/?panel=settings&tab=' + issue.tab,
        fingerprint: `chat-ai:${key}:${issue.kind}:${now()}`,
      }).catch(() => {
        if (episodes.get(key) === issue) episodes.delete(key);
      });
      return issue;
    },
  };
}

export const chatAiReporter = createChatAiReporter();
