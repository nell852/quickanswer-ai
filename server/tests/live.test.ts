/**
 * Test "live" : appelle RÉELLEMENT Groq et/ou Gemini avec les clés de server/.env.
 * Lancement : npm run test:live -w server
 * Chaque fournisseur sans clé est ignoré (test marqué "skipped", jamais "réussi").
 */
import 'dotenv/config';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/environment';
import { GeminiService } from '../src/services/gemini.service';
import { GroqService } from '../src/services/groq.service';

const config = loadConfig();
const question = {
  requestId: 'live_test',
  question: 'Quel est le plus grand océan du monde ?',
  choices: ['Océan Atlantique', 'Océan Pacifique', 'Océan Indien'],
  language: 'fr',
};

describe('Appels réels aux fournisseurs IA', () => {
  it.skipIf(!config.providers.groq.apiKey)(`Groq (${config.providers.groq.model})`, async () => {
    const groq = new GroqService(config.providers.groq);
    const started = Date.now();
    const out = await groq.generate(question, AbortSignal.timeout(15_000));
    console.log(`Groq → ${JSON.stringify(out)} en ${Date.now() - started} ms`);
    expect(out.choiceIndex).toBe(1);
  }, 20_000);

  it.skipIf(!config.providers.gemini.apiKey)(`Gemini (${config.providers.gemini.model})`, async () => {
    const gemini = new GeminiService(config.providers.gemini);
    const started = Date.now();
    const out = await gemini.generate(question, AbortSignal.timeout(15_000));
    console.log(`Gemini → ${JSON.stringify(out)} en ${Date.now() - started} ms`);
    expect(out.choiceIndex).toBe(1);
  }, 20_000);
});
