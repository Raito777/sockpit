# Visualiseur Socket.IO — prototype d'observation

Un module qui observe le serveur Socket.IO d'un jeu **sans aucune ligne dans son code** (chargé au démarrage de Node), et un banc d'essai pour vérifier ce qu'il capte et ce qu'il coûte.

Le module ne lit jamais le contenu des messages : il envoie au collecteur le **nom**, la **provenance**, la **destination** et une **estimation de la taille**, par lots, toutes les 100 ms. Le format est décrit dans `src/agent/types.ts`.

```
docs/           cadrage, feuille de route, journal des mesures
src/agent/      le module (aucune dépendance, Socket.IO 4.x)
src/register.ts branchement sans code (node --import)
bench/          banc d'essai : faux serveur, bots, mini-collecteur
test/           tests du module et du branchement sans code
```

## Installation

Node 22 ou plus (Node 24 recommandé).

```bash
npm install
npm test            # 14 tests (faux Socket.IO, envoi HTTP réel, branchement sans code)
npm run build       # compile le module en JavaScript dans dist/
```

## Lancer le banc d'essai

Trois terminaux :

```bash
npm run bench:collector        # 1. reçoit les lots, port 4700
npm run bench:server           # 2. faux jeu avec le module, port 3000
npm run bench:bots             # 3. 1 000 bots, 100 rooms, 1 message/s chacun
```

Pour tester le branchement sans code, remplacez le terminal 2 par `npm run bench:server:register` (jeu en `import`) ou `npm run bench:server:register:cjs` (jeu en `require`). La configuration est dans `bench/register.env`.

Options du serveur : `-- --no-observe` (sans le module), `-- --no-size` (sans estimation de taille), `-- --no-collector` (lots préparés mais pas envoyés).

Variables utiles : `BOTS`, `ROOMS`, `RATE` (messages/s par bot) pour les bots ; `PORT`, `ROOMS`, `TICK_MS`, `VISUALIZER_URL` pour le serveur.

### Ce qu'il faut vérifier

| Question | Où regarder | Attendu |
| --- | --- | --- |
| Les 7 types d'événements arrivent-ils ? | Ctrl+C sur le collecteur : un exemple de chaque type | `connect`, `join`, `in`, `out`, `bcast`, `leave`, `disconnect` |
| La carte est-elle juste ? | `joueurs=` et `rooms=` du collecteur | 1 000 joueurs, 100 rooms |
| Les diffusions sont-elles attribuées ? | exemple `bcast` | `state` avec `from` = un joueur ; `tick` et `chat` avec `from: "server"` |
| Les livraisons d'une diffusion sont-elles bien comptées une seule fois ? | `out=` du collecteur | environ 50 `out`/s (les `pong-me` et `switched`), pas des milliers |
| Combien coûte le module ? | `npm run bench:profile` (voir plus bas) | environ 1 % d'un cœur au pic |
| Le module perd-il des événements ? | `perdus=` | 0 au régime de 1 000 bots |

Pour tester un collecteur en panne : arrêtez-le pendant que le serveur tourne. Le jeu doit continuer sans erreur, `échecs=` monte, puis `perdus=` indique combien d'événements ont été perdus au retour du collecteur.

## Mesurer le coût du module

Comparer le CPU avec et sans module est trompeur quand les bots et le collecteur tournent sur la même machine : ils se disputent les cœurs, et tout le serveur paraît plus lent. Sous Windows, la latence de boucle se mesure en plus par paliers d'environ 15,6 ms. Le plus fiable est de lire un profil CPU du serveur :

```bash
npm run bench:collector              # terminal 1
npm run bench:server:profile         # terminal 2
npm run bench:bots                   # terminal 3 ; après ~30 s, Ctrl+C dans le terminal 2
npm run bench:profile                # lit le profil enregistré dans prof/
```

Résultat de référence (1 000 bots, 100 rooms, 1 message/s, Node 22, Socket.IO 4.8.4, machine à 2 cœurs) :

| Mesure | Valeur |
| --- | --- |
| Travail propre du module | 0,8 à 0,9 % d'un cœur |
| Envoi HTTP au collecteur | 0,25 % d'un cœur |
| Écart d'occupation du serveur, sans le processus collecteur (`--no-collector`) | + 1,2 point |
| Estimation de la taille | 0,02 % : inutile de la désactiver |

## Brancher le module sur le jeu

Dans ce dossier, compilez une fois (et après chaque modification du module) : `npm run build`.

### Recommandé : sans code, au démarrage de Node

