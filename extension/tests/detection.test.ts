import { describe, expect, it, vi } from 'vitest';
import { DomObserver, compactRoots } from '../src/content/dom-observer';
import { DuplicateManager } from '../src/content/duplicate-manager';
import { QuestionDetector } from '../src/content/question-detector';
import { extractChoices } from '../src/content/question-extractor';
import { isVisibleByStyle } from '../src/content/visibility';

/** jsdom ne calcule pas de layout : on utilise la vérification par styles. */
const detector = (opts = {}) => new QuestionDetector({ isVisible: isVisibleByStyle, ...opts });
const html = (markup: string) => {
  document.body.innerHTML = markup;
  return document.body;
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('1. Détection d’une question simple', () => {
  it('détecte une question terminée par un point d’interrogation', () => {
    html(`<main><h2>Quelle est la capitale de l'Australie ?</h2><p>Bonne chance à tous les joueurs.</p><input placeholder="Votre réponse"></main>`);
    const c = detector().scanDocument();
    expect(c?.question).toBe("Quelle est la capitale de l'Australie ?");
    expect(c?.choices).toEqual([]);
  });

  it('retire la numérotation "Question 3 :"', () => {
    html(`<div class="card"><p>Question 3 : Who painted the Mona Lisa?</p><input></div>`);
    expect(detector().scanDocument()?.question).toBe('Who painted the Mona Lisa?');
  });

  it('assemble une question découpée en plusieurs éléments en ligne', () => {
    html(`<div><p>Combien de <strong>joueurs</strong> compte une équipe de <em>rugby à XV</em> ?</p><input type="number"></div>`);
    expect(detector().scanDocument()?.question).toBe('Combien de joueurs compte une équipe de rugby à XV ?');
  });
});

describe('2. Détection d’une question sans point d’interrogation', () => {
  it('accepte une consigne de quiz dans un conteneur "question"', () => {
    html(`<div class="quiz-question"><p>Citez le plus long fleuve du monde</p><textarea></textarea></div>`);
    expect(detector().scanDocument()?.question).toBe('Citez le plus long fleuve du monde');
  });

  it('accepte une forme interrogative suivie de propositions', () => {
    html(`
      <section>
        <p>Quel élément chimique a pour symbole Fe</p>
        <div><button>Fer</button><button>Fluor</button><button>Francium</button></div>
      </section>`);
    const c = detector().scanDocument();
    expect(c?.question).toBe('Quel élément chimique a pour symbole Fe');
    expect(c?.choices).toEqual(['Fer', 'Fluor', 'Francium']);
  });

  it('accepte un texte à trous', () => {
    html(`<div class="prompt"><p>La Révolution française a commencé en ____</p><input></div>`);
    expect(detector().scanDocument()?.question).toBe('La Révolution française a commencé en ____');
  });

  it('ignore une phrase affirmative sans contexte', () => {
    html(`<p>Quel plaisir de vous revoir parmi nous aujourd'hui</p><p>Le jeu commence bientôt.</p>`);
    expect(detector().scanDocument()).toBeNull();
  });
});

describe('3. Détection d’un QCM', () => {
  it('extrait les propositions de boutons et retire les préfixes A) B)…', () => {
    html(`
      <div class="game">
        <h3>Quel est le plus grand océan du monde ?</h3>
        <div class="answers">
          <button>A) Océan Atlantique</button>
          <button>B) Océan Pacifique</button>
          <button>C) Océan Indien</button>
          <button>D) Océan Arctique</button>
        </div>
        <button>Suivant</button>
      </div>`);
    const c = detector().scanDocument();
    expect(c?.choices).toEqual(['Océan Atlantique', 'Océan Pacifique', 'Océan Indien', 'Océan Arctique']);
  });

  it('extrait les libellés de boutons radio', () => {
    html(`
      <form>
        <fieldset>
          <legend>Which planet is known as the Red Planet?</legend>
          <label><input type="radio" name="q" /> Venus</label>
          <label><input type="radio" name="q" /> Mars</label>
          <input type="radio" id="j" name="q" /><label for="j">Jupiter</label>
        </fieldset>
      </form>`);
    const c = detector().scanDocument();
    expect(c?.question).toBe('Which planet is known as the Red Planet?');
    expect(c?.choices).toEqual(['Venus', 'Mars', 'Jupiter']);
  });

  it('extrait des propositions role="option" / classes "choice"', () => {
    html(`
      <div>
        <p>¿Cuál es el río más largo de España?</p>
        <ul role="listbox">
          <li role="option">Tajo</li><li role="option">Ebro</li><li role="option">Duero</li>
        </ul>
      </div>`);
    expect(detector().scanDocument()?.choices).toEqual(['Tajo', 'Ebro', 'Duero']);
  });

  it('respecte les sélecteurs CSS personnalisés', () => {
    html(`
      <div id="q-text">Capital of Canada</div>
      <span class="opt">Toronto</span><span class="opt">Ottawa</span><span class="opt">Montréal</span>`);
    const c = detector({ questionSelector: '#q-text', choicesSelector: '.opt' }).scanDocument();
    expect(c?.question).toBe('Capital of Canada');
    expect(c?.choices).toEqual(['Toronto', 'Ottawa', 'Montréal']);
  });

  it('extractChoices renvoie [] sans propositions', () => {
    html(`<div><p id="q">Qui a écrit Les Misérables ?</p></div>`);
    expect(extractChoices(document.getElementById('q')!, { isVisible: isVisibleByStyle })).toEqual([]);
  });
});

describe('Faux positifs et éléments invisibles', () => {
  it('ignore les questions cachées', () => {
    html(`
      <div style="display:none"><p>Quelle est la capitale du Japon ?</p></div>
      <p hidden>Quelle est la capitale de la Chine ?</p>
      <p aria-hidden="true">Quelle est la capitale de l'Inde ?</p>`);
    expect(detector().scanDocument()).toBeNull();
  });

  it('ignore bandeaux cookies, liens d’aide et champs de saisie', () => {
    html(`
      <div class="cookie-banner"><p>Acceptez-vous les cookies de ce site ?</p></div>
      <a href="/aide">Besoin d'aide ?</a>
      <p>Mot de passe oublié ?</p>
      <textarea>Quelle est votre question ?</textarea>
      <nav><p>Vous avez des questions ?</p></nav>`);
    expect(detector().scanDocument()).toBeNull();
  });

  it('ignore les éléments du panneau QuickAnswer', () => {
    html(`<div id="qa"><p>Quelle est la capitale du Pérou ?</p></div>`);
    const panel = document.getElementById('qa')!;
    expect(detector({ ignore: (el: Element) => panel.contains(el) }).scanDocument()).toBeNull();
  });
});

describe('4. Nouvelle question après une ancienne', () => {
  it('détecte la nouvelle question dans les racines modifiées', () => {
    html(`<div id="game"><h2 id="q">Quel pays a remporté la Coupe du monde 2018 ?</h2><input></div>`);
    const d = detector();
    const dup = new DuplicateManager();
    const first = d.scanDocument()!;
    const h1 = dup.fingerprint(first.question, first.choices);
    expect(dup.shouldProcess(h1)).toBe(true);
    dup.markProcessed(h1);

    // Application monopage : le texte est remplacé sans rechargement.
    document.getElementById('q')!.textContent = 'Quel pays a remporté la Coupe du monde 2014 ?';
    const second = d.findBest([document.getElementById('q')!])!;
    const h2 = dup.fingerprint(second.question, second.choices);
    expect(second.question).toBe('Quel pays a remporté la Coupe du monde 2014 ?');
    expect(h2).not.toBe(h1);
    expect(dup.shouldProcess(h2)).toBe(true);
  });
});

describe('5. Élimination des doublons', () => {
  it('ignore la question courante, même normalisée différemment', () => {
    const dup = new DuplicateManager();
    const a = dup.fingerprint('Quelle est la capitale du Kenya ?', ['Nairobi', 'Mombasa']);
    const b = dup.fingerprint('  quelle est la  CAPITALE du Kenya?', ['nairobi', 'mombasa']);
    expect(a).toBe(b);
    dup.markProcessed(a);
    expect(dup.shouldProcess(b)).toBe(false);
  });

  it('ignore un retour éclair (clignotement) mais accepte un retour ultérieur', () => {
    let now = 0;
    const dup = new DuplicateManager(1500, 300, () => now);
    dup.markProcessed('aaa111');
    dup.markProcessed('bbb222');
    now = 500;
    expect(dup.shouldProcess('aaa111')).toBe(false);
    now = 5000;
    expect(dup.shouldProcess('aaa111')).toBe(true);
    expect(dup.seenInSession('aaa111')).toBe(true);
  });

  it('des propositions différentes produisent une autre empreinte', () => {
    const dup = new DuplicateManager();
    expect(dup.fingerprint('Q ?', ['a', 'b'])).not.toBe(dup.fingerprint('Q ?', ['a', 'c']));
  });
});

describe('6. Gestion des mutations DOM multiples', () => {
  it('regroupe une rafale de mutations en un seul traitement (debounce)', async () => {
    html(`<div id="root"></div>`);
    const root = document.getElementById('root')!;
    const onChange = vi.fn();
    const observer = new DomObserver({ root: document.body, onChange, debounceMs: 40 });
    observer.start();
    for (let i = 0; i < 25; i++) {
      const p = document.createElement('p');
      p.textContent = `Élément ${i}`;
      root.append(p);
    }
    root.firstElementChild!.textContent = 'modifié';
    await wait(120);
    observer.stop();
    expect(onChange).toHaveBeenCalledTimes(1);
    const roots = onChange.mock.calls[0]![0] as Element[];
    expect(roots.length).toBeGreaterThan(0);
    expect(roots.length).toBeLessThanOrEqual(25);
  });

  it('garantit un traitement même si la page mute en continu (maxWait)', async () => {
    html(`<div id="clock"></div>`);
    const clock = document.getElementById('clock')!;
    const onChange = vi.fn();
    const observer = new DomObserver({ root: document.body, onChange, debounceMs: 50, maxWaitMs: 150 });
    observer.start();
    const timer = setInterval(() => (clock.textContent = String(Date.now())), 10);
    await wait(260);
    clearInterval(timer);
    observer.stop();
    expect(onChange.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('ignore les nœuds non pertinents (script, style, panneau)', async () => {
    html(`<div id="panel"></div>`);
    const panel = document.getElementById('panel')!;
    const onChange = vi.fn();
    const observer = new DomObserver({
      root: document.body,
      onChange,
      debounceMs: 20,
      ignore: (n) => panel.contains(n),
    });
    observer.start();
    document.body.append(document.createElement('script'));
    document.body.append(document.createElement('style'));
    panel.append(document.createElement('p'));
    panel.firstElementChild!.textContent = 'interne';
    await wait(80);
    observer.stop();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('compacte les racines imbriquées', () => {
    html(`<div id="a"><div id="b"><p id="c">x</p></div></div><div id="d"></div>`);
    const $ = (id: string) => document.getElementById(id)!;
    expect(compactRoots([$('c'), $('a'), $('b'), $('d')]).map((e) => e.id)).toEqual(['a', 'd']);
  });

  it('détecte une question ajoutée dynamiquement via l’observateur', async () => {
    html(`<div id="app"><p>Chargement…</p></div>`);
    const d = detector();
    const found: string[] = [];
    const observer = new DomObserver({
      root: document.body,
      debounceMs: 20,
      onChange: (roots) => {
        const c = d.findBest(roots);
        if (c) found.push(c.question);
      },
    });
    observer.start();
    document.getElementById('app')!.innerHTML =
      '<div class="question">In which year did the Berlin Wall fall?</div><button>1987</button><button>1989</button>';
    await wait(80);
    observer.stop();
    expect(found).toEqual(['In which year did the Berlin Wall fall?']);
  });
});
