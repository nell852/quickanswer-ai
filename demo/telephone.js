// Démo « téléphone projeté » (script externe : le CSP du serveur interdit les scripts intégrés).
// Questions de la démo (bonne réponse = index `good`).
const QUESTIONS = [
  { cat: 'Géographie', q: 'Quelle est la capitale du Canada ?', a: ['Toronto', 'Vancouver', 'Ottawa', 'Montréal'], good: 2 },
  { cat: 'Sciences', q: 'Lequel de ces animaux N\u2019est PAS un mammifère ?', a: ['Dauphin', 'Chauve-souris', 'Requin', 'Baleine'], good: 2 },
  { cat: 'Drapeaux', q: 'À quel pays appartient ce drapeau ?', img: './drapeau.svg', a: ['Italie', 'France', 'Irlande', 'Belgique'], good: 1, grid: true },
  { cat: 'Calcul', q: 'Combien font 7 × 8 − 6 ?', a: ['48', '50', '52', '56'], good: 1, grid: true },
  { cat: 'Littérature', q: 'Qui a écrit « Les Misérables » ?', a: ['Émile Zola', 'Victor Hugo', 'Honoré de Balzac', 'Gustave Flaubert'], good: 1 },
];
const params = new URLSearchParams(location.search);
// ?pause=ms : durée d'affichage de chaque question (défaut 9 s).
const PAUSE = Number(params.get('pause')) || 9000;
const screenEl = document.getElementById('screen');
const timerEl = document.getElementById('timer');
const bar = document.getElementById('bar');
let index = Number(params.get('start')) || 0;
let score = 0;
let tick;

function loading(text) {
  screenEl.innerHTML = `<div class="loading">${text}</div>`;
}

function show(q) {
  screenEl.classList.add('hidden');
  setTimeout(() => {
    screenEl.innerHTML = '';
    const cat = document.createElement('div');
    cat.className = 'category';
    cat.textContent = q.cat;
    const title = document.createElement('p');
    title.className = 'question';
    title.textContent = q.q;
    screenEl.append(cat, title);
    if (q.img) {
      const img = document.createElement('img');
      img.className = 'illustration';
      img.src = q.img;
      img.alt = '';
      screenEl.append(img);
    }
    const answers = document.createElement('div');
    answers.className = q.grid ? 'answers grid' : 'answers';
    q.a.forEach((text, i) => {
      const b = document.createElement('button');
      b.className = 'answer';
      b.textContent = text;
      b.addEventListener('click', () => reveal(q, i));
      answers.append(b);
    });
    screenEl.append(answers);
    screenEl.classList.remove('hidden');
    // Instant d'affichage (mesure de latence des tests).
    window.__qaShown = { question: q.q, at: Date.now() };
    startTimer();
  }, 250);
}

function startTimer() {
  let left = 8;
  timerEl.textContent = left;
  bar.style.width = '100%';
  clearInterval(tick);
  tick = setInterval(() => {
    left = Math.max(0, left - 1);
    timerEl.textContent = left;
    bar.style.width = `${(left / 8) * 100}%`;
  }, 1000);
}

function reveal(q, chosen) {
  const buttons = screenEl.querySelectorAll('.answer');
  buttons[q.good]?.classList.add('good');
  if (chosen !== q.good) buttons[chosen]?.classList.add('bad');
  else document.getElementById('score').textContent = String((score += 100));
}

function next() {
  if (index >= QUESTIONS.length) {
    clearInterval(tick);
    loading(`🏆 Partie terminée !<br/>Score : ${score} pts`);
    return;
  }
  show(QUESTIONS[index++]);
  setTimeout(() => {
    loading('Question suivante…');
    setTimeout(next, 1200);
  }, PAUSE);
}

loading('Prêt ? La partie commence…');
setTimeout(next, Number(params.get('delay')) || 1500);
