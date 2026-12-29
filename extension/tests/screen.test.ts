import { describe, expect, it, vi } from 'vitest';
import type { ScreenResult } from '@quickanswer/shared';
import { ApiClientError, requestScreen } from '../src/services/api-client';
import type { EncodedImage } from '../src/screen/capture';
import {
  ChangeDetector,
  FULL_BOUNDS,
  type GrayFrame,
  SENSITIVITY_PRESETS,
  canonicalQuestion,
  changedFraction,
  contentBounds,
  isBlackFrame,
  toGray,
} from '../src/screen/frame-analyzer';
import { averageMs, sanitizeScreenSettings } from '../src/screen/screen-storage';
import { type FrameSource, ScreenSession, type SessionEvent } from '../src/screen/session';
import { parseManualEntry } from '../src/sidepanel/manual-entry';

/* ----------------------------- images synthétiques ----------------------------- */

const W = 64;
const H = 128;

function frame(fill = 60): GrayFrame {
  return { width: W, height: H, data: new Uint8Array(W * H).fill(fill) };
}

function rect(f: GrayFrame, x: number, y: number, w: number, h: number, value: number): GrayFrame {
  const data = new Uint8Array(f.data);
  for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) data[j * W + i] = value;
  return { ...f, data };
}

/** Écran de quiz : fond, « texte » de la question (motif propre à `seed`), quatre boutons. */
function quizScreen(seed: number, timer = 8): GrayFrame {
  let f = frame(60);
  // Texte de la question : barres dont la position dépend de la question.
  for (let line = 0; line < 3; line++) {
    for (let k = 0; k < 6; k++) {
      const x = 4 + ((k * 9 + seed * 7 + line * 5) % 50);
      f = rect(f, x, 30 + line * 6, 6, 3, 230);
    }
  }
  // Boutons des propositions (texte différent selon la question).
  for (let b = 0; b < 4; b++) {
    f = rect(f, 4, 70 + b * 13, 56, 10, 245);
    f = rect(f, 8 + ((seed * 11 + b * 13) % 30), 73 + b * 13, 14, 4, 40);
  }
  // Minuteur : un petit chiffre qui change chaque seconde.
  f = rect(f, 30, 6, 3, 4, 100 + timer * 15);
  return f;
}

/* ------------------------------ détection ------------------------------ */

