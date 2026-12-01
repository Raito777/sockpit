# Sockpit — the flight recorder for your WebSocket and Socket.IO traffic

Sockpit enregistre le trafic d'un serveur Socket.IO pour le revoir : chaque message, d'où il vient, à qui il est livré, ce qui l'a déclenché, et les 30 secondes qui précèdent une erreur. Un module (`@sockpit/agent`) observe le serveur **sans aucune ligne dans son code** (chargé au démarrage de Node) ; un collecteur auto-hébergé (image Docker `sockpit/sockpit`) garde les enregistrements, les rejoue dans une page et répond aux questions d'un agent IA (serveur MCP).

## Démarrage rapide

```bash
# 1. Le collecteur et la page : http://localhost:4700
docker run -d --name sockpit -p 127.0.0.1:4700:4700 -v sockpit-data:/data sockpit/sockpit

# 2. Le module, dans le projet du serveur Socket.IO (Node 22 ou plus)
npm install @sockpit/agent
SOCKPIT_URL=http://127.0.0.1:4700/ingest NODE_OPTIONS="--import @sockpit/agent/register" npm start
```

Le serveur affiche `[sockpit] observation active → …` ; la page montre le trafic en direct. Pour brancher une IA : `claude mcp add --transport http sockpit http://127.0.0.1:4700/mcp` (en local, voir « Faire analyser un enregistrement par une IA » pour Docker).

Le module ne lit jamais le contenu des messages : il envoie au collecteur le **nom**, la **provenance**, la **destination** et une **estimation de la taille**. Joueurs anonymes, noms des groupes (rooms) anonymisés par défaut. Le format (v1, figé le 30 novembre 2026) est décrit dans `packages/protocol/src/index.ts`.

Trois régimes :

- **Veille** (personne ne regarde) : un lot par seconde avec des compteurs (joueurs, groupes, messages et octets par type). Le détail des **30 dernières secondes** reste en mémoire, sans être envoyé.
- **Détail** (un administrateur regarde : le collecteur répond `{"detail":true}`) : chaque événement, par lots toutes les 100 ms, avec le **lien cause → effet** (chaque envoi porte l'`id` du message entrant qui l'a déclenché).
- **Enregistrement sur déclenchement** (erreur du jeu, `trigger()`, anomalie, bouton) : les 30 dernières secondes partent tout de suite, puis le détail pendant 30 s.

```
packages/protocol/    format v1 décrit avec TypeBox : types TypeScript et schéma JSON (le contrat)
packages/agent/       le module @sockpit/agent (aucune dépendance à l'exécution, Socket.IO 4.x),
                      branchement sans code (src/register.ts), tests
packages/web/         la page (Vue 3) : frise uPlot, console virtualisée, détail, carte Canvas 2D ;
                      alimentée par un faux jeu à l'étape 4
packages/collector/   le collecteur (Fastify) : reçoit les lots, garde les 5 dernières minutes, les envoie
                      à la page par WebSocket et sert la page
bench/                banc d'essai : faux serveur, bots, mini-collecteur, fausse page
Dockerfile            image unique sockpit/sockpit (collecteur + page)
```

## Installation

Node 22 ou plus (Node 24 recommandé).

```bash
npm install         # dépôt à espaces de travail npm : installe les quatre paquets
npm test            # 137 tests : format (4), module (44), collecteur (35, dont un de bout en bout, MCP et accès), page (54, Vitest)
npm run build       # compile le format, le module (packages/agent/dist/), le collecteur et la page
npm start           # compile puis lance le collecteur : http://localhost:4700 (la page, sur les vraies données)
npm run dev         # la page en développement (Vite) : http://localhost:5173
```

## Le collecteur et la page

```bash
npm start                      # compile, puis collecteur + page sur http://localhost:4700
npm run collector              # le collecteur sans compiler (tsx), pendant le développement
```

