/**
 * Lecture de la page (contexte, réponses multiples, images) et halo lumineux
 * posé sur la bonne proposition.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnswerResponse, ContentCommand, DetectedQuestion, FrameQuestion, QuestionImage } from '@quickanswer/shared';
import { AnswerCache } from '../src/background/answer-cache';
import { createMessageHandler } from '../src/background/message-handler';
import { AnswerHighlighter, type Highlighter } from '../src/content/answer-highlighter';
import { extractContext, looksMultiple } from '../src/content/context-extractor';
import { QuickAnswerController } from '../src/content/controller';
import { findQuestionImages } from '../src/content/image-capture';
import { extractChoiceSet } from '../src/content/question-extractor';
import { isVisibleByStyle } from '../src/content/visibility';
import { storage } from '../src/services/storage';

const EXT_ID = 'testextensionid';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const opts = { isVisible: isVisibleByStyle };

function answer(q: DetectedQuestion, indices: number[], confidence = 0.95): AnswerResponse {
  return {
    ok: true,
    fromCache: false,
    result: {
      requestId: q.requestId,
      answer: indices.map((i) => q.choices[i]).join(' ; '),
      confidence,
      status: 'success',
      language: 'fr',
      choiceIndex: indices[0] ?? null,
      choiceIndices: indices,
      provider: 'gemini',
      model: 'test',
      cached: false,
      latencyMs: 200,
    },
  };
}

function fakeHighlighter() {
  const calls: Array<{ targets: Element[]; tone: string }> = [];
  const hl: Highlighter & { calls: typeof calls; cleared: number } = {
    calls,
    cleared: 0,
    show: (targets, tone) => void calls.push({ targets, tone }),
    clear: () => void hl.cleared++,
    destroy: () => undefined,
  };
  return hl;
}

function makeController(
  indices: number[],
  extra: Partial<ConstructorParameters<typeof QuickAnswerController>[0]> = {},
  confidence = 0.95,
  highlightInFrame?: (p: { hash: string; indices: number[]; uncertain: boolean; frameId: number }) => Promise<void>,
) {
  const requestAnswer = vi.fn(async (q: DetectedQuestion) => answer(q, indices, confidence));
  const highlighter = fakeHighlighter();
  const controller = new QuickAnswerController({
    doc: document,
    host: 'quiz.example.com',
    storage,
    messaging: {
      requestAnswer,
      cancel: vi.fn(async () => undefined),
      checkHealth: vi.fn(async () => null),
      sendFeedback: vi.fn(async () => ({ ok: true as const })),
      ...(highlightInFrame ? { highlightInFrame } : {}),
    },
    highlighter,
    isVisible: isVisibleByStyle,
    debounceMs: 20,
    settleMs: 0,
    minGapMs: 0,
    healthIntervalMs: 60_000,
    ...extra,
  });
  return { controller, requestAnswer, highlighter };
}

beforeEach(async () => {
  document.title = 'Quiz Python';
  await storage.upsertSite('quiz.example.com');
});

describe('Lecture du contexte de la question', () => {
  it('lit l’énoncé, le code et les tableaux, sans répéter la question ni le bruit', () => {
    document.body.innerHTML = `
      <section class="card">
        <p class="timer">00:42</p>
        <p>Question 3/10</p>
        <p>On considère le programme suivant :</p>
        <pre>x = [1, 2, 3]
print(len(x) * 2)</pre>
        <table><tr><th>Pays</th><th>PIB</th></tr><tr><td>A</td><td>12</td></tr></table>
        <h2 id="q">Qu’affiche ce programme ?</h2>
        <ul><li>3</li><li>6</li><li>9</li></ul>
      </section>`;
    const q = document.getElementById('q')!;
    const context = extractContext(q, 'Qu’affiche ce programme ?', ['3', '6', '9'], opts);
    expect(context).toContain('Page : Quiz Python');
    expect(context).toContain('On considère le programme suivant');
    expect(context).toContain('x = [1, 2, 3]\nprint(len(x) * 2)');
    expect(context).toContain('Pays | PIB\nA | 12');
    expect(context).not.toContain('00:42');
    expect(context).not.toContain('3/10');
    expect(context).not.toContain('Qu’affiche');
    expect(context.split('\n')).not.toContain('6');
  });

  it('ne lit jamais les champs de saisie ni les zones masquées', () => {
    document.body.innerHTML = `
      <div><p>Consigne visible</p><p style="display:none">secret masqué</p>
      <input value="mot de passe"><h2 id="q">Quelle couleur a le ciel ?</h2>
      <ul><li>Bleu</li><li>Rouge</li></ul></div>`;
    const context = extractContext(document.getElementById('q')!, 'Quelle couleur a le ciel ?', ['Bleu', 'Rouge'], opts);
    expect(context).toContain('Consigne visible');
    expect(context).not.toContain('secret');
    expect(context).not.toContain('mot de passe');
  });

  it('reconnaît les consignes à réponses multiples', () => {
    expect(looksMultiple('Cochez toutes les bonnes réponses')).toBe(true);
    expect(looksMultiple('Select all that apply')).toBe(true);
    expect(looksMultiple('Quels sont les nombres premiers ?', 'Plusieurs réponses possibles')).toBe(true);
    expect(looksMultiple('Quelle est la capitale du Japon ?')).toBe(false);
  });
});

describe('Propositions : éléments affichés et images', () => {
  it('renvoie l’élément de chaque proposition et détecte les cases à cocher', () => {
    document.body.innerHTML = `
      <fieldset><legend id="q">Lesquels sont des langages compilés ?</legend>
        <label><input type="checkbox"> C</label>
        <label><input type="checkbox"> Rust</label>
        <label><input type="checkbox"> Bash</label>
      </fieldset>`;
    const set = extractChoiceSet(document.getElementById('q')!, opts);
    expect(set.choices).toEqual(['C', 'Rust', 'Bash']);
    expect(set.multiple).toBe(true);
    expect(set.elements.map((el) => el.tagName)).toEqual(['LABEL', 'LABEL', 'LABEL']);
  });

  it('trouve l’image de la question et ignore les icônes', () => {
    document.body.innerHTML = `
      <div class="card">
        <img src="/logo.png" width="120" height="40" alt="logo">
        <img id="flag" src="/flag.png" width="300" height="200" alt="">
        <img src="/tiny.png" width="16" height="16" alt="">
        <h2 id="q">À quel pays appartient ce drapeau ?</h2>
        <ul><li>France</li><li>Italie</li></ul>
      </div>`;
    const card = document.querySelector('.card')!;
    const targets = findQuestionImages(card, [], ['France', 'Italie'], opts);
    expect(targets).toHaveLength(1);
    expect(targets[0]!.img.id).toBe('flag');
    expect(targets[0]!.label).toBe('image de la question');
  });
});

describe('Halo lumineux sur la page', () => {
  it('dessine un halo au-dessus de l’élément sans modifier le site', () => {
    document.body.innerHTML = `<button id="b" class="site">Tokyo</button>`;
    const before = document.body.innerHTML;
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    document.documentElement.append(host);
    const hl = new AnswerHighlighter(shadow);
    hl.show([document.getElementById('b')!], 'success');

    const glow = shadow.querySelectorAll('[data-testid="qa-glow"]');
    expect(glow).toHaveLength(1);
    expect(glow[0]!.querySelector('.qa-glow-badge')?.textContent).toBe('✓');
    expect(document.body.innerHTML).toBe(before);

    hl.show([document.getElementById('b')!], 'uncertain');
    expect(shadow.querySelector('.qa-glow--uncertain')).not.toBeNull();
    hl.clear();
    expect(shadow.querySelectorAll('[data-testid="qa-glow"]')).toHaveLength(0);
    hl.destroy();
    host.remove();
  });
});

describe('Contrôleur : contexte, images et halo', () => {
  it('envoie le contexte et fait briller la bonne proposition', async () => {
    document.body.innerHTML = `
      <div class="quiz"><p>Lisez attentivement.</p><h2 id="q">Quelle est la capitale du Japon ?</h2>
      <div><button>Kyoto</button><button id="ok">Tokyo</button><button>Osaka</button></div></div>`;
    const { controller, requestAnswer, highlighter } = makeController([1]);
    await controller.start();
    await wait(40);

    expect(requestAnswer.mock.calls[0]![0].context).toContain('Lisez attentivement.');
    expect(highlighter.calls).toHaveLength(1);
    expect(highlighter.calls[0]!.targets[0]!.id).toBe('ok');
    expect(highlighter.calls[0]!.tone).toBe('success');
    controller.destroy();
  });

  it('fait briller toutes les bonnes cases d’un QCM à réponses multiples', async () => {
    document.body.innerHTML = `
      <fieldset><legend id="q">Lesquels sont des nombres premiers ?</legend>
        <label id="a"><input type="checkbox"> 2</label>
        <label id="b"><input type="checkbox"> 4</label>
        <label id="c"><input type="checkbox"> 7</label>
      </fieldset>`;
    const { controller, requestAnswer, highlighter } = makeController([0, 2]);
    await controller.start();
    await wait(40);

    expect(requestAnswer.mock.calls[0]![0].multiple).toBe(true);
    expect(highlighter.calls[0]!.targets.map((el) => el.id)).toEqual(['a', 'c']);
    controller.destroy();
  });

  it('halo « incertain » quand la confiance est faible, aucun halo si désactivé', async () => {
    document.body.innerHTML = `<div><h2>Quelle est la capitale du Japon ?</h2>
      <div><button>Kyoto</button><button>Tokyo</button></div></div>`;
    const first = makeController([1], {}, 0.4);
    await first.controller.start();
    await wait(40);
    expect(first.highlighter.calls[0]!.tone).toBe('uncertain');
    first.controller.destroy();

    await storage.saveSettings({ highlightOnPage: false });
    document.body.innerHTML = `<div><h2>Quelle est la capitale de l’Italie ?</h2>
      <div><button>Rome</button><button>Milan</button></div></div>`;
    const second = makeController([0]);
    await second.controller.start();
    await wait(40);
    expect(second.requestAnswer).toHaveBeenCalledTimes(1);
    expect(second.highlighter.calls).toHaveLength(0);
    second.controller.destroy();
    await storage.saveSettings({ highlightOnPage: true });
  });

  it('lit les images de la question et les joint à la demande', async () => {
    document.body.innerHTML = `
      <div class="card"><img src="/flag-fr.png" width="300" height="200" alt="">
      <h2>À quel pays appartient ce drapeau ?</h2>
      <div><button>France</button><button>Italie</button></div></div>`;
    const image: QuestionImage = { mime: 'image/jpeg', data: 'A'.repeat(200), label: 'image de la question' };
    const captureImages = vi.fn(async () => [image]);
    const { controller, requestAnswer } = makeController([0], { captureImages });
    await controller.start();
    await wait(40);

    expect(captureImages).toHaveBeenCalledTimes(1);
    expect(requestAnswer.mock.calls[0]![0].images).toEqual([image]);

    // Même texte, autre image : c'est une nouvelle question.
    document.querySelector('img')!.setAttribute('src', '/flag-it.png');
    document.querySelector('h2')!.textContent = 'À quel pays appartient ce drapeau ?';
    await wait(60);
    expect(requestAnswer).toHaveBeenCalledTimes(2);
    controller.destroy();
  });

  it('iframe relayée : le cadre principal demande à l’iframe de faire briller sa réponse', async () => {
    // Cadre principal : reçoit la question relayée par l'iframe n° 4.
    const highlightInFrame = vi.fn(async () => undefined);
    document.body.innerHTML = `<p>Page hôte</p>`;
    const top = makeController([1], {}, 0.95, highlightInFrame);
    await top.controller.start();
    const relayed: FrameQuestion & { frameId: number } = {
      question: 'Quelle est la capitale du Japon ?',
      choices: ['Kyoto', 'Tokyo'],
      frameId: 4,
    };
    expect(top.controller.receiveRelayed(relayed)).toBe(true);
    await wait(20);
    expect(top.highlighter.calls).toHaveLength(0);
    expect(highlightInFrame).toHaveBeenCalledWith(
      expect.objectContaining({ indices: [1], uncertain: false, frameId: 4 }),
    );
    const cmd = (highlightInFrame.mock.calls[0] as unknown as [{ hash: string; indices: number[]; uncertain: boolean }])[0];
    top.controller.destroy();

    // L'iframe : a relayé la question et reçoit la commande de halo.
    document.body.innerHTML = `<div><h2>Quelle est la capitale du Japon ?</h2>
      <div><button>Kyoto</button><button id="ok">Tokyo</button></div></div>`;
    const frame = makeController([1], { relay: async () => true });
    await frame.controller.start();
    await wait(40);
    expect(frame.requestAnswer).not.toHaveBeenCalled();
    frame.controller.highlightFromTop({ hash: 'autre', indices: [1], uncertain: false });
    expect(frame.highlighter.calls).toHaveLength(0);
    frame.controller.highlightFromTop(cmd);
    expect(frame.highlighter.calls[0]!.targets[0]!.id).toBe('ok');
    frame.controller.destroy();
  });
});

describe('Service worker : halo dans une iframe et images', () => {
  const sender = (frameId: number): chrome.runtime.MessageSender => ({
    id: EXT_ID,
    tab: { id: 9 } as chrome.tabs.Tab,
    frameId,
    url: 'https://quiz.example.com/',
  });
  function handler(sendToFrame = vi.fn(async (_t: number, _f: number, _m: ContentCommand) => ({ ok: true }))) {
    return {
      sendToFrame,
      h: createMessageHandler({
        extensionId: EXT_ID,
        getSettings: () => storage.getSettings(),
        addHistory: async () => undefined,
        syncScripts: async () => undefined,
        cache: new AnswerCache(chrome.storage.session),
        sendToFrame,
        api: {} as never,
      }),
    };
  }

  it('transmet le halo du cadre principal à l’iframe concernée uniquement', async () => {
    const { h, sendToFrame } = handler();
    const payload = { hash: 'abc123', indices: [1], uncertain: false, frameId: 4 };
    const res = await h.handle({ type: 'QA_FRAME_HIGHLIGHT', payload }, sender(0));
    expect(res).toMatchObject({ ok: true });
    expect(sendToFrame).toHaveBeenCalledWith(9, 4, {
      type: 'QA_HIGHLIGHT',
      payload: { hash: 'abc123', indices: [1], uncertain: false },
    });

    // Une iframe ne peut pas piloter le halo d'une autre.
    sendToFrame.mockClear();
    const denied = await h.handle({ type: 'QA_FRAME_HIGHLIGHT', payload }, sender(2));
    expect(denied).toMatchObject({ ok: false });
    expect(sendToFrame).not.toHaveBeenCalled();
  });

  it('refuse une image au format inattendu', async () => {
    const { h } = handler();
    const res = await h.handle(
      {
        type: 'QA_FRAME_QUESTION',
        payload: {
          question: 'Quel est ce drapeau ?',
          choices: ['France', 'Italie'],
          images: [{ mime: 'image/svg+xml' as never, data: 'PHN2Zz4=' }],
        },
      },
      sender(3),
    );
    expect(res).toMatchObject({ ok: false });
  });
});
