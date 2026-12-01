# Publier une version

Une étiquette `v<version>` poussée sur GitHub lance `.github/workflows/release.yml` :

1. tests et vérification que l'étiquette est la version de `packages/agent/package.json` ;
2. `@sockpit/agent` publié sur npm, avec attestation de provenance (lien vérifiable entre le paquet et ce dépôt) ;
3. image `sockpit/sockpit` publiée sur Docker Hub pour `linux/amd64` et `linux/arm64`, étiquetée `<version>`, `<majeure>.<mineure>` et `latest`, avec SBOM et provenance.

Le reste (`@sockpit/protocol`, `@sockpit/collector`, `@sockpit/web`) n'est pas publié sur npm : le collecteur et la page sont livrés dans l'image.

## Réglages à faire une fois

**Dépôt GitHub.** Les liens du paquet et de l'image pointent vers `github.com/sockpit/sockpit` : transférer le dépôt dans l'organisation `sockpit` (Settings → General → Transfer ownership ; GitHub redirige l'ancienne adresse), puis le rendre public. La provenance npm exige que le dépôt qui publie soit celui de `repository` dans `packages/agent/package.json`.

**Environnement `release`.** Settings → Environments → New environment `release`. Facultatif mais conseillé : « Required reviewers » (la publication attend une validation) et « Deployment branches and tags » limité aux étiquettes `v*`.

**npm.** Double authentification activée sur le compte et sur l'organisation `sockpit`.

- Recommandé : *trusted publishing* (publication sans jeton). Sur npmjs.com, paquet `@sockpit/agent` → Settings → Trusted publishing → GitHub Actions : organisation `sockpit`, dépôt `sockpit`, workflow `release.yml`, environnement `release`.
- Si npm demande que le paquet existe avant ce réglage : pour la toute première version, créer un jeton « granular » limité à la publication dans l'organisation `sockpit`, de courte durée, et l'enregistrer comme secret `NPM_TOKEN` de l'environnement `release`. Une fois `0.1.0` publiée, régler le *trusted publishing* et supprimer le secret et le jeton.

**Docker Hub.** Compte `sockpit` → Account settings → Personal access tokens → jeton « Read & Write ». Dans l'environnement `release` de GitHub, secrets `DOCKERHUB_USERNAME` (`sockpit`) et `DOCKERHUB_TOKEN`. Double authentification activée sur Docker Hub.

## Publier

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
