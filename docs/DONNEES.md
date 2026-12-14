# Données, scripts et anonymisation

L'application fonctionne avec **deux jeux de données**, au choix (`data.dataset` dans la configuration) :

| Jeu | Contenu | Où |
|---|---|---|
| **Référence EDF** | classeur anonymisé fourni par EDF : 36 postes (+ 1 poste renommé, voir plus bas), 48 lignes, disponibilités horaires 2025 et 2027, travaux 2027, transits horaires 2025, textes de contraintes, consommations hebdomadaires et capacités de reprise | `data/private/` (**jamais versionné**) |
| **Démonstration** | notre jeu anonymisé (P01…P19), historique simulé, programme de travaux d'exemple | `data/network/`, `data/forecast/` (versionné) |

Avec `"dataset": "auto"` (défaut), `seed.py` charge le classeur EDF s'il est présent, sinon le jeu de démonstration.

## Classeur de référence EDF
1. Copier `reseau_et_contraintes_reference.xlsx` dans `data/private/` (dossier ignoré par Git et par Docker).
2. `python backend/scripts/seed.py` (ou `python backend/scripts/import_reference.py chemin/du/fichier.xlsx`).
   En Docker : `RESEED=1 docker compose run --rm data` (le dossier est monté en lecture seule).

| Feuille | Importée dans | Règle |
|---|---|---|
| `postes` | `substations` | `name` = identifiant, coordonnées GPS |
| `lignes` | `lines` | extrémités lues dans le nom `PosteA-PosteB` ; `_A` / `_B` = deux circuits distincts, dessinés côte à côte |
| `lignes_dispo_histo` | `line_events` (historique) | chaque suite d'heures à 0 devient une indisponibilité |
| `evenements_prev` | `line_events` (prévisionnel) | `outage_end` est la **dernière heure indisponible** : fin = `outage_end` + 1 h (08:00 → 17:00 = 106 h, comme `duration_h`) |
| `lignes_dispo_prev` | contrôle de cohérence | chaque heure à 0 doit correspondre à un événement, et inversement |
| `lignes_puissance_histo` | base des transits | une mesure par heure et par ligne |
| `contraintes_texte` | `line_constraints` | affichées quand la ligne est ouverte |
| `contrainte_postes_antenne` | `substation_load_weekly`, `backup_*_mw` | noms des postes sur la 4ᵉ ligne ; pointe du soir Q80 par semaine ; reprise N-2 hiver / été |

**Règle métier des consommations** : elles ne sont pas horaires mais données **semaine par semaine, en pointe soir Q80**. On considère que cette valeur s'applique à **tous les jours et toutes les heures de la semaine**, comme une consommation continue. C'est cette charge qu'on compare à la **capacité de reprise HTA (20 kV)** du poste, limite **hiver ou été selon la date**, pour savoir s'il est entièrement reprenable ou s'il reste un **déficit en MW**.

Le classeur ne précise ni les **sources** (centrales), ni les **capacités** des lignes, ni le **sens** des transits : voir `reference` dans [CONFIGURATION.md](CONFIGURATION.md) et [LIMITES.md](LIMITES.md).
**Nom non anonymisé** : le classeur contient un nom de poste qui n'est pas un code `PosteNN`. L'import le remplace par `PosteX1` (puis `PosteX2`…) dans **toutes** les feuilles, textes compris, avant tout traitement : la ligne, son historique, son chantier et ses textes sont conservés, et aucun nom réel n'entre dans les bases ni n'apparaît dans la console. Ce poste n'a pas de coordonnées : il est placé à côté de son voisin et nommé « PosteX1 (position approximative) », position corrigeable par `reference.positions`.