Rien à écrire dans le jeu. Node charge `dist/register.js` avant le jeu, et le module se branche tout seul sur chaque `new Server()`, que le jeu utilise `import` ou `require`. Sans `VISUALIZER_URL`, il ne fait rien.

PowerShell, depuis le dossier du jeu :

```powershell
$env:NODE_OPTIONS = "--import file:///C:/chemin/vers/sockpit/dist/register.js"
$env:VISUALIZER_URL = "http://127.0.0.1:4700/ingest"
$env:VISUALIZER_LABEL = "data.name"
npm run dev        # ou la commande habituelle du jeu
```

Au démarrage, le jeu affiche `[visualiseur] observation active → …`. Sous Windows, un chemin absolu dans `--import` doit être écrit en URL `file:///` avec des `/`. Si le paquet est installé dans le jeu (`npm install ../chemin/vers/socketio-visualizer`), `--import socketio-visualizer/register` suffit.

Les variables s'appliquent à tous les programmes Node lancés depuis ce terminal (npm, nodemon, tsx…). C'est voulu : un outil qui relance le jeu transmet le branchement. Les programmes qui n'utilisent pas Socket.IO ne sont pas touchés.

| Variable | Rôle | Défaut |
| --- | --- | --- |
| `VISUALIZER_URL` | adresse du collecteur ; absente = désactivé | — |
| `VISUALIZER_LABEL` | chemin du nom lisible d'un joueur sur le socket : `data.name`, `handshake.query.name`… | aucun nom |
| `VISUALIZER_NAMESPACES` | `*` ou liste séparée par des virgules (`/,/admin`) | `*` (tous) |
| `VISUALIZER_TOKEN` | jeton envoyé au collecteur (`Authorization: Bearer …`) | aucun |
| `VISUALIZER_ID` | identifiant de ce serveur | `machine:pid` |
| `VISUALIZER_QUIET` | `1` pour ne pas afficher le message de démarrage | — |

Avec Docker, ajoutez ces variables à l'environnement du conteneur du jeu, et rendez `dist/` accessible dans le conteneur (volume en lecture seule).

### Possible aussi : un appel dans le code

Pour un nom de joueur calculé ou un autre envoi (`transport`), installez le paquet dans le jeu et appelez le module juste après la création de `io` :

```ts
import { observe } from "socketio-visualizer";

const io = new Server(httpServer);
observe(io, {
  collectorUrl: "http://127.0.0.1:4700/ingest", // ou la variable VISUALIZER_URL
  label: (socket) => socket.data?.name,          // nom lisible du joueur, facultatif
  // namespaces: "*",                            // si le jeu utilise plusieurs namespaces
});
```

Options : `flushIntervalMs` (100), `snapshotIntervalMs` (10 000), `maxBuffer` (100 000), `size: "off"` pour ne pas estimer la taille, `headers`, `transport` pour un autre envoi. Si les deux méthodes sont présentes, l'appel dans le code l'emporte et le chargement au démarrage se met en retrait (message `déjà branché par observe() dans le jeu`) : rien n'est compté deux fois.

Dans les deux cas, lancez `npm run bench:collector` ici et jouez : le collecteur affiche les joueurs, les rooms et le débit réel du jeu.

## Comment le module observe Socket.IO

| Ce qu'on voit | Mécanisme |
| --- | --- |
| joueur → serveur (`in`) | `socket.onAny` |
| serveur → un joueur (`out`) | `socket.onAnyOutgoing`, ignoré pendant une diffusion |
| serveur → rooms (`bcast`) | enveloppe de `adapter.broadcast` et `adapter.broadcastWithAck` de l'instance ; suit le remplacement de l'adaptateur (`io.adapter(...)`) |
| entrées / sorties de room | événements `join-room` et `leave-room` de l'adaptateur (room personnelle ignorée) |
| branchement sans code | `Module._load` reconnaît les exports de socket.io ; `Server.prototype.of` signale chaque nouveau serveur, observé juste après sa construction |
| émetteur d'une diffusion | déduit de l'exclusion : `socket.to(room)` exclut l'émetteur ; sinon `server` |

Limites connues : les réponses aux accusés de réception (`callback(...)`) ne sont pas captées ; avec l'adaptateur Redis, une diffusion venue d'un autre serveur n'est vue que par celui-ci ; la taille est une estimation de la taille JSON, pas la taille exacte sur le réseau.

Pour reprendre le projet avec Claude, le contexte est dans `CLAUDE.md`.

Licence MIT.
