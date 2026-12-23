/**
 * Saisie manuelle (applications qui bloquent la capture d'écran) :
 * première ligne = la question, lignes suivantes = les propositions.
 * Les préfixes « A. », « b) », « 1 - »… sont retirés.
 */
export interface ManualEntry {
  question: string;
  choices: string[];
}

const PREFIX = /^\s*(?:[A-Ja-j]|\d{1,2})\s*[.):\-–]\s+/;

export function parseManualEntry(text: string): ManualEntry | null {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const question = lines[0];
  if (!question || question.length < 3) return null;
  const choices = lines
    .slice(1)
    .map((l) => l.replace(PREFIX, '').trim())
    .filter(Boolean)
    .slice(0, 10);
  return { question: question.slice(0, 1000), choices: choices.map((c) => c.slice(0, 300)) };
}
