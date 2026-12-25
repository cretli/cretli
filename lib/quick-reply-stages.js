export const stages = {
  plan: ['execute', 'refine'],
  code: ['test', 'regression'],
  error: ['fix', 'diagnose'],
  done: ['next', 'summary'],
};

export function stageOf(answer, plan) {
  const text = answer.slice(-3000).replace(/[*#_`]/g, '').trim().toLowerCase();
  if (!text || /\?$|cretli-widget|approval required|requires approval|wymaga zatwierdzenia|do wyboru|choose one|czekam na zgodę/.test(text)) return null;
  if (/nie działa|nie powiod|testy nie przesz|wystąpił błąd|znalazłem błąd|^błąd\b|wykryłem błąd|znaleziono błąd|found (?:a bug|an error)|\b(?:build|test|tests|command|request) failed|^error:|exception:|testy zakończyły się błędem/m.test(text)) return 'error';
  if (/\b(?:gotowe|zrobione|ukończono|done|completed|finished)\b|test(?:y|ów) przesz|tests passed/.test(text)) return 'done';
  if (plan || /^(?:plan\b|(?:teraz )?(?:proponuję|rekomenduję)|kolejnym krokiem|i propose|i recommend|next steps)|przygotowałem plan|here['’]s (?:the |a )?plan/m.test(text)) return 'plan';
  if (/zmieniłem|dodałem|poprawiłem|zmiany w kodzie|zaktualizowałem|\b(?:implemented|updated|edited|modified|added|changed)\b/.test(text)) return 'code';
  return null;
}
