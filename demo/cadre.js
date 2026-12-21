// Le quiz est chargé depuis l'autre nom d'hôte local (localhost <-> 127.0.0.1),
// donc dans une iframe d'une AUTRE origine, comme un quiz intégré par un LMS.
// Ajouter ?meme-origine à l'URL pour tester une iframe de même origine.
(function () {
  var sameOrigin = /[?&]meme-origine\b/.test(location.search);
  var host = sameOrigin ? location.hostname : location.hostname === '127.0.0.1' ? 'localhost' : '127.0.0.1';
  var src = location.protocol + '//' + host + (location.port ? ':' + location.port : '') + '/demo/';
  document.getElementById('frame-origin').textContent = host;
  document.getElementById('quiz-frame').src = src;
})();