Côté jeu : `SOCKPIT_URL=http://127.0.0.1:4700/ingest` (voir « Brancher le module sur le jeu »). Dès qu'une page est ouverte, le collecteur répond `{"detail":true}` au module, qui envoie alors chaque événement ; page fermée, il revient en veille. La page reçoit les 30 dernières secondes à l'ouverture, puis les lots en direct (regroupés toutes les 100 ms). Le bouton « Déclencher un enregistrement » est transmis au module. Le collecteur garde les **5 dernières minutes** en mémoire (boîte noire).

### Sessions enregistrées et relecture

Le collecteur enregistre des **sessions** dans un fichier SQLite (`node:sqlite`) :

| Comment | Ce qui est gardé |
| --- | --- |
| Bouton « Figer les 5 dernières minutes » | la boîte noire du collecteur |
| Bouton « ● Enregistrer », puis « ■ Arrêter » | de maintenant jusqu'à l'arrêt (10 minutes au plus) |
| Automatique, à chaque déclenchement du module (erreur du jeu, `sockpit.trigger()`, anomalie, bouton « Déclencher ») | 30 s avant et 30 s après ; un déclenchement pendant ce temps prolonge la même session |

Dans la page, la liste « Sessions enregistrées » ouvre une session : la frise couvre toute la session, et **▶ Lire** la rejoue au curseur, au ralenti ou en accéléré (× 0,25 à × 4), avec la console, la carte et le détail. La lecture marche aussi sur le direct mis en pause (elle rejoint le direct à la fin). Les sessions sont gardées 30 jours, 10 au plus (les plus anciennes partent à la fin de chaque nouvelle session). Taille : environ 24 Mo par minute avec 1 000 joueurs (événements rangés et leurs index ; les lots bruts du module ne sont pas gardés). La page affiche le poids de chaque session (estimé : la place utilisée du fichier répartie au prorata des événements), celui de l'enregistrement en cours, et la taille du fichier (place libérée par les sessions supprimées comprise : elle est réutilisée, le fichier ne rétrécit pas).

API : `GET /api/sessions` (avec `bytes`, poids estimé de chaque session), `GET /api/storage` (taille du fichier et place libre), `GET /api/sessions/:id` (lots au format v1, reconstitués à partir des événements rangés), `GET /api/sessions/:id/summary` (résumé ; `?format=md` en Markdown), `GET /api/sessions/:id/export` (fichier SQLite de la session), `POST /api/sessions/freeze?name=…&seconds=…`, `POST /api/sessions/record?name=…`, `POST /api/sessions/:id/stop`, `DELETE /api/sessions/:id`.

### Faire analyser un enregistrement par une IA

Trois façons, de la plus simple à la plus intégrée :

1. **Donner le fichier** `data/sockpit.db` tel quel. Il se décrit lui-même : table `sockpit_readme` (notions, limites, exemples de requêtes), `sockpit_columns` (sens de chaque colonne), vue `last_session` (la plus récente). Les événements y sont rangés une ligne par événement (`events`), avec les appartenances aux groupes au fil du temps (`memberships`), les joueurs (`clients`), les destinataires reconstitués (vue `deliveries`) et un résumé par session (`sessions.summary`). Demander simplement « analyse le dernier enregistrement » suffit.
2. **Exporter une session** : bouton « Exporter pour une IA » de la page (ou `GET /api/sessions/:id/export`) : un fichier avec cette seule session, sa description et son résumé. « Copier le résumé » donne le résumé en Markdown, à coller dans une conversation.
3. **Brancher l'IA sur Sockpit** (serveur MCP sur `/mcp`, même port) :

   ```bash
   claude mcp add --transport http sockpit http://127.0.0.1:4700/mcp
   ```

   Outils en lecture : `list_sessions`, `session_summary`, `query_events` (filtres et pages), `trace` (cause et effets d'un message), `why_not_received` (pourquoi un joueur n'a pas reçu un message à un moment donné), `client_info`, `bandwidth`, `compare_sessions` ; ressource `sockpit://readme`. Requêtes prédéfinies seulement, jamais de SQL libre. Avec `SOCKPIT_MCP_WRITE=1`, l'IA peut aussi lancer un enregistrement (`start_recording`, `stop_recording`, `freeze`) ou un déclenchement (`trigger`) : 2 minutes au plus par enregistrement, 20 enregistrements et 10 déclenchements par heure, un seul enregistrement à la fois, aucune action sur le jeu. Les sessions lancées par une IA sont marquées « (IA) » dans la page.

