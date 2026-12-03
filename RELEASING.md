# Publier une version

Une étiquette `v<version>` poussée sur GitHub lance `.github/workflows/release.yml` :

1. tests et vérification que l'étiquette est la version de `packages/agent/package.json` ;
2. `@sockpit/agent` publié sur npm, avec attestation de provenance (lien vérifiable entre le paquet et ce dépôt) ;
3. image `sockpit/sockpit` publiée sur Docker Hub pour `linux/amd64` et `linux/arm64`, étiquetée `<version>`, `<majeure>.<mineure>` et `latest`, avec SBOM et provenance.

Le reste (`@sockpit/protocol`, `@sockpit/collector`, `@sockpit/web`) n'est pas publié sur npm : le collecteur et la page sont livrés dans l'image.

## Réglages à faire une fois

**Dépôt GitHub.** Le dépôt reste sur le compte personnel : `github.com/Raito777/sockpit` (Q22). Les liens des `package.json` (`repository`, `homepage`, `bugs`), du README, de `llms.txt` et du `Dockerfile` pointent vers lui. La provenance npm exige que le dépôt qui publie soit celui de `repository` dans `packages/agent/package.json`, et qu'il soit **public** : le rendre public avant de pousser l'étiquette.

**Réglages GitHub (une fois le dépôt public).** Avec le [GitHub CLI](https://cli.github.com/) connecté (`gh auth login`), depuis la racine du dépôt (Git Bash sous Windows) :

```bash
bash scripts/github-settings.sh
```

Le script pose la description et les topics, active le signalement privé des failles (utilisé par `SECURITY.md`), les alertes et correctifs de sécurité Dependabot, et crée les deux règles de `main` (`.github/rulesets/`) :

- `main: no force push, no deletion` : sans exception, même pour l'administrateur ;
- `main: pull request and green CI` : passer par une pull request avec `test (22)`, `test (24)` et `docker` au vert ; l'administrateur peut passer outre (pousser directement sur `main` reste possible pour Quentin, GitHub l'indique).

Les règles (rulesets) ne s'appliquent aux dépôts privés qu'avec un compte payant : d'où « une fois le dépôt public ». Sans le CLI : Settings → Rules → Rulesets → New ruleset → *Import a ruleset*, avec chaque fichier JSON.

À faire à la main : Settings → General → **Social preview** → *Edit* → *Upload an image* → `.github/assets/social-preview.png` (1280 × 640, aucune API pour ce réglage).

**Environnement `release`.** Settings → Environments → New environment `release`. Facultatif mais conseillé : « Required reviewers » (la publication attend une validation) et « Deployment branches and tags » limité aux étiquettes `v*`.

**npm.** Double authentification activée sur le compte et sur l'organisation `sockpit`.

- Recommandé : *trusted publishing* (publication sans jeton). Sur npmjs.com, paquet `@sockpit/agent` → Settings → Trusted publishing → GitHub Actions : propriétaire `Raito777`, dépôt `sockpit`, workflow `release.yml`, environnement `release`. (L'organisation npm reste `sockpit` : c'est elle qui possède le paquet `@sockpit/agent`.)
- Si npm demande que le paquet existe avant ce réglage : pour la toute première version, créer un jeton « granular » limité à la publication dans l'organisation `sockpit`, de courte durée, et l'enregistrer comme secret `NPM_TOKEN` de l'environnement `release`. Une fois `0.1.0` publiée, régler le *trusted publishing* et supprimer le secret et le jeton.

**Docker Hub.** Compte `sockpit` → Account settings → Personal access tokens → jeton « Read, Write, Delete » (la mise à jour de la description de l'image, faite par la release depuis `.github/dockerhub/README.md`, l'exige). Dans l'environnement `release` de GitHub, secrets `DOCKERHUB_USERNAME` (`sockpit`) et `DOCKERHUB_TOKEN`. Double authentification activée sur Docker Hub.

## Publier

Avant l'étiquette : dans `CHANGELOG.md`, remplacer `Unreleased` de la version par sa date (`## [0.1.0] - 2026-12-10`), garder une section `## [Unreleased]` vide au-dessus.

```bash
# version dans packages/agent/package.json (et dans package.json à la racine pour rester aligné)
git switch main
npm test
git tag v0.1.0
git push origin main v0.1.0
```

Puis vérifier : onglet Actions (les trois tâches au vert), la page npm de `@sockpit/agent` (badge « Provenance »), et

```bash
docker run --rm -p 127.0.0.1:4700:4700 sockpit/sockpit:0.1.0
npm view @sockpit/agent@0.1.0 dist.attestations   # attestation de provenance
```

Une version publiée sur npm ne se remplace pas : pour corriger, publier `0.1.1`.

Après la publication : créer la *release* GitHub de l'étiquette (onglet Releases → *Draft a new release*), avec la section du `CHANGELOG.md` comme texte.