describe('Analyse des images : détection de changement', () => {
  it('convertit des pixels RGBA en luminance', () => {
    const g = toGray(new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]), 2, 1);
    expect([...g.data]).toEqual([255, 0]);
  });

  it('un minuteur qui défile ne déclenche aucun nouvel envoi', () => {
    const detector = new ChangeDetector(SENSITIVITY_PRESETS.normal);
    const verdicts: string[] = [];
    for (let t = 0; t < 40; t++) verdicts.push(detector.push(quizScreen(1, 8 - Math.floor(t / 4)), t * 250));
    expect(verdicts.filter((v) => v === 'commit')).toHaveLength(1);
    expect(changedFraction(quizScreen(1, 8), quizScreen(1, 3))).toBeLessThan(SENSITIVITY_PRESETS.normal.motionThreshold);
  });

  it('une nouvelle question est envoyée une seule fois, une fois l’écran stable', () => {
    const detector = new ChangeDetector(SENSITIVITY_PRESETS.normal);
    let t = 0;
    const push = (f: GrayFrame) => detector.push(f, (t += 250));
    expect(push(quizScreen(1))).toBe('moving'); // première image
    expect(push(quizScreen(1))).toBe('settling');
    expect(push(quizScreen(1))).toBe('commit');
    expect(push(quizScreen(1))).toBe('idle');
    // Question suivante.
    expect(changedFraction(quizScreen(1), quizScreen(2))).toBeGreaterThan(SENSITIVITY_PRESETS.normal.changeThreshold);
    expect(push(quizScreen(2))).toBe('moving');
    expect(push(quizScreen(2))).toBe('settling');
    expect(push(quizScreen(2))).toBe('commit');
    expect(push(quizScreen(2))).toBe('idle');
  });

  it('attend la fin d’une transition animée avant d’envoyer', () => {
    const detector = new ChangeDetector(SENSITIVITY_PRESETS.normal);
    const verdicts: string[] = [];
    // Fondu : la luminance globale change à chaque image.
    for (let k = 0; k < 6; k++) verdicts.push(detector.push(frame(60 + k * 30), k * 100));
    expect(verdicts).not.toContain('commit');
    verdicts.length = 0;
    for (let k = 0; k < 5; k++) verdicts.push(detector.push(quizScreen(3), 600 + k * 200));
    expect(verdicts.filter((v) => v === 'commit')).toHaveLength(1);
  });

  it('signale un écran noir (application protégée, écran éteint)', () => {
    expect(isBlackFrame(frame(0))).toBe(true);
    expect(isBlackFrame(quizScreen(1))).toBe(false);
    expect(new ChangeDetector().push(frame(3), 0)).toBe('black');
  });

  it('forgetCommitted permet de relire le même écran', () => {
    const detector = new ChangeDetector(SENSITIVITY_PRESETS.normal);
    for (let k = 0; k < 3; k++) detector.push(quizScreen(4), k * 200);
    expect(detector.push(quizScreen(4), 800)).toBe('idle');
    detector.forgetCommitted();
    expect(detector.push(quizScreen(4), 1000)).toBe('settling');
    expect(detector.push(quizScreen(4), 1400)).toBe('commit');
  });

  it('recadre sur l’écran du téléphone (bandes noires retirées)', () => {
    let f = frame(0);
    f = rect(f, 16, 8, 32, 112, 200); // téléphone au centre
    f = rect(f, 20, 30, 10, 3, 20);
    const b = contentBounds(f);
    expect(b.x).toBeCloseTo(15 / 64, 2);
    expect(b.width).toBeCloseTo(34 / 64, 2);
    expect(b.y).toBeCloseTo(7 / 128, 2);
    expect(b.height).toBeCloseTo(114 / 128, 2);
    expect(contentBounds(frame(90))).toEqual(FULL_BOUNDS);
  });

  it('compare les questions sans tenir compte des accents, de la casse ni de l’ordre des propositions', () => {
    expect(canonicalQuestion('Quelle est la capitale du Canada ?', ['Ottawa', 'Toronto'])).toBe(
      canonicalQuestion('quelle est la CAPITALE du canada', ['toronto', 'Ottawa']),
    );
    expect(canonicalQuestion('Où est Évry ?')).toBe(canonicalQuestion('Ou est Evry'));
    expect(canonicalQuestion('Question A')).not.toBe(canonicalQuestion('Question B'));
  });
});

/* ------------------------------- session ------------------------------- */

function screenResult(partial: Partial<ScreenResult> = {}): ScreenResult {
  return {
    requestId: 'r',
    status: 'answered',
    question: 'Quelle est la capitale du Canada ?',
    choices: ['Toronto', 'Ottawa'],
    options: { A: 'Toronto', B: 'Ottawa' },
    answer: 'B',
    answerText: 'Ottawa',
    choiceIndices: [1],
    explanation: 'Capitale fédérale.',
    confidence: 0.97,
    answerStatus: 'success',
    provider: 'anthropic',
    model: 'claude',
    cached: false,
    processingTimeMs: 900,
    ...partial,
  };
}