Sans jeton (`SOCKPIT_MCP_TOKEN`), `/mcp` n'accepte que les noms d'hôte locaux (une page web ne peut pas l'atteindre) ; si le collecteur écoute ailleurs qu'en local (`HOST`, image Docker), `/mcp` reste coupé tant qu'aucun jeton n'est défini (`claude mcp add … --header "Authorization: Bearer <jeton>"`).

| Variable du collecteur | Rôle | Défaut |
| --- | --- | --- |
| `PORT` | port | `4700` |
| `HOST` | adresse d'écoute | `127.0.0.1` (`0.0.0.0` dans l'image) |
| `SOCKPIT_PASSWORD` | mot de passe de la page ; sans lui, la page et son API ne répondent qu'à `localhost` | aucun |
| `SOCKPIT_HOSTS` | noms d'hôte acceptés sans mot de passe, en plus de `localhost` (séparés par des virgules) | — |
| `SOCKPIT_TRUST_PROXY` | `1` derrière un proxy inverse en HTTPS (cookie `Secure`, adresse réelle des clients) | — |
| `SOCKPIT_TOKEN` | jeton exigé du module (`Authorization: Bearer …`, même valeur que `SOCKPIT_TOKEN` côté jeu) | aucun |
| `SOCKPIT_BLACKBOX_MS` | durée gardée en mémoire | `300000` (5 min) |
| `SOCKPIT_WEB_ROOT` | dossier de la page compilée | `packages/web/dist` |
| `SOCKPIT_DATA` | fichier SQLite des sessions | `data/sockpit.db` (`/data/sockpit.db` dans l'image) |
| `SOCKPIT_RETENTION_DAYS` | conservation des sessions | `30` |
| `SOCKPIT_MAX_SESSIONS` | nombre de sessions gardées | `10` |
| `SOCKPIT_MCP` | `off` : pas de serveur MCP | actif |
| `SOCKPIT_MCP_TOKEN` | jeton exigé par `/mcp` ; obligatoire si `HOST` n'est pas local | aucun |
| `SOCKPIT_MCP_HOSTS` | noms d'hôte acceptés sans jeton, en plus des noms locaux | — |
| `SOCKPIT_MCP_WRITE` | `1` : outils qui enregistrent ou déclenchent | lecture seule |

Avec Docker (une seule image, collecteur + page) :

```bash
docker run --rm -p 127.0.0.1:4700:4700 -v sockpit-data:/data sockpit/sockpit   # image publiée
docker build -t sockpit/sockpit .                                                 # ou depuis les sources
bash scripts/docker-smoke.sh sockpit/sockpit                                      # essai rapide de l'image
```

Dans l'image, le serveur MCP est coupé tant que `SOCKPIT_MCP_TOKEN` n'est pas défini (le collecteur y écoute sur `0.0.0.0`) : `-e SOCKPIT_MCP_TOKEN=…`, puis `claude mcp add --transport http sockpit http://127.0.0.1:4700/mcp --header "Authorization: Bearer …"`.

### Accès à la page

| Situation | Réglage |
| --- | --- |
| Sur son poste, ou image publiée sur `127.0.0.1` | rien : sans mot de passe, la page et son API ne répondent qu'aux noms `localhost`, `127.0.0.1`, `[::1]` (une page ouverte par l'adresse réseau de la machine, ou un site qui se fait passer pour `localhost`, est refusée) |
| Sur un serveur | `SOCKPIT_PASSWORD=…` : écran de connexion, cookie de session de 7 jours (`HttpOnly`, `SameSite=Strict`), 5 essais par quart d'heure et par adresse. Mettre le collecteur derrière un proxy inverse en HTTPS (Caddy, nginx, Traefik) avec `SOCKPIT_TRUST_PROXY=1` |
| Le jeu dans un autre conteneur ou sur une autre machine | `SOCKPIT_TOKEN` des deux côtés : sans lui, toute machine qui atteint le collecteur peut lui envoyer des lots |

