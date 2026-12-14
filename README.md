# HTB Corse · Time Machine

Prototype de visualisation temporelle du réseau électrique 90 kV de Corse. Explorez les états passés et prévisionnels du réseau, simulez des manœuvres et examinez leurs impacts.

## Fonctionnalités

- Carte interactive du réseau et historique temporel.
- Import de programmes de travaux CSV ou Excel.
- Simulation de consignations, d’ouvertures et de fermetures de lignes.
- Analyse des postes coupés, des surcharges et des contraintes.
- Comparaison de scénarios et export des résultats.

Les détails, exemples de démonstration et limites sont décrits dans le dossier [`docs/`](docs/).

## Démarrage rapide avec Docker

**Prérequis :** Docker avec Compose v2.

```bash
git clone https://github.com/oussamaouchefounedim-spec/htb-corse-time-machine-stories.git
cd htb-corse-time-machine-stories
docker compose up -d --build
```

- Application : <http://localhost:8080>
- Documentation de l’API : <http://localhost:8000/docs>

L’application fonctionne sans clé d’IA. Pour activer les propositions par IA, copiez `.env.example` vers `.env` et ajoutez `OPENROUTER_API_KEY` ou `OPENAI_API_KEY`. Le fichier `.env` est ignoré par Git.

## Développement local

**Prérequis :** Python 3.11+ et Node.js 20+.

```bash
cd backend
python -m venv .venv
```

Activez l’environnement virtuel :

```bash
# Windows PowerShell
.venv\Scripts\Activate.ps1

# macOS ou Linux
source .venv/bin/activate
```

Installez les dépendances et préparez la base de démonstration :

```bash
pip install -r requirements.txt
python scripts/seed.py
python -m uvicorn app.main:app --port 8000
```

Dans un second terminal :

```bash
cd frontend
npm install
npm run dev
```

## Vérifications

```bash
cd backend && python -m pytest -q
cd frontend && npm test && npm run build
```

## Organisation

| Dossier | Contenu |
|---|---|
| `backend/app/` | API et calculs réseau en Python |
| `backend/scripts/` | Préparation et import des données |
| `backend/tests/` | Tests du backend |
| `frontend/src/` | Interface web TypeScript |
| `data/` | Données de démonstration anonymisées |
| `config/` | Paramètres de l’application |
| `docs/` | Architecture, configuration, démonstration et limites |

## Données

Le dépôt contient des données de démonstration anonymisées. Les fichiers de référence privés ne sont pas inclus. Consultez [`docs/DONNEES.md`](docs/DONNEES.md) avant d’ajouter des données au dépôt.
