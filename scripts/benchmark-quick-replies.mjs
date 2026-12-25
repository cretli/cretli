// Run manually with local Ollama. Only synthetic turns are sent to the model.
import { removeIsolatedDataDir } from '../tests/helpers/isolated-data-dir.js';
import { createQuickReplySuggestionService } from '../lib/chat-quick-reply-suggestions.js';

// --models exercises the providers on all turns, even when Auto can reply locally.
const customInstructions = process.argv.includes('--models') ? 'Answer in Polish.' : '';
// --personal compares the full-message workflow without reading real chat history.
const personal = process.argv.includes('--personal');
const scenarios = {
  binary: [
    'Czy zapisać szkic?', 'Czy dodać przykład?', 'Czy pokazać zmiany?', 'Czy poprawić literówkę?',
    'Czy uruchomić testy?', 'Czy mam sprawdzić logi?', 'Czy otworzyć raport?', 'Czy utworzyć kopię?',
    'Czy mam przygotować podsumowanie?', 'Czy przełączyć motyw?',
  ],
  list: [
    'Którą wersję wolisz?\n1. Jasna\n2. Ciemna\n3. Systemowa',
    'Który format wybrać?\nA) JSON\nB) CSV', 'Jaki kolor wybierasz?\n1) Czerwony\n2) Zielony\n3) Niebieski',
    'Co wybierasz?\na. Raport\nb. Tabela\nc. Diagram', 'Który język ustawić?\n1. Polski\n2. Angielski',
    'Który rozmiar?\nA. S\nB. M\nC. L\nD. XL', 'Co wolisz?\n1) Eksport\n2) Podgląd',
    'Jaki zakres wybrać?\n1. Dzisiaj\n2. Tydzień\n3. Miesiąc',
    'Którą bazę wybrać?\nA) SQLite\nB) PostgreSQL', 'Który tryb?\n1. Lokalny\n2. Zdalny',
  ],
  alternatives: [
    'Wybierasz CSV czy JSON?', 'Wolisz PDF czy HTML?', 'Wybrać PNG czy JPG?', 'Ustawić tryb lokalny czy zdalny?',
    'Wybrać jasny czy ciemny motyw?', 'Który język wybrać, polski czy angielski?', 'Wolisz tabelę czy wykres?',
    'Wybrać Android czy iOS?', 'Kiedy wysłać przypomnienie, dziś czy jutro?', 'Wybierasz SQLite czy PostgreSQL?',
  ],
  completed: [
    'Testy przeszły. Wszystkie 74 zakończone sukcesem.', 'Restart zakończony pomyślnie. Serwer odpowiada.',
    'Raport zapisany w pliku wynik.csv.', 'Eksport PDF gotowy.', 'Zaktualizowałem instrukcję instalacji.',
    'Testy przeszły. Raport jest dostępny.', 'Naprawiłem błąd logowania i sprawdziłem poprawkę.',
    'Serwer został zrestartowany. Usługa działa.', 'Integracja zakończona pomyślnie.', 'Gotowe. Kopia zapasowa utworzona.',
  ],
  pending: [
    'Pozostał pomiar opóźnienia.', 'Pozostała ocena jakości tłumaczenia.', 'Brakuje dostępu do pliku.',
    'Testy nie ruszyły. Brakuje zależności.', 'Zostało sprawdzenie na telefonie.', 'Serwer wymaga restartu.',
    'Integracja czeka na zatwierdzenie.', 'Do wykonania pozostała dokumentacja eksportu.',
    'Brakuje przykładów użycia API.', 'Wykryłem błąd w podglądzie wydruku.',
  ],
};
const cases = Object.entries(scenarios).flatMap(([group, texts]) => texts.map(text => ({ group, text })));
try {
  for (const model of personal ? ['qwen3:4b'] : ['qwen3:4b', 'qwen3:8b']) {
    const service = createQuickReplySuggestionService({
      loadSettings: () => ({ chatQuickReplies: { enabled: true, aiSuggestions: {
        enabled: true, provider: 'ollama', model, customInstructions, summaryMode: 'off',
        ...(personal ? { count: 6, tone: 'mine', form: 'prompt', context: 'tailSummary', actions: { enabled: true } } : { count: 5 }),
      } } }),
      loadChat: async id => ({ id, titleSource: 'manual' }),
      loadChats: async () => [],
      loadSkillCatalog: async () => ({ skills: [], listed: [], text: '', workspaceDir: '' }),
      readHistoryPage: async id => ({ events: [
        { seq: 1, rec: { kind: 'localUser', text: 'Sprawdź stan prac i zaproponuj kolejny krok.' } },
        { seq: 2, rec: { kind: 'sdk', event: { type: 'assistant', message: {
          content: [{ type: 'text', text: cases[Number(id)]?.text ?? 'Czy pokazać podgląd?' }],
        } } } },
      ] }),
    });
    await service.getSuggestions('warmup');
    for (const [index, scenario] of cases.entries()) {
      const start = performance.now();
      const result = await service.getSuggestions(String(index));
      console.log(JSON.stringify({ model, ...scenario, ms: Math.round(performance.now() - start),
        source: result.source, engine: result.model || result.meta?.provider, replies: result.suggestions, labels: result.items?.map(item => item.label) }));
    }
  }
} finally {
  removeIsolatedDataDir();
}
