@echo off
rem ==========================================================
rem  QuickAnswer AI - lancement du serveur (double-clic)
rem  Laisser cette fenetre ouverte pendant l'utilisation.
rem  Pour arreter : fermer la fenetre ou Ctrl+C.
rem ==========================================================
chcp 65001 >nul
title QuickAnswer AI - serveur
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERREUR] Node.js n'est pas installe. Installez la version LTS depuis https://nodejs.org puis relancez.
  pause
  exit /b 1
)

if not exist "server\.env" (
  copy "server\.env.example" "server\.env" >nul
  echo [ACTION] Le fichier server\.env vient d'etre cree : ajoutez-y vos cles GROQ_API_KEY et/ou GEMINI_API_KEY.
  notepad "server\.env"
  echo Enregistrez le fichier, puis appuyez sur une touche pour continuer.
  pause >nul
)

if not exist "node_modules" (
  echo Installation des dependances, premiere fois uniquement...
  call npm install || goto :erreur
)

if not exist "server\dist\server.js" (
  echo Compilation du projet, premiere fois uniquement...
  call npm run build || goto :erreur
)
if not exist "extension\dist\manifest.json" (
  call npm run build -w extension || goto :erreur
)

netstat -ano | findstr /r /c:":3000 .*LISTENING" >nul
if not errorlevel 1 (
  echo [INFO] Le port 3000 est deja utilise : QuickAnswer AI tourne peut-etre deja.
  echo        Verifiez http://localhost:3000/api/v1/health dans le navigateur.
  pause
  exit /b 0
)

echo.
echo  QuickAnswer AI demarre sur http://localhost:3000
echo  Demo : http://localhost:3000/demo/   ^|  Demo iframe : http://localhost:3000/demo/cadre.html
echo  Laissez cette fenetre ouverte. Ctrl+C pour arreter.
echo.
call npm start
exit /b 0

:erreur
echo.
echo [ERREUR] L'etape precedente a echoue. Lisez le message ci-dessus.
pause
exit /b 1
