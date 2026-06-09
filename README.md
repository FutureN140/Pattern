# Pattern Engine

Petit worker d'analyse d'echecs pour le module Pattern (v1, couche moteur).

Il fait tourner **Stockfish natif** dans un conteneur et expose un endpoint HTTP.
On lui envoie le PGN d'une partie, il renvoie les faits moteur : ACPL, ACPL par phase,
nombre d'imprecisions / erreurs / gaffes, et les 5 pires coups. n8n l'appellera une fois
par partie (40 appels par lot). Stockfish produit les chiffres, Claude commentera ensuite.

## Endpoint

`POST /analyze`

Corps JSON :
```json
{ "pgn": "<PGN complet de la partie>", "username": "Predator140", "depth": 12 }
```

En-tete optionnel `x-api-key: <ta cle>` si tu definis la variable `API_KEY`.

Reponse :
```json
{
  "couleur": "Blanc",
  "coupsJoueur": 31,
  "acpl": 64,
  "acplParPhase": { "ouverture": 22, "milieu": 88, "finale": 70 },
  "comptes": { "imprecisions": 5, "erreurs": 3, "gaffes": 2 },
  "piresCoups": [
    { "moveNumber": 24, "san": "Qxb2", "evalAvant": 120, "evalApres": -350, "perteCp": 470, "type": "gaffe", "phase": "milieu" }
  ],
  "profondeur": 12
}
```

`GET /health` renvoie `{ "ok": true, "engineUp": true }`.

## Variables d'environnement

| Variable | Defaut | Role |
|----------|--------|------|
| `PORT` | `8080` | Port d'ecoute |
| `DEFAULT_DEPTH` | `12` | Profondeur Stockfish par position (suffisant pour detecter les gaffes a ton niveau) |
| `SF_THREADS` | `1` | Threads Stockfish |
| `SF_HASH` | `64` | Hash en Mo |
| `API_KEY` | (vide) | Si defini, exige l'en-tete `x-api-key` |

## Deploiement sur Fly.io (recommande)

Prerequis : un compte Fly.io et l'outil `flyctl` (`brew install flyctl` sur Mac).

```bash
cd pattern-engine
fly auth login
fly launch --no-deploy          # accepte le nom propose s'il dit que "pattern-engine" est pris
fly secrets set API_KEY="choisis-une-cle-longue-et-aleatoire"
fly deploy
```

Recupere l'URL publique (du type `https://pattern-engine-xxxx.fly.dev`).

Le `fly.toml` est regle en scale-to-zero : la machine dort quand elle ne sert pas
(cout proche de zero) et redemarre toute seule au premier appel (quelques secondes de demarrage).

## Deploiement sur Render (alternative)

1. Pousse ce dossier dans un repo Git.
2. Sur Render : New > Web Service > connecte le repo.
3. Environment = Docker (Render detecte le Dockerfile).
4. Ajoute la variable `API_KEY` dans Environment.
5. Deploie, recupere l'URL `https://...onrender.com`.

Note : le palier gratuit Render endort le service apres inactivite, le premier appel
apres une sieste prend ~30s. Acceptable pour un lot mensuel.

## Test rapide

```bash
curl -s -X POST "$URL/analyze" \
  -H "content-type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{"pgn":"<colle ici un PGN Chess.com complet>","username":"Predator140"}' | jq
```

## A faire apres deploiement

Donne a Alfred :
- l'**URL publique** du worker,
- la **cle API_KEY** que tu as choisie.

Il branchera alors n8n : un appel par partie du lot, agregation des metriques moteur,
et enrichissement du brief Claude (ACPL global et par cadence, phase ou les gaffes se
concentrent, pires coups). Le tout dans le rapport Notion du lot.