Toute requête de la page venue d'une autre origine est refusée (un autre site ne peut ni appeler l'API ni ouvrir le direct). `/ingest` (jeton du module) et `/mcp` (jeton des IA) ont leurs propres protections. Les connexions sont gardées en mémoire : redémarrer le collecteur déconnecte.

## La page

```bash
npm run dev         # http://localhost:5173
```

En développement, Vite relaie `/api` et `/live` vers le collecteur (port 4700) : s'il tourne, la page affiche les vraies données (étiquette verte « collecteur ») ; sinon, un faux jeu (20 joueurs et 4 groupes, ou 1 000 joueurs et 100 groupes) produit des lots au format v1 toutes les 100 ms. La **frise** (messages reçus, envoyés, diffusés et livraisons par seconde) pilote le reste : en direct, le curseur suit la fin ; un clic sur la frise ou sur un message met en pause à cet instant. La **console** liste les messages (filtres par type, client, groupe, nom) et suit le curseur ; un clic ouvre le **détail** (émetteur, groupes, destinataires, cause et effets, écriture retardée). La **carte** montre le serveur au centre, les groupes en grappes (avec leur nombre de membres) et les joueurs en points. Un joueur de plusieurs groupes est cerclé et relié en pointillés à ses autres grappes (ou placé entre elles si ses groupes ont des tailles comparables) : deux joueurs qui partagent un groupe y sont reliés, et les grappes qui partagent des membres sont voisines. Deux sortes de groupes ne sont pas dessinées en grappes, reconnues à leur seule taille : une **room privée** (un seul membre, qui est aussi dans un autre groupe : la « boîte aux lettres » d'un joueur) est rattachée au joueur, et un message qui lui est envoyé va droit à lui comme un envoi direct ; un **groupe de fond** (au moins 80 % des joueurs, à partir de 5 : un salon commun) devient un anneau autour de la carte, et ses diffusions partent vers un échantillon de 8 destinataires qui change à chaque message. Les joueurs sans grappe sont répartis autour du serveur. Chaque message est une **particule** : joueur → serveur (reçu), serveur → joueur (envoi direct), serveur → grappe → chaque destinataire (diffusion) ; anneaux pour les connexions, départs, écritures retardées et déclenchements. Au-delà d'environ 2 500 livraisons en vol, les particules sont regroupées par grappe et par tranche de 150 ms. La carte **suit le curseur** : en pause, elle montre qui était dans quel groupe à cet instant ; pendant la lecture d'une session, elle est rejouée, au ralenti ou en accéléré. Survol d'une grappe ou d'un joueur : ses membres et ses groupes ; clic sur un joueur ou une grappe : filtre la console. `?fake` dans l'adresse force le faux jeu. Le faux jeu a trois scénarios : 20 joueurs (4 groupes + 2 équipes), 1 000 joueurs (100 groupes + 15 équipes), et 50 joueurs dans un salon commun avec une room privée chacun.

## Lancer le banc d'essai

Trois terminaux :

```bash
npm run bench:collector        # 1. reçoit les lots, port 4700
npm run bench:server           # 2. faux jeu avec le module, port 3000
npm run bench:bots             # 3. 1 000 bots, 100 rooms, 1 message/s chacun
```

Pour tester le branchement sans code, remplacez le terminal 2 par `npm run bench:server:register` (jeu en `import`) ou `npm run bench:server:register:cjs` (jeu en `require`). La configuration est dans `bench/register.env`.

