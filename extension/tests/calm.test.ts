/**
 * Comportement « posé » : une question n'est envoyée qu'une fois stable, les
 * éléments qui bougent (minuteur, score) ne créent pas de nouvelle question,
 * les demandes sont espacées, et seules les questions qui attendent une
 * réponse sont traitées.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnswerResponse, DetectedQuestion } from '@quickanswer/shared';
import { QuickAnswerController } from '../src/content/controller';
import { QuestionDetector } from '../src/content/question-detector';
import { isVisibleByStyle } from '../src/content/visibility';
import { storage } from '../src/services/storage';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function ok(q: DetectedQuestion): AnswerResponse {
  return {
    ok: true,
    fromCache: false,
    result: {
      requestId: q.requestId,
      answer: q.choices[0] ?? 'Réponse',
      confidence: 0.95,
      status: 'success',
      language: 'fr',
      choiceIndex: q.choices.length ? 0 : null,
      choiceIndices: q.choices.length ? [0] : [],
      provider: 'gemini',
      model: 'test',
      cached: false,
      latencyMs: 100,
    },
  };
}

function setup(overrides: Partial<ConstructorParameters<typeof QuickAnswerController>[0]> = {}) {
  const requestAnswer = vi.fn(async (q: DetectedQuestion) => ok(q));
  const controller = new QuickAnswerController({
    doc: document,
    host: 'quiz.example.com',
    storage,
    messaging: {
      requestAnswer,
      cancel: vi.fn(async () => undefined),
      checkHealth: vi.fn(async () => null),
      sendFeedback: vi.fn(async () => ({ ok: true as const })),
    },
    isVisible: isVisibleByStyle,
    debounceMs: 10,
    healthIntervalMs: 60_000,
    settleMs: 60,
    minGapMs: 0,
    ...overrides,
  });
  return { controller, requestAnswer };
}

beforeEach(async () => {
  await storage.upsertSite('quiz.example.com');
});

describe('Rythme posé', () => {
  it('un minuteur qui change sans arrêt ne crée pas de nouvelles questions', async () => {
    document.body.innerHTML = `
      <div class="quiz"><p id="timer">Il reste 30</p>
      <h2>Quelle est la capitale du Japon ?</h2>
      <div><button>Kyoto</button><button>Tokyo</button></div></div>`;
    const { controller, requestAnswer } = setup();
    await controller.start();
    const timer = document.getElementById('timer')!;
    for (let i = 29; i > 20; i--) {
      timer.textContent = `Il reste ${i} — score ${30 - i}`;
      await wait(25);
    }
    await wait(120);
    expect(requestAnswer).toHaveBeenCalledTimes(1);
    controller.destroy();
  });

  it('une question furtive (moins longtemps que le délai de stabilité) n’est jamais envoyée', async () => {
    document.body.innerHTML = `<main id="app"></main>`;
    const { controller, requestAnswer } = setup({ settleMs: 150 });
    await controller.start();
    const app = document.getElementById('app')!;
    app.innerHTML = `<div><h2>Quel est le plus grand océan ?</h2><div><button>Pacifique</button><button>Atlantique</button></div></div>`;
    await wait(40);
    app.innerHTML = '';
    await wait(250);
    expect(requestAnswer).not.toHaveBeenCalled();

    // Affichée assez longtemps : envoyée une seule fois.
    app.innerHTML = `<div><h2>Quel est le plus grand océan ?</h2><div><button>Pacifique</button><button>Atlantique</button></div></div>`;
    await wait(250);
    expect(requestAnswer).toHaveBeenCalledTimes(1);
    controller.destroy();
  });

  it('espace les demandes au serveur', async () => {
    document.body.innerHTML = `<main id="app"><div><h2>Quel est le plus grand océan ?</h2>
      <div><button>Pacifique</button><button>Atlantique</button></div></div></main>`;
    const { controller, requestAnswer } = setup({ settleMs: 0, minGapMs: 300 });
    await controller.start();
    await wait(40);
    expect(requestAnswer).toHaveBeenCalledTimes(1);

    document.getElementById('app')!.innerHTML = `<div><h2>Quelle est la plus haute montagne ?</h2>
      <div><button>Everest</button><button>K2</button></div></div>`;
    await wait(100);
    expect(requestAnswer).toHaveBeenCalledTimes(1); // attend son tour
    await wait(400);
    expect(requestAnswer).toHaveBeenCalledTimes(2);
    controller.destroy();
  });

  it('plafonne le nombre de demandes par minute', async () => {
    document.body.innerHTML = `<main id="app"></main>`;
    const { controller, requestAnswer } = setup({ settleMs: 0, maxPerMinute: 2 });
    await controller.start();
    const app = document.getElementById('app')!;
    for (const [q, a, b] of [
      ['Quel est le plus grand océan ?', 'Pacifique', 'Atlantique'],
      ['Quelle est la plus haute montagne ?', 'Everest', 'K2'],
      ['Quel est le plus long fleuve ?', 'Nil', 'Amazone'],
    ]) {
      app.innerHTML = `<div><h2>${q}</h2><div><button>${a}</button><button>${b}</button></div></div>`;
      await wait(120);
    }
    await wait(150);
    expect(requestAnswer).toHaveBeenCalledTimes(2);
    expect(controller.store.getState().phase).toMatch(/detected|analyzing/);
    controller.destroy();
  });
});

describe('Uniquement les questions qui attendent une réponse', () => {
  const detector = () => new QuestionDetector({ isVisible: isVisibleByStyle });

  it('ignore une question rhétorique ou de FAQ sans propositions ni champ de réponse', () => {
    document.body.innerHTML = `
      <article><h2>Pourquoi apprendre l’anglais en ligne ?</h2>
      <p>Parce que c’est pratique et accessible partout.</p></article>`;
    expect(detector().scanDocument(document)).toBeNull();
  });

  it('ignore une liste de liens ou de longues puces sous un titre interrogatif', () => {
    document.body.innerHTML = `
      <section><h2>Quelle formule choisir ?</h2>
      <ul><li><a href="/a">Formule découverte</a></li><li><a href="/b">Formule premium</a></li><li><a href="/c">Formule pro</a></li></ul>
      </section>
      <section><h2>Comment fonctionne notre plateforme ?</h2>
      <ul>
        <li>${'Vous créez un compte gratuitement puis vous choisissez les modules adaptés à votre niveau et à vos objectifs. '.repeat(2)}</li>
        <li>${'Chaque module contient des vidéos, des exercices corrigés et un suivi personnalisé de votre progression. '.repeat(2)}</li>
      </ul></section>`;
    expect(detector().scanDocument(document)).toBeNull();
  });

  it('un champ de recherche ou de connexion ne fait pas d’une phrase une question de quiz', () => {
    document.body.innerHTML = `
      <div><h2>Que recherchez-vous ?</h2><input type="search" placeholder="Rechercher"></div>
      <div><p>Vous avez déjà un identifiant ?</p><input name="username"></div>`;
    expect(detector().scanDocument(document)).toBeNull();
  });

  it('garde les vraies questions : QCM et question ouverte avec un champ de réponse', () => {
    document.body.innerHTML = `
      <div><h2>Quelle est la capitale du Japon ?</h2><div><button>Kyoto</button><button>Tokyo</button></div></div>`;
    expect(detector().scanDocument(document)?.choices).toEqual(['Kyoto', 'Tokyo']);

    document.body.innerHTML = `<div class="question"><p>Qui a écrit « Les Misérables » ?</p><input placeholder="Votre réponse"></div>`;
    expect(detector().scanDocument(document)?.question).toBe('Qui a écrit « Les Misérables » ?');
  });
});

describe('Nouvelle question dans les mêmes boutons', () => {
  it('efface aussitôt l’ancienne réponse et son halo, avant même de demander la suivante', async () => {
    document.body.innerHTML = `<div class="quiz"><h2 id="q">Quelle est la capitale du Japon ?</h2>
      <div><button id="b0">Tokyo</button><button id="b1">Kyoto</button></div></div>`;
    const shown: Element[][] = [];
    let cleared = 0;
    const highlighter = { show: (t: Element[]) => void shown.push(t), clear: () => void cleared++, destroy: () => undefined };
    const { controller, requestAnswer } = setup({ settleMs: 200, highlighter });
    await controller.start();
    await wait(260);
    expect(controller.store.getState().answer?.answer).toBe('Tokyo');
    expect(shown).toHaveLength(1);

    // Le site garde ses boutons et change seulement les textes.
    const clearedBefore = cleared;
    document.getElementById('q')!.textContent = 'Quelle est la capitale de l’Italie ?';
    document.getElementById('b0')!.textContent = 'Milan';
    document.getElementById('b1')!.textContent = 'Rome';
    await wait(40); // bien avant la fin du délai de stabilité
    expect(cleared).toBeGreaterThan(clearedBefore);
    expect(controller.store.getState().answer).toBeNull();
    expect(controller.store.getState().question?.question).toBe('Quelle est la capitale de l’Italie ?');
    expect(requestAnswer).toHaveBeenCalledTimes(1);

    await wait(260);
    expect(requestAnswer).toHaveBeenCalledTimes(2);
    controller.destroy();
  });
});


describe('Transition entre deux questions', () => {
  it('l’ancienne question encore visible ne reprend jamais la main sur la nouvelle', async () => {
    document.body.innerHTML = `<main id="app"><div class="card" id="c1"><h2>Quelle est la capitale du Japon ?</h2>
      <div><button>Tokyo</button><button>Kyoto</button></div></div></main>`;
    const { controller, requestAnswer } = setup({ settleMs: 50 });
    const answers: string[] = [];
    controller.store.subscribe(() => {
      const a = controller.store.getState().answer?.answer;
      if (a && answers[answers.length - 1] !== a) answers.push(a);
    });
    await controller.start();
    await wait(120);
    expect(answers).toEqual(['Tokyo']);

    // La nouvelle question arrive pendant que l'ancienne s'efface (animation).
    const app = document.getElementById('app')!;
    app.insertAdjacentHTML(
      'beforeend',
      `<div class="card" id="c2"><h2>Quelle est la capitale de l’Italie ?</h2><div><button>Rome</button><button>Milan</button></div></div>`,
    );
    const old = document.getElementById('c1')!;
    for (let i = 0; i < 6; i++) {
      old.setAttribute('class', `card fading-${i}`);
      old.querySelector('h2')!.setAttribute('aria-label', `x${i}`);
      await wait(30);
    }
    old.remove();
    await wait(150);

    expect(requestAnswer).toHaveBeenCalledTimes(2);
    expect(answers).toEqual(['Tokyo', 'Rome']);
    expect(controller.store.getState().question?.question).toBe('Quelle est la capitale de l’Italie ?');
    controller.destroy();
  });

  it('la question masquée sans mutation est remplacée par celle qui reste affichée', async () => {
    const style = document.createElement('style');
    style.textContent = '#c2 { display: none }';
    document.head.append(style);
    document.body.innerHTML = `<main><div id="c1"><h2>Quelle est la capitale du Japon ?</h2>
      <div><button>Tokyo</button><button>Kyoto</button></div></div>
      <div id="c2"><h2>Quelle est la capitale de l’Italie ?</h2>
      <div><button>Rome</button><button>Milan</button></div></div></main>`;
    const { controller, requestAnswer } = setup({ settleMs: 0 });
    await controller.start();
    await wait(60);
    expect(requestAnswer).toHaveBeenCalledTimes(1);
    // Le site bascule l'affichage par une feuille de style (aucune mutation observée sur la question).
    style.textContent = '#c1 { display: none }';
    await wait(500);
    expect(requestAnswer).toHaveBeenCalledTimes(2);
    expect(requestAnswer.mock.calls[1]![0].question).toBe('Quelle est la capitale de l’Italie ?');
    style.remove();
    controller.destroy();
  });
});

describe('Cartes voisines', () => {
  it('ne mélange jamais la question d’une carte avec les propositions de la carte voisine', () => {
    document.body.innerHTML = `<main>
      <article class="card ghost"><h2 class="question-text">Quel élément a pour symbole « O » ?</h2>
        <div class="answers"><button>Or</button><button>Oxygène</button><button>Osmium</button></div></article>
      <article class="card"><h2 class="question-text">Who wrote the novel "Nineteen Eighty-Four"?</h2>
        <div class="answers"><input placeholder="Votre réponse"></div></article></main>`;
    const detector = new QuestionDetector({ isVisible: isVisibleByStyle });
    const [, fresh] = [...document.querySelectorAll('h2')];
    const candidate = detector.reevaluate(fresh!);
    expect(candidate?.question).toBe('Who wrote the novel "Nineteen Eighty-Four"?');
    expect(candidate?.choices).toEqual([]);
  });

  it('une question en train de s’effacer (opacité faible) n’est plus lue', () => {
    document.body.innerHTML = `<main>
      <article style="opacity:0.3"><h2>Quelle est la capitale du Japon ?</h2><div><button>Tokyo</button><button>Kyoto</button></div></article>
      </main>`;
    expect(new QuestionDetector({ isVisible: isVisibleByStyle }).scanDocument(document)).toBeNull();
  });
});

describe('Questions qui apparaissent en animation', () => {
  type FakeAnimation = { playState: string; effect: { target: Element; getComputedTiming: () => { endTime: number } } };
  let animations: FakeAnimation[] = [];
  const proto = Element.prototype as unknown as { getAnimations?: (o?: unknown) => FakeAnimation[] };

  beforeEach(() => {
    animations = [];
    proto.getAnimations = function (this: Element) {
      return animations.filter((a) => this === a.effect.target || this.contains(a.effect.target));
    };
    return () => {
      delete proto.getAnimations;
    };
  });

  it("attend la fin de l'apparition des propositions et envoie la question COMPLÈTE, une seule fois", async () => {
    const style = document.createElement('style');
    style.textContent = '.late { opacity: 0.2 }';
    document.head.append(style);
    document.body.innerHTML = `<main><div class="card"><h2>Quel protocole n'est PAS chiffré ?</h2>
      <div><button>HTTPS</button><button>SSH</button><button>SFTP</button><button class="late">Telnet</button></div></div></main>`;
    const late = document.querySelector('.late')!;
    animations = [{ playState: 'running', effect: { target: late, getComputedTiming: () => ({ endTime: 400 }) } }];
    const { controller, requestAnswer } = setup();
    await controller.start();
    await wait(250);
    // Toujours en cours d'apparition : rien n'est envoyé (la bonne réponse n'est pas encore visible).
    expect(requestAnswer).not.toHaveBeenCalled();
    // Fin de l'animation : aucune mutation du DOM, seule la feuille de style change.
    style.textContent = '.late { opacity: 1 }';
    animations = [];
    await wait(300);
    expect(requestAnswer).toHaveBeenCalledTimes(1);
    expect(requestAnswer.mock.calls[0]![0].choices).toEqual(['HTTPS', 'SSH', 'SFTP', 'Telnet']);
    style.remove();
    controller.destroy();
  });

  it('une animation sans fin (minuteur qui pulse) ne retarde pas la question', async () => {
    document.body.innerHTML = `<main><div class="card"><p class="pulse">00:07</p><h2>Quelle est la capitale du Japon ?</h2>
      <div><button>Kyoto</button><button>Tokyo</button></div></div></main>`;
    const pulse = document.querySelector('.pulse')!;
    const button = document.querySelector('button')!;
    animations = [
      { playState: 'running', effect: { target: pulse, getComputedTiming: () => ({ endTime: Infinity }) } },
      { playState: 'running', effect: { target: button, getComputedTiming: () => ({ endTime: Infinity }) } },
    ];
    const { controller, requestAnswer } = setup();
    await controller.start();
    await wait(150);
    expect(requestAnswer).toHaveBeenCalledTimes(1);
    controller.destroy();
  });

  it("l'attente est bornée : une animation qui traîne ne bloque pas la réponse", async () => {
    document.body.innerHTML = `<main><div class="card"><h2>Quelle est la capitale du Japon ?</h2>
      <div><button>Kyoto</button><button>Tokyo</button></div></div></main>`;
    const button = document.querySelector('button')!;
    animations = [{ playState: 'running', effect: { target: button, getComputedTiming: () => ({ endTime: 2500 }) } }];
    const { controller, requestAnswer } = setup();
    await controller.start();
    await wait(1100);
    expect(requestAnswer).toHaveBeenCalledTimes(1);
    controller.destroy();
  });
});