function harness(results: Array<ScreenResult | Promise<ScreenResult> | (() => Promise<ScreenResult>)>) {
  let current: GrayFrame = quizScreen(1);
  let clock = 0;
  const events: SessionEvent[] = [];
  const signals: AbortSignal[] = [];
  const source: FrameSource = {
    sampleGray: () => current,
    encode: async (): Promise<EncodedImage> => ({ mime: 'image/jpeg', data: 'QUJDRA==', width: 10, height: 20, previewUrl: 'data:' }),
  };
  const send = vi.fn(async (_image: EncodedImage, signal: AbortSignal) => {
    signals.push(signal);
    const next = results.shift() ?? screenResult();
    return typeof next === 'function' ? next() : next;
  });
  const session = new ScreenSession(source, send, (e) => events.push(e), { fps: 4, sensitivity: 'normal', quality: 'standard' }, () => clock);
  return {
    session,
    send,
    events,
    signals,
    show: (f: GrayFrame) => {
      current = f;
    },
    /** n échantillons espacés de 250 ms. */
    run: async (n: number) => {
      for (let k = 0; k < n; k++) {
        clock += 250;
        await session.tick();
        await new Promise((r) => setTimeout(r, 0));
      }
    },
  };
}

describe('Session de surveillance de l’écran', () => {
  it('écran immobile : une seule analyse, puis plus aucun envoi', async () => {
    const h = harness([]);
    await h.run(20);
    expect(h.send).toHaveBeenCalledTimes(1);
    const result = h.events.find((e) => e.type === 'result');
    expect(result).toMatchObject({ type: 'result', result: { answer: 'B' } });
  });

  it('même question relue avec une lettre différente : dédupliquée (anti-doublon par texte)', async () => {
    const h = harness([
      screenResult(),
      screenResult({ question: 'Combien font 7 × 8 − 6 ?', choices: ['48', '50'], answer: 'B', answerText: '50' }),
      // Relecture de la MÊME question : propositions dans un autre ordre, donc autre
      // lettre (A au lieu de B). Le texte identique doit suffire à la dédupliquer.
      screenResult({ question: 'Combien font 7 × 8 − 6 ?', choices: ['50', '48'], answer: 'A', answerText: '50' }),
    ]);
    await h.run(4);
    h.show(quizScreen(2));
    await h.run(4);
    h.show(quizScreen(5)); // l'écran a changé (surbrillance…) mais la question est la même
    await h.run(4);
    expect(h.send).toHaveBeenCalledTimes(3);
    expect(h.events.filter((e) => e.type === 'result')).toHaveLength(2);
    expect(h.events.filter((e) => e.type === 'same')).toHaveLength(1);
  });

  it('la même question revue bien plus tard est de nouveau répondue (fenêtre glissante)', async () => {
    const h = harness([screenResult(), screenResult()]);
    await h.run(4); // 1re réponse
    await h.run(64); // ~16 s d'écran immobile : la fenêtre anti-doublon (15 s) expire
    h.show(quizScreen(2)); // l'écran change puis se stabilise sur la même question
    await h.run(4);
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(h.events.filter((e) => e.type === 'result')).toHaveLength(2);
    expect(h.events.filter((e) => e.type === 'same')).toHaveLength(0);
  });

  it('un nouvel écran annule l’analyse en cours (question obsolète)', async () => {
    let release!: (r: ScreenResult) => void;
    const h = harness([new Promise<ScreenResult>((r) => (release = r)), screenResult({ question: 'Deuxième question ?' })]);
    await h.run(3);
    expect(h.send).toHaveBeenCalledTimes(1);
    h.show(quizScreen(2));
    await h.run(3);
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(h.signals[0]!.aborted).toBe(true);
    release(screenResult({ question: 'Obsolète ?' }));
    await new Promise((r) => setTimeout(r, 0));
    const shown = h.events.filter((e): e is Extract<SessionEvent, { type: 'result' }> => e.type === 'result');
    expect(shown.map((e) => e.result.question)).toEqual(['Deuxième question ?']);
  });

  it('écran illisible : relectures de secours puis abandon honnête, jamais de réponse inventée', async () => {
    const unreadable = screenResult({ status: 'unreadable', question: '', choices: [], answer: '', answerText: '', choiceIndices: [] });
    const h = harness([unreadable, unreadable, unreadable, unreadable]);
    await h.run(12);
    // Lecture initiale + 2 relectures (image entière, haute qualité) avant d'abandonner.
    expect(h.send).toHaveBeenCalledTimes(3);
    const results = h.events.filter((e): e is Extract<SessionEvent, { type: 'result' }> => e.type === 'result');
    // Seul le verdict final est émis (les relectures intermédiaires ne le sont pas).
    expect(results).toHaveLength(1);
    expect(results.every((e) => e.result.status === 'unreadable' && e.result.answer === '')).toBe(true);
  });

  it('écran d’abord illisible puis lisible : la relecture finit par donner la réponse', async () => {
    const unreadable = screenResult({ status: 'unreadable', question: '', choices: [], answer: '', answerText: '', choiceIndices: [] });
    const h = harness([unreadable, screenResult()]);
    await h.run(12);
    // 1re lecture illisible (animation / recadrage), relecture image entière : réponse.
    expect(h.send).toHaveBeenCalledTimes(2);
    const results = h.events.filter((e): e is Extract<SessionEvent, { type: 'result' }> => e.type === 'result');
    expect(results).toHaveLength(1);
    expect(results[0]!.result).toMatchObject({ status: 'answered', answer: 'B' });
  });

  it('signale un écran noir persistant sans rien envoyer', async () => {
    const h = harness([]);
    h.show(frame(0));
    await h.run(8);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.events).toContainEqual({ type: 'state', state: 'black' });
  });

  it('erreur du serveur : signalée, la surveillance continue', async () => {
    const h = harness([() => Promise.reject(new Error('Serveur QuickAnswer injoignable.'))]);
    await h.run(4);
    expect(h.events).toContainEqual({ type: 'error', message: 'Serveur QuickAnswer injoignable.' });
    h.show(quizScreen(7));
    await h.run(4);
    expect(h.send).toHaveBeenCalledTimes(2);
  });
});

