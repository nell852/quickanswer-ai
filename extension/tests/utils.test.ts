import { describe, expect, it } from 'vitest';
import { isLikelyQuestion, scoreQuestion, validateSelector } from '../src/utils/question-validator';
import {
  detectLanguage,
  hashString,
  normalizeText,
  stripChoicePrefix,
  stripQuestionPrefix,
} from '../src/utils/text-normalizer';

describe('text-normalizer', () => {
  it('normalise espaces, caractères invisibles et Unicode', () => {
    expect(normalizeText('  Quelle\u00A0est\u200B la   réponse ?\n')).toBe('Quelle est la réponse ?');
  });

  it('retire les préfixes de propositions et de questions', () => {
    expect(stripChoicePrefix('B) Paris')).toBe('Paris');
    expect(stripChoicePrefix('(c) Lyon')).toBe('Lyon');
    expect(stripChoicePrefix('1. Marseille')).toBe('Marseille');
    expect(stripChoicePrefix('Bordeaux')).toBe('Bordeaux');
    expect(stripQuestionPrefix('Question 12/20 : Qui ?')).toBe('Qui ?');
    expect(stripQuestionPrefix('Q4. Who?')).toBe('Who?');
  });

  it('produit des empreintes stables et distinctes', () => {
    expect(hashString('abc')).toBe(hashString('abc'));
    expect(hashString('abc')).not.toBe(hashString('abd'));
    expect(hashString('abc')).toMatch(/^[0-9a-f]{14}$/);
  });

  it('détecte la langue des questions', () => {
    expect(detectLanguage('Quelle est la capitale de la France ?')).toBe('fr');
    expect(detectLanguage('Complétez : La Joconde a été peinte par ____')).toBe('fr');
    expect(detectLanguage('What is the capital of Germany?')).toBe('en');
    expect(detectLanguage('¿Cuál es el río más largo del mundo?')).toBe('es');
    expect(detectLanguage('Welche Stadt ist die Hauptstadt von Österreich?')).toBe('de');
    expect(detectLanguage('Qual è la capitale della Francia?')).toBe('it');
    expect(detectLanguage('xyz')).toBeNull();
  });
});

describe('question-validator', () => {
  it.each([
    'Quelle est la capitale du Brésil ?',
    "Qu'est-ce que la photosynthèse ?",
    'Existe-t-il un pays sans armée ?',
    'Who wrote Hamlet?',
    'Which of the following is a prime number?',
    '¿Quién pintó el Guernica?',
  ])('accepte « %s »', (text) => {
    expect(isLikelyQuestion(text)).toBe(true);
  });

  it.each([
    'Bienvenue sur notre site de quiz',
    'Vous avez une question ?',
    'Acceptez-vous les cookies ?',
    'Score : 12 points',
    'Ok ?',
  ])('refuse « %s »', (text) => {
    expect(isLikelyQuestion(text)).toBe(false);
  });

  it('a besoin du contexte pour une question sans point d’interrogation', () => {
    const text = 'Quel est le plus haut sommet d’Europe';
    expect(scoreQuestion(text).accepted).toBe(false);
    expect(scoreQuestion(text, { hasChoices: true }).accepted).toBe(true);
    expect(scoreQuestion(text, { questionHint: true }).accepted).toBe(true);
  });

  it('valide la syntaxe des sélecteurs CSS', () => {
    expect(validateSelector('.quiz > h2')).toBe(true);
    expect(validateSelector('div[')).toBe(false);
    expect(validateSelector('  ')).toBeNull();
  });
});
