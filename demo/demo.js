/* Quiz de démonstration : rendu dynamique, sans rechargement (comme une SPA). */
(function () {
  'use strict';

  var QUESTIONS = [
    { q: "Quelle est la capitale de l'Australie ?", choices: ['Sydney', 'Melbourne', 'Canberra', 'Perth'], good: 2 },
    // Sans point d'interrogation, reconnue grâce au contexte (propositions).
    { q: 'Quel élément chimique a pour symbole « O »', choices: ['Or', 'Oxygène', 'Osmium'], good: 1 },
    // Question ouverte, en anglais.
    { q: 'Who wrote the novel "Nineteen Eighty-Four"?', choices: [], good: null, expected: 'George Orwell' },
    { q: 'Combien de joueurs composent une équipe de football sur le terrain ?', choices: ['9', '10', '11', '12'], good: 2 },
    // Texte à trous.
    { q: 'Complétez : La Joconde a été peinte par ____', choices: [], good: null, expected: 'Léonard de Vinci' },
    { q: "En quelle année l'homme a-t-il marché sur la Lune pour la première fois ?", choices: ['1965', '1969', '1972'], good: 1 },
    // Contexte : la réponse dépend du code affiché au-dessus de la question.
    {
      intro: 'On considère le programme Python suivant :',
      code: 'x = [1, 2, 3]\nprint(len(x) * 2)',
      q: 'Qu’affiche ce programme ?',
      choices: ['3', '6', '9', '[1, 2, 3, 1, 2, 3]'],
      good: 1,
    },
    // Plusieurs bonnes réponses (cases à cocher).
    { q: 'Lesquels de ces nombres sont premiers ?', choices: ['2', '4', '7', '9'], good: [0, 2], multiple: true },
    // Question avec image (lue par l'IA multimodale).
    { q: 'À quel pays appartient ce drapeau ?', image: 'drapeau.svg', choices: ['Italie', 'France', 'Belgique', 'Irlande'], good: 1 },
  ];

  // ?q=8 : ouvre directement la 8e question (pratique pour les tests).
  var start = parseInt(new URLSearchParams(location.search).get('q') || '1', 10);
  var index = start >= 1 && start <= QUESTIONS.length ? start - 1 : 0;
  var TRANSITION = new URLSearchParams(location.search).has('transition');
  var score = 0;
  var answered = false;
  var autoTimer = null;

  var $ = function (id) { return document.getElementById(id); };

  function render() {
    var item = QUESTIONS[index];
    answered = false;
    $('progress-label').textContent = 'Question ' + (index + 1) + ' / ' + QUESTIONS.length;
    $('bar').style.width = ((index + 1) / QUESTIONS.length) * 100 + '%';
    $('feedback').textContent = '';
    $('total').textContent = String(QUESTIONS.length);

    // Simule un framework : le bloc est entièrement remplacé.
    var zone = $('question-zone');
    zone.innerHTML = '';
    if (item.intro) {
      var intro = document.createElement('p');
      intro.className = 'statement';
      intro.textContent = item.intro;
      zone.appendChild(intro);
    }
    if (item.code) {
      var pre = document.createElement('pre');
      pre.className = 'code';
      pre.textContent = item.code;
      zone.appendChild(pre);
    }
    if (item.image) {
      var img = document.createElement('img');
      img.className = 'illustration';
      img.src = item.image;
      img.alt = 'Image de la question';
      img.width = 240;
      img.height = 160;
      zone.appendChild(img);
    }
    var h2 = document.createElement('h2');
    h2.className = 'question-text';
    h2.textContent = item.q;
    zone.appendChild(h2);

    var answers = $('answers');
    answers.innerHTML = '';
    if (item.multiple) {
      var hint = document.createElement('p');
      hint.className = 'hint';
      hint.textContent = 'Plusieurs réponses possibles';
      answers.appendChild(hint);
      item.choices.forEach(function (choice) {
        var label = document.createElement('label');
        label.className = 'check';
        var box = document.createElement('input');
        box.type = 'checkbox';
        label.appendChild(box);
        label.appendChild(document.createTextNode(' ' + choice));
        answers.appendChild(label);
      });
      var validate = document.createElement('button');
      validate.className = 'validate';
      validate.textContent = 'Valider';
      validate.addEventListener('click', function () {
        if (answered) return;
        answered = true;
        var picked = [];
        answers.querySelectorAll('input[type=checkbox]').forEach(function (b, i) { if (b.checked) picked.push(i); });
        var ok = picked.join(',') === item.good.join(',');
        if (ok) score++;
        $('score').textContent = String(score);
        $('feedback').textContent = ok
          ? 'Bonne réponse !'
          : 'Raté : ' + item.good.map(function (i) { return item.choices[i]; }).join(' et ');
      });
      answers.appendChild(validate);
    } else if (item.choices.length) {
      item.choices.forEach(function (choice, i) {
        var b = document.createElement('button');
        b.textContent = String.fromCharCode(65 + i) + ') ' + choice;
        b.addEventListener('click', function () { choose(i, b); });
        answers.appendChild(b);
      });
    } else {
      var input = document.createElement('input');
      input.placeholder = 'Votre réponse…';
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          var ok = input.value.trim().toLowerCase() === item.expected.toLowerCase();
          if (ok && !answered) score++;
          answered = true;
          $('score').textContent = String(score);
          $('feedback').textContent = ok ? 'Bonne réponse !' : 'La réponse était : ' + item.expected;
        }
      });
      answers.appendChild(input);
    }
  }

  function choose(i, button) {
    if (answered) return;
    answered = true;
    var item = QUESTIONS[index];
    var ok = i === item.good;
    if (ok) score++;
    button.className = ok ? 'good' : 'bad';
    $('score').textContent = String(score);
    $('feedback').textContent = ok ? 'Bonne réponse !' : 'Raté : ' + item.choices[item.good];
  }

  function next() {
    index = (index + 1) % QUESTIONS.length;
    if (index === 0) score = 0;
    $('score').textContent = String(score);
    if (TRANSITION) {
      // ?transition=1 : l'ancienne question reste affichée et s'efface pendant
      // que la nouvelle apparaît (comme beaucoup de quiz animés).
      var game = $('game');
      var ghost = game.cloneNode(true);
      ghost.removeAttribute('id');
      ghost.querySelectorAll('[id]').forEach(function (el) { el.removeAttribute('id'); });
      ghost.className = 'card ghost';
      game.parentNode.insertBefore(ghost, game);
      var step = 0;
      var fade = setInterval(function () {
        step++;
        ghost.style.opacity = String(1 - step / 10);
        ghost.setAttribute('data-step', String(step));
        if (step >= 10) { clearInterval(fade); ghost.remove(); }
      }, 100);
      render();
      return;
    }
    // Petit délai de "chargement" comme sur un vrai site.
    $('question-zone').innerHTML = '<p class="loading">Chargement…</p>';
    $('answers').innerHTML = '';
    setTimeout(render, 250);
  }

  $('next').addEventListener('click', next);
  $('auto').addEventListener('change', function (e) {
    clearInterval(autoTimer);
    if (e.target.checked) autoTimer = setInterval(next, 8000);
  });
  $('cookie-ok').addEventListener('click', function () { $('cookie').remove(); });

  // Première question chargée de façon asynchrone.
  setTimeout(render, 400);
})();