/* --------------------------- saisie et stockage --------------------------- */

describe('Saisie manuelle et réglages', () => {
  it('première ligne = question, lignes suivantes = propositions (préfixes retirés)', () => {
    expect(parseManualEntry('Capitale du Canada ?\nA. Toronto\nb) Ottawa\n\n3 - Montréal')).toEqual({
      question: 'Capitale du Canada ?',
      choices: ['Toronto', 'Ottawa', 'Montréal'],
    });
    expect(parseManualEntry('  \n')).toBeNull();
    expect(parseManualEntry('Combien font 2 + 2 ?')).toEqual({ question: 'Combien font 2 + 2 ?', choices: [] });
  });

  it('réglages invalides remplacés par les valeurs par défaut', () => {
    expect(sanitizeScreenSettings({ fps: 30, sensitivity: 'x', quality: 'high' })).toEqual({ fps: 6, sensitivity: 'normal', quality: 'high' });
    expect(averageMs([{ totalMs: 1000 }, { totalMs: 2000 }])).toBe(1500);
    expect(averageMs([])).toBeNull();
  });
});

/* ------------------------------ client API ------------------------------ */

describe('Client API : POST /api/v1/screen', () => {
  const body = { requestId: 'scr-1', image: { mime: 'image/jpeg' as const, data: 'QUJDRA==' }, language: 'auto' };
  const reply = (json: unknown, status = 200) =>
    vi.fn(async () => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } }));

  it('envoie la capture et valide la réponse', async () => {
    const fetchImpl = reply(screenResult({ requestId: 'scr-1' }));
    const res = await requestScreen('http://localhost:3000', body, { timeoutMs: 2000, fetchImpl });
    expect(res.answer).toBe('B');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://localhost:3000/api/v1/screen');
    expect(JSON.parse(String(init.body))).toEqual(body);
  });

  it('rejette une réponse non conforme ou d’une autre requête', async () => {
    await expect(
      requestScreen('http://localhost:3000', body, { timeoutMs: 2000, fetchImpl: reply(screenResult({ requestId: 'autre' })) }),
    ).rejects.toBeInstanceOf(ApiClientError);
    await expect(
      requestScreen('http://localhost:3000', body, { timeoutMs: 2000, fetchImpl: reply({ status: 'answered' }) }),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
});