Options du serveur : `-- --no-observe` (sans le module), `-- --no-size` (sans estimation de taille), `-- --no-collector` (lots préparés mais pas envoyés). `TEAMS=3` : un joueur sur trois rejoint aussi une équipe (room partagée par des joueurs de rooms différentes), pour voir les groupes communs sur la carte.

Variables utiles : `BOTS`, `ROOMS`, `RATE` (messages/s par bot) pour les bots ; `PORT`, `ROOMS`, `TICK_MS`, `SOCKPIT_URL` pour le serveur, et pour mesurer une fonction : `MODE=detail` (détail sans attendre le collecteur), `RECENT=0` (sans tampon de 30 s), `CAUSE=0` (sans lien cause → effet), `GROUPS=clear` (noms de rooms en clair), `WIRE=0` (sans surveillance de l'écriture sur le réseau), `BUDGET=0` (sans plafond de coût), `MAX_CPU=0.01` (plafond à 1 %, pour le voir agir).

Le mini-collecteur simule un administrateur : `ADMIN=0 npm run bench:collector` démarre sans (le module reste en veille) ; pendant la mesure, `POST /admin?on=1` ou `on=0` le fait arriver ou partir, et `POST /trigger?reason=…` déclenche un enregistrement.

Sous Linux, sans `tsx`, `bash bench/run.sh 45` compile dans `out/`, lance les trois programmes, puis lit le profil CPU. Exemple : `ADMIN=0 TRIGGER_AT=35 bash bench/run.sh 45` (veille, déclenchement à 35 s).

### Ce qu'il faut vérifier

| Question | Où regarder | Attendu |
| --- | --- | --- |
| Les 7 types d'événements arrivent-ils ? | Ctrl+C sur le collecteur : un exemple de chaque type | `connect`, `join`, `in`, `out`, `bcast`, `leave`, `disconnect` (et `trigger` après un déclenchement) |
| La carte est-elle juste ? | `joueurs=` et `groupes=` du collecteur | 1 000 joueurs, 100 groupes |
| Le lien cause → effet est-il juste ? | Ctrl+C sur le collecteur : part des envois qui portent leur cause | `state`, `chat`, `pong-me`, `switched` : 100 % ; `tick` : 0 % (avec `MAX_CPU=1`, sinon le plafond peut couper la cause) |
| Les diffusions sont-elles attribuées ? | exemple `bcast` | `state` avec `from` = un joueur ; `tick` et `chat` avec `from: "server"` |
| Les livraisons d'une diffusion sont-elles bien comptées une seule fois ? | `out=` du collecteur | environ 50 `out`/s (les `pong-me` et `switched`), pas des milliers |
| Combien coûte le module ? | `npm run bench:profile` (voir plus bas), et `coût module estimé=` du collecteur | 2 à 4 % d'un cœur en détail selon la machine ; au-delà de 3 %, le module coupe le lien cause → effet puis l'écriture sur le réseau (`coupé=…`) |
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

Résultats (1 000 bots, 100 rooms, 1 message/s, Node 22, Socket.IO 4.8.4, machine à 2 cœurs ; à ±0,2 point près d'une mesure à l'autre) :

| Mesure | Valeur |
| --- | --- |
| Veille, module complet (tampon de 30 s, cause, groupes anonymisés, écrit sur le réseau) | 1,84 % d'un cœur (1,56 % sans écrit sur le réseau) : le tampon oblige à fabriquer tout le détail même quand personne ne regarde |
| Veille avant cause et écrit sur le réseau | 0,93 % avec le tampon, 0,76 % sans |
| Détail, tout compris (cause → effet, groupes anonymisés, écrit sur le réseau) | 1,87 % d'un cœur, dont ~0,3 pour l'envoi HTTP |
| Écrit sur le réseau | ~0,4 point (`WIRE=0` pour comparer) |
| Lien cause → effet | négligeable au banc (à vérifier sur un jeu très asynchrone sous Node 22) |
| Anonymisation des groupes | ~0,1 point |
| Tampon de 30 s en mémoire | ~12 Mo de tas pour 63 000 événements |
| Estimation de la taille | 0,02 % : inutile de la désactiver |

Plafond fixé : 3 % d'un cœur au pic en mode détail.

## Brancher le module sur le jeu

Avec le paquet publié : `npm install @sockpit/agent`, puis `--import @sockpit/agent/register` (voir « Démarrage rapide »). Depuis les sources, dans ce dossier, compilez une fois (et après chaque modification du module) : `npm run build` (ou `npm run build -w @sockpit/agent` pour le module seul).

### Recommandé : sans code, au démarrage de Node

Rien à écrire dans le jeu. Node charge `packages/agent/dist/register.js` avant le jeu, et le module se branche tout seul sur chaque `new Server()`, que le jeu utilise `import` ou `require`. Sans `SOCKPIT_URL`, il ne fait rien.

PowerShell, depuis le dossier du jeu :

```powershell
$env:NODE_OPTIONS = "--import file:///C:/chemin/vers/sockpit/packages/agent/dist/register.js"
$env:SOCKPIT_URL = "http://127.0.0.1:4700/ingest"
$env:SOCKPIT_LABEL = "data.name"
$env:SOCKPIT_GROUP_NAMES = "clear"   # facultatif : noms des rooms en clair
npm run dev        # ou la commande habituelle du jeu
```

Au démarrage, le jeu affiche `[sockpit] observation active → …`. Sous Windows, un chemin absolu dans `--import` doit être écrit en URL `file:///` avec des `/`. Si le paquet est installé dans le jeu (`npm install ../chemin/vers/sockpit/packages/agent`), `--import @sockpit/agent/register` suffit.

Les variables s'appliquent à tous les programmes Node lancés depuis ce terminal (npm, nodemon, tsx…). C'est voulu : un outil qui relance le jeu transmet le branchement. Les programmes qui n'utilisent pas Socket.IO ne sont pas touchés.

| Variable | Rôle | Défaut |
| --- | --- | --- |
| `SOCKPIT_URL` | adresse du collecteur ; absente = désactivé | — |
| `SOCKPIT_LABEL` | chemin du nom lisible d'un joueur sur le socket : `data.name`, `handshake.query.name`… | aucun nom (joueurs anonymes) |
| `SOCKPIT_GROUP_NAMES` | `clear` pour envoyer les noms des rooms en clair | anonymisés |
| `SOCKPIT_NAMESPACES` | `*` ou liste séparée par des virgules (`/,/admin`) | `*` (tous) |
| `SOCKPIT_MODE` | `detail` pour envoyer le détail sans attendre que le collecteur le demande | `auto` (veille) |
| `SOCKPIT_TOKEN` | jeton envoyé au collecteur (`Authorization: Bearer …`) | aucun |
| `SOCKPIT_ID` | identifiant de ce serveur | `machine:pid` |
| `SOCKPIT_QUIET` | `1` pour ne pas afficher le message de démarrage | — |
| `SOCKPIT_MAX_CPU` | plafond de coût du module, en % d'un cœur ; `off` pour aucun plafond | `3` |

Les anciennes variables `VISUALIZER_*` ne sont plus lues (renommage du 30 novembre 2026).

Avec Docker, ajoutez ces variables à l'environnement du conteneur du jeu, et rendez `packages/agent/dist/` accessible dans le conteneur (volume en lecture seule).

### Possible aussi : un appel dans le code

Pour un nom de joueur calculé ou un autre envoi (`transport`), installez le paquet dans le jeu et appelez le module juste après la création de `io` :

```ts
import { observe } from "@sockpit/agent";

const io = new Server(httpServer);
observe(io, {
  collectorUrl: "http://127.0.0.1:4700/ingest", // ou la variable SOCKPIT_URL
  label: (socket) => socket.data?.name,          // nom lisible du joueur, facultatif
  // namespaces: "*",                            // si le jeu utilise plusieurs namespaces
});
```

Options : `mode` (`"auto"` ou `"detail"`), `groupNames` (`"anonymous"` ou `"clear"`), `recent` (`{ ms: 30 000, maxBytes: 16 Mo }` ou `false`), `recordMs` (30 000), `cause` (true), `wire` (`{ slowMs: 50 }` ou `false`), `triggers` (`errors`, `maxMessageBytes` 512 Kio, `disconnectBurst`), `flushIntervalMs` (100), `countersIntervalMs` (1 000), `maxTypes` (200), `snapshotIntervalMs` (10 000), `minSnapshotIntervalMs` (1 000), `maxBuffer` (100 000), `size: "off"` pour ne pas estimer la taille, `headers`, `transport` pour un autre envoi. Si les deux méthodes sont présentes, l'appel dans le code l'emporte et le chargement au démarrage se met en retrait (message `déjà branché par observe() dans le jeu`) : rien n'est compté deux fois.

Dans les deux cas, lancez `npm run bench:collector` ici et jouez : le collecteur affiche les joueurs, les groupes et le débit réel du jeu.

### Déclencher un enregistrement depuis le jeu

Une erreur non captée ou une promesse rejetée non gérée déclenche d'elle-même l'envoi des 30 dernières secondes. Le module n'écoute que `uncaughtExceptionMonitor` : le jeu s'arrête exactement comme sans lui (même code de sortie, même message), au plus 2 s plus tard, le temps d'envoyer le tampon.

Pour déclencher à la main, sans dépendre du module (sans effet s'il n'est pas chargé) :

```js
process.emit("sockpit:trigger", "score incohérent dans la partie 42");
```

ou, si le paquet est installé : `import { trigger } from "@sockpit/agent"; trigger("raison");`.

Le module déclenche aussi seul sur un message de plus de 512 Kio estimés et sur une rafale de déconnexions anormales (au moins 20 en 5 s et 10 % des joueurs).

## Comment le module observe Socket.IO

| Ce qu'on voit | Mécanisme |
| --- | --- |
| joueur → serveur (`in`) | `socket.onAny` |
| lien cause → effet | `socket.dispatch()` (appelée après les écouteurs `onAny`, elle lance les gestionnaires du jeu) exécutée dans `AsyncLocalStorage.run(id)` |
| erreurs du jeu | `process.on("uncaughtExceptionMonitor")` seulement ; une promesse rejetée non gérée y arrive avec l'origine `unhandledRejection` |
| écrit sur le réseau (prototype) | par connexion engine.io : `packetCreate` (mise en file), `flush` (passage au transport), `drain` du transport (rappel de `ws.send`) ; événement `wire` après 50 ms d'attente, `unsent` à la déconnexion |
| serveur → un joueur (`out`) | `socket.onAnyOutgoing`, ignoré pendant une diffusion |
| serveur → rooms (`bcast`) | enveloppe de `adapter.broadcast` et `adapter.broadcastWithAck` de l'instance ; suit le remplacement de l'adaptateur (`io.adapter(...)`) |
| entrées / sorties de groupe | événements `join-room` et `leave-room` de l'adaptateur (room personnelle ignorée) |
| branchement sans code | `Module._load` reconnaît les exports de socket.io ; `Server.prototype.of` signale chaque nouveau serveur, observé juste après sa construction |
| émetteur d'une diffusion | déduit de l'exclusion : `socket.to(room)` exclut l'émetteur ; sinon `server` |

Limites connues : les réponses aux accusés de réception (`callback(...)`) ne sont pas captées ; une promesse rejetée que le jeu gère lui-même (écouteur `unhandledRejection`) ne déclenche rien ; les erreurs de socket ne sont pas écoutées (le faire changerait le comportement de Socket.IO) ; avec l'adaptateur Redis, une diffusion venue d'un autre serveur n'est vue que par celui-ci ; la taille est une estimation de la taille JSON, pas la taille exacte sur le réseau.

Licence MIT.
