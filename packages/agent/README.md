# @sockpit/agent

**Sockpit — the flight recorder for your WebSocket and Socket.IO traffic.**

Module d'observation de [Sockpit](https://github.com/sockpit/sockpit) pour un serveur Socket.IO 4. Il se branche **sans aucune ligne dans le jeu** (chargé au démarrage de Node), n'a **aucune dépendance** et ne lit **jamais le contenu des messages** : seulement leur nom, leur provenance, leur destination et une estimation de leur taille. Joueurs anonymes, noms des rooms anonymisés par défaut.

Il envoie ce qu'il voit au collecteur Sockpit (image Docker `sockpit/sockpit`), qui enregistre et rejoue le trafic, garde les 30 secondes qui précèdent une erreur, et répond aux questions d'un agent IA (serveur MCP).

Node 22 ou plus.

## Installation

```bash
npm install @sockpit/agent
```

Lancer le collecteur (la page sur http://localhost:4700) :

```bash
docker run --rm -p 127.0.0.1:4700:4700 -v sockpit-data:/data sockpit/sockpit
```

## Brancher sans code (recommandé)

```bash
SOCKPIT_URL=http://127.0.0.1:4700/ingest \
NODE_OPTIONS="--import @sockpit/agent/register" \
npm start            # la commande habituelle du serveur
```

PowerShell :

```powershell
$env:SOCKPIT_URL = "http://127.0.0.1:4700/ingest"
$env:NODE_OPTIONS = "--import @sockpit/agent/register"
npm start
```

Le module se branche sur chaque `new Server()` de Socket.IO, que le serveur utilise `import` ou `require`. Sans `SOCKPIT_URL`, il ne fait rien. Au démarrage, le serveur affiche `[sockpit] observation active → …`.

## Ou dans le code

```ts
import { Server } from "socket.io";
import { observe, trigger } from "@sockpit/agent";

const io = new Server(3000);
observe(io, { collectorUrl: "http://127.0.0.1:4700/ingest" });

// Enregistrer les 30 dernières secondes et les 30 suivantes quand quelque chose cloche :
trigger("partie bloquée");
```

Une exception non captée ou un rejet non géré déclenchent aussi un enregistrement, sans rien changer au comportement du processus (il s'arrête comme avant, au plus 2 s plus tard).

## Variables

| Variable | Rôle | Défaut |
| --- | --- | --- |
| `SOCKPIT_URL` | adresse du collecteur ; absente = désactivé | — |
| `SOCKPIT_TOKEN` | jeton envoyé au collecteur (`Authorization: Bearer …`) | aucun |
| `SOCKPIT_LABEL` | chemin du nom lisible d'un joueur sur le socket (`data.name`…) | joueurs anonymes |
| `SOCKPIT_GROUP_NAMES` | `clear` pour envoyer les noms des rooms en clair | anonymisés |
| `SOCKPIT_NAMESPACES` | `*` ou liste séparée par des virgules | `*` |
| `SOCKPIT_MODE` | `detail` : envoyer le détail sans attendre que le collecteur le demande | veille |
| `SOCKPIT_MAX_CPU` | plafond de coût du module, en % d'un cœur ; `off` pour aucun | `3` |
| `SOCKPIT_ID` | identifiant de ce serveur | `machine:pid` |
| `SOCKPIT_QUIET` | `1` : pas de message au démarrage | — |

## Coût

Personne ne regarde : un lot de compteurs par seconde, et le détail des 30 dernières secondes gardé en mémoire (quelques Mo). Quelqu'un regarde ou enregistre : chaque événement, par lots toutes les 100 ms. Le module mesure son propre coût et, au-delà de 3 % d'un cœur, coupe d'abord le suivi de l'écriture sur le réseau, puis le lien cause → effet. Mesuré au banc (1 000 clients, 100 rooms, 1 message/s chacun) : 2 à 4 % d'un cœur en détail selon la machine, ~2 % une fois le plafond atteint.

## Licence

MIT