**Bouclages (jeu créé par l'équipe)** : le classeur ne contient que des lignes fermées en exploitation normale (disponibilité à 1). Pour étudier le maillage, l'import ajoute les bouclages listés dans `reference.bouclages` : lignes **fictives**, normalement ouvertes (`normally_open = 1`), identifiant `BCL-<A>-<B>`, longueur = distance × 1,15, capacité `capacity_mw` ou `min_capacity_mw`, seuil de production `close_above_mw` facultatif. Une extrémité inconnue donne un avertissement et le bouclage est ignoré.

L'import affiche un **rapport de cohérence** (noms remplacés, positions approximatives, ligne dont une extrémité reste inconnue, heures indisponibles sans événement, durées incohérentes). Les avertissements ne recopient jamais un nom inconnu.

## Jeu de démonstration anonymisé
Le dépôt ne contient **que des données fictives ou anonymisées** (le classeur EDF n'y est pas) :
- postes nommés `P01`…`P19` avec un libellé de zone (« Nord-Ouest », « Centre »…), centrales thermiques `T1`…`T3`, hydrauliques `H1`…`H5`, extrémités d'interconnexion `X1`…`X3`, interconnexions `IC-A` et `IC-B` ;
- identifiants de lignes construits à partir de ces codes (`L-P03-P04`) ;
- positions géographiques **approximatives**, capacités, charges et transformateurs **indicatifs** ;
- historique d'incidents et de consignations **simulé**, transits **générés** par calcul ;
- programme de travaux, limitations et annotations **inventés** ;
- trois **bouclages** fictifs normalement ouverts (`BCL-P05-P07`, `BCL-P10-P12`, `BCL-P17-P19`).

La correspondance avec le réseau réel n'est pas versionnée. La mention « Données de démonstration anonymisées » (ou le nom du jeu chargé) apparaît dans l'infobulle du titre de l'application.

## Sources externes de la contre-expertise
Interrogées par le serveur au moment d'une revue, mises en cache dans `data/cache/` (non versionné) avec leur date de récupération. Aucune n'est indispensable : une source absente est déclarée indisponible dans la revue.

| Source | Donnée | Accès | Licence | Ce qui est envoyé |
|---|---|---|---|---|
| Open-Meteo (archive) | réanalyses ERA5 / ERA5-Land journalières (rafales, neige, température min.) | sans clé | CC BY 4.0 ; ERA5 Copernicus C3S | 4 points régionaux fixes |
| Open-Meteo (prévision) | prévision journalière à 16 jours | sans clé | CC BY 4.0 | les mêmes 4 points |
| Copernicus EFFIS | indice forêt-météo FWI en 6 classes (WMS `mf010.fwi`) | sans clé | Copernicus EMS, réutilisation avec mention | emprise de la Corse et une date |
| Copernicus DEM GLO-90 (API Elevation d'Open-Meteo) | altitude (90 m) | sans clé | licence Copernicus DEM ; Open-Meteo CC BY 4.0 | grille de 100 points d'une tuile de 0,05° |
| OpenStreetMap (Overpass) | routes et pistes | sans clé | © contributeurs OpenStreetMap, ODbL | emprise d'une tuile de 0,05° |

Des réponses réelles enregistrées une fois servent aux tests (`backend/tests/fixtures`, voir le README du dossier).

## Création des bases

```bash
python backend/scripts/seed.py               # recrée htb.sqlite + transits.sqlite
python backend/scripts/build_transits_db.py  # recrée seulement la base des transits
```
`seed.py` : charge la topologie (`data/network/`), génère l'historique depuis `data.history_start`, ajoute des événements scénarisés (tempête 2025, incendie 2024, ligne dégradée et annotation en cours), importe le programme `data.forecast_file`, puis construit la base des transits. Il peut être relancé pendant que l'API tourne.

## Formats

### Topologie : `data/network/substations.json`
```json
{"id": "P04", "name": "Poste P04 · Nord-Ouest", "lat": 42.567, "lon": 8.757, "voltage_kv": 90,
 "kind": "poste", "source_mw": 0, "load_mw": 22,
 "transformers": [{"id": "TR1", "name": "TR1", "kv": "90/20 kV", "mva": 36}]}
```
`kind` : `poste` | `centrale` | `hydro` | `interconnexion`. Champs optionnels : `source_from`, `source_until` (période de production), `commissioned_at`, `decommissioned_at`. `load_mw` = charge de pointe.

### Topologie : `data/network/lines.json`
```json
{"id": "L-P03-P04", "name": "P03 – P04", "from_id": "P03", "to_id": "P04", "voltage_kv": 90,
 "tech": "aerien", "capacity_mw": 80, "commissioned_at": null, "geometry": [[42.6, 8.9], [42.567, 8.757]]}
```
`tech` : `aerien` | `souterrain` | `sous-marin` | `hvdc`. `link_group` regroupe les câbles d'une même interconnexion. Sans `geometry`, la ligne est tracée en ligne droite. Un **bouclage** porte `"normally_open": true` (ouvert en exploitation normale, fermable en simulation) et, s'il doit être fermé quand la production locale est forte, `"close_above_mw": 280`. Les tracés réels publiés en open data peuvent être rattachés avec `scripts/import_opendata.py`.

### Programme de travaux (CSV `;` ou `,`, ou Excel)
| Colonne (alias acceptés) | Obligatoire | Exemple |
|---|---|---|
| `ouvrage` (ligne, line_id, liaison…) | oui | `L-P03-P04` ou `P07 – H4` (identifiant ou nom) |
| `date_debut` (debut, du…) | oui | `15/02/2027 08:00` ou `2027-02-15T08:00` |
| `date_fin` (fin, au…) | oui | idem |
| `regime` | non | `continu` (défaut) ou `journalier` |
| `nature` (type, statut…) | non | `Consignation` (défaut), `Défaut`, `Limitation`, `Annotation` |
| `description` (motif, libelle…) | non | texte libre |
| `id_travaux` (reference, ref…) | non | `T27-005` |
| `limitation_pct` | si `Limitation` | `75` (capacité restante, 1 à 100) |
| `annotation` (note, remarque) | non | texte affiché sur la ligne |

L'import renvoie un rapport : lignes acceptées, **erreurs** (ligne inconnue, date invalide, fin avant début, limitation absente) et **avertissements** (chevauchements sur une même ligne). Exemple avec erreurs : `data/forecast/exemple_avec_erreurs.csv`.

### Base historique : `htb.sqlite`
| Table | Contenu |
|---|---|
| `substations`, `lines` | topologie |
| `line_events` | `line_id`, `start_ts`, `end_ts`, `status` (consignee, defaut, degrade, annotation), `source` (historique, previsionnel), `regime`, `cause`, `work_ref`, `limit_pct`, `note`, `batch_id` |
| `import_batches` | traçabilité des imports |

Pour brancher une base réelle, il suffit d'alimenter `line_events` avec `source = 'historique'`.

### Base des transits : `transits.sqlite`
Table `transits(line_id TEXT, ts TEXT, mw REAL)`, `ts` au pas horaire `YYYY-MM-DDTHH:00`, `mw` signé de `from_id` vers `to_id`. Ouverte en lecture seule par l'API. Une base réelle (export SCADA, par exemple) peut la remplacer si elle respecte ce format, via `data.transits_db` ou `HTB_TRANSITS_DB`.
