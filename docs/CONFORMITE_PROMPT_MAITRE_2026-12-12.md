# Audit de conformité au prompt maître

Date de l'audit : 12 décembre 2026
Périmètre : dépôt HTB Corse, cahier des charges Smart Map Decluttering / 3D et prompt maître GIS/réseaux électriques/IA fournis par l'utilisateur.

Cet audit décrit les preuves présentes dans le code et les contrôles réellement exécutés. Une fonctionnalité n'est pas considérée conforme uniquement parce qu'elle est décrite dans la documentation.

## État initial à préserver

- Branche : `OUSSAMA`.
- Dix fichiers suivis sont modifiés dans l'arbre de travail; aucun fichier n'est indexé et aucun fichier non suivi n'était présent lors de l'audit.
- Fichiers déjà modifiés : `backend/app/admin_network.py`, `backend/app/ai.py`, `backend/app/service.py`, `backend/tests/test_admin_network.py`, `frontend/index.html`, `frontend/src/dashboard.ts`, `frontend/src/explore.ts`, `frontend/src/mapview.ts`, `frontend/src/styles.css`, `frontend/src/view3d.ts`.
- Les changements ci-dessus comprennent des modifications de gestion du Dashboard, de précision d'affichage, de cycle de vie 3D et de rendu Canvas. Ils doivent être conservés.
- `data/htb.sqlite`, `data/transits.sqlite`, `data/private/` et `.env` sont ignorés par Git et existent localement. Leur contenu n'a pas été inspecté. Les tests backend utilisent une base temporaire.
- Aucun `git push`, `pull`, `fetch`, `reset`, `clean`, `stash`, `rebase`, checkout, commit ou déploiement n'a été exécuté.

## Architecture vérifiée

- Frontend : TypeScript strict, Vite, Leaflet pour les cartes 2D, MapLibre GL/WebGL pour la vue 3D. La 3D est importée dynamiquement.
- Backend : Python/FastAPI, SQLite, NetworkX; les flux électriques sont calculés par un solveur DC maison.
- Données : jeu de démonstration anonymisé, géométries et paramètres en partie approximatifs; données EDF privées éventuelles restent hors du dépôt. Les fournisseurs de tuiles, relief, météo et contre-expertise sont documentés.
- Les lignes sont stockées dans le modèle applicatif sous forme de couples `[latitude, longitude]`; la vue MapLibre les convertit en coordonnées GeoJSON `[longitude, latitude]`.
- Le N‑1 actuel mesure des chemins topologiques. Il ne valide pas les tensions, protections ou flux post-contingence. Le calcul DC n'est pas un calcul AC.

## Baseline reproductible

| Contrôle | Commande/contexte | Résultat |
|---|---|---|
| Tests backend | `backend/.venv/Scripts/python.exe -m pytest -q`, depuis `backend/` | PASS — 164 tests, 43,43 s; 3 avertissements de dépréciation FastAPI/Starlette |
| Tests frontend | `npm test`, depuis `frontend/` | PASS — 12 tests ciblant le clustering, les alertes source, les collisions, les priorités, les limites d'affichage et la politique des empreintes |
| TypeScript et build frontend | `npm run build`, depuis `frontend/` | PASS — TypeScript strict et Vite 6.4.6; 33 modules; bundle principal 342,83 Ko (104,83 Ko gzip), chunk 3D 1 094,65 Ko (299,05 Ko gzip) |
| Smoke frontend/API | GET `127.0.0.1:5173/` et `/api/config` | HTTP 200. Le backend actuellement lancé sert encore une config mise en mémoire sans `map.decluttering`; le test backend isolé sur le code actuel valide cette clé. Redémarrer le serveur de développement pour voir les nouveaux réglages dans la session déjà ouverte. |
| Vérification du diff | `git diff --check` | PASS |
| FPS, latence caméra, mémoire GPU, WebGL sur cycles répétés | Pas d'automatisation navigateur/profilage disponible | NON EXÉCUTÉ |

Le binaire Node est installé hors du `PATH`; son absence du `PATH` ne bloque donc pas les vérifications locales ci-dessus. Aucun outil de mesure FPS/mémoire n'a été exécuté.

## Matrice de conformité

| ID | Exigence | Applicabilité / état | Preuve et écart vérifié | Test / résultat | Risque et correction prévue |
|---|---|---|---|---|---|
| GIT-01 | Préserver le dépôt, données et changements locaux | PARTIEL | Branche, diffs et données ignorées recensés; aucun changement destructif. Sauvegarde requise avant d'éditer un fichier déjà modifié. | `git status`, diffs complets, `git diff --check`: PASS | Sauvegarder chaque fichier modifié avant d'y toucher et revérifier le diff après chaque lot. |
| ARCH-01 | Flux de données, contrats et responsabilités | PARTIEL | Architecture frontend/backend, API, modules de calcul, SQLite et documentation présents. Provenance pas uniformisée à chaque entité; contrats JSON reflétés en TypeScript mais tests de contrat limités. | Suite backend PASS; pas de test frontend | Ajouter provenance/qualité aux contrats avant d'afficher une précision supérieure. |
| GEO-01 | Provenance, CRS et statuts de qualité | PARTIEL | La documentation indique jeu démo, données approximatives et sources externes. Le CRS et la précision ne sont pas portés systématiquement par les entités. | Tests géographiques dédiés insuffisants | Déclarer CRS/source/résolution/confiance aux frontières d'import et d'affichage; garder les données brutes. |
| GEO-02 | Ordre des axes, coordonnées et géométries | PARTIEL | Stockage métier `[lat, lon]`; conversion vers `[lon, lat]` en GeoJSON dans `view3d.ts`; positions de démo approximatives. Validation exhaustive multipolygones, auto-intersections, valeurs non finies et segments nuls absente. | Smoke API PASS; tests CRS incomplets | Ajouter tests d'axes et limites, puis validations non destructives. |
| MAP-2D-01 | Fluidité, couches, cache et grandes volumétries | PARTIEL | Leaflet Canvas conservé; marqueurs regroupés par distance écran et catégorie; libellés hiérarchisés, déplacés hors des lignes/alertes, recalculés après délai; modes et filtres enregistrés localement. Les géométries restent intactes. Gros volumes réels, FPS et latence ne sont pas mesurés. | 12 tests frontend et build PASS; mesure UI NON EXÉCUTÉE | Mesurer sur le navigateur/matériel cible et un jeu représentatif avant d'ajuster les valeurs provisoires. |
| MAP-2D-02 | Cycle de vie, erreurs de tuiles et interactions | PARTIEL | Les cartes sont conservées entre les onglets; les requêtes Explorer/3D utilisent des identifiants de requête pour ignorer les réponses obsolètes. Gestion utilisateur des erreurs de tuiles et nettoyage de tous les listeners à destruction non démontrés. | Pas de tests frontend | Tests de création/redimensionnement/couches/tuiles manquantes et vérification des listeners. |
| MAP-3D-01 | Cycle MapLibre, fallback et WebGL | PARTIEL | Chargement différé, nettoyage de l'animation/minuterie et `map.remove()`; réponses obsolètes ignorées; animation des tirets inactive sans flux, couche visible ou onglet actif. Pas de fallback testé pour perte WebGL. | Build PASS; tests WebGL NON EXÉCUTÉS | Ajouter fallback/reprise de contexte et tests de cycles avec un navigateur instrumenté. |
| MAP-3D-02 | Bâtiments et géométrie réelle | PARTIEL — cause de géométrie fictive supprimée | Les tuiles OSM sont rendues en empreintes à plat dès le zoom 14. Aucune extrusion sans provenance de hauteur; les blocs, pylônes périodiques et maquettes d'installation synthétiques ont été retirés. Postes et lignes restent aux coordonnées/géométries source. Les hauteurs réelles de bâtiment et équipements 3D sourcés ne sont pas disponibles. | Test de politique bâtiment PASS; pas de test navigateur/WebGL | Ajouter des modèles seulement à partir de données 3D et de hauteurs sourcées. Voir [schéma des tuiles OpenMapTiles](https://openmaptiles.org/docs/schema/#building). |
| MAP-3D-03 | Relief, altitude et LOD | PARTIEL | Élévation Terrarium mise en cache dans `localStorage`, échantillonnage et indicateur d'indisponibilité; seuils et tracés restent des hypothèses documentées. LOD existe au seuil de zoom mais aucun benchmark mémoire/GPU. | Tests unitaires relief présents; benchmark NON EXÉCUTÉ | Vérifier cache, couverture, NoData et cycles avec données manquantes; publier la résolution réelle. |
| NET-01 | Modèle des postes, lignes et équipements | PARTIEL | Postes, lignes, transformateurs, capacités et ouvertures de simulation présents. Un poste est représenté par un seul jeu de barres; disjoncteurs, sectionneurs et états détaillés ne sont pas modélisés. | Plusieurs tests backend; pas de couverture complète des équipements | Étendre le modèle seulement avec données sourcées et contrat versionné. |
| MATH-01 | Distances, unités et cas de référence | PARTIEL | Référence Haversine, symétrie, distance nulle et contrôles de coordonnées Corse ajoutés aux cas de solveur; longueur de ligne avec facteur de détour reste une estimation. | 16 tests math/géo PASS dans `test_math_solver.py` | Compléter les tests CRS/imports et la validation de géométries complexes. |
| MATH-02 | Robustesse du solveur DC | CORRIGÉ pour les cas couverts | `_solve()` rejette dimensions incorrectes, valeurs non finies, singularité/mauvais conditionnement, puis valide le résidu. Le N‑1 demeure topologique et le calcul demeure DC. | Systèmes 2-bus/3-bus, invariance d'échelle et systèmes singuliers dans `test_math_solver.py`; suite backend PASS | Valider davantage de résultats contre un solveur électrique indépendant. Aucune conformité AC n'est revendiquée. |
| MATH-03 | Flux AC, tension, réactif et pertes | BLOQUÉ par modèle/données | Aucun solveur AC. Jeu démo sans paramètres de réseau suffisants pour valider un cas AC; le rapport de limites dit explicitement que les résultats DC sont indicatifs. | Aucune référence AC | Ne pas inventer R/X, tension, shunts ou états; définir un cas de référence sourcé avant tout solveur AC. |
| SEC-01 | Contingences et sécurité N‑1 | PARTIEL | Max-flow topologique et détection de chemins/branches critiques. Pas de flux post-perte, contrôle tension, stabilité, protections ou validation de stratégie AC. | Tests topologiques existants; cas électrique post-contingence absent | Conserver le qualificatif topologique; ajouter simulation de perte uniquement avec paramètres valides. |
| OPT-01 | Optimisation avancée et comparaison équitable | PARTIEL | Recherche graphe bornée, semaine-plan et validation de candidats déjà présentes; résultats qualifiés de meilleure configuration testée. Pas de comparaison Tabou/recuit/GA/PSO/MILP avec budget commun. | Tests de propose/weekplan présents; benchmarks comparatifs absents | Évaluer les méthodes uniquement après définition variables, contraintes et cas commun reproductible. |
| AI-01 | Pipeline IA, preuve et confiance | PARTIEL | LLM à actions fermées, stratégies repassées dans `propose.evaluate`, recherche graphe de repli. Tests isolent les appels réseau. Pas de pipeline complet d'évaluation de provenance/incertitude ni validation des explications textuelles. | Tests avec `_post` simulé; qualité live NON VÉRIFIABLE | Ajouter qualité des données, références calculées et limites visibles; ne jamais laisser le LLM décider des valeurs physiques. |
| API-01 | Limites, concurrence, erreurs et traçabilité API | PARTIEL | FastAPI/Pydantic, auth administrateur, audit et endpoints de simulation en lecture seule. Pas de pagination générale, tâches annulables/corrélées ou test de concurrence d'écriture. | Tests backend PASS | Ajouter limites/timeout et erreurs structurées dans les endpoints réellement longs. |
| UX-01 | États UI, sélection 2D/3D et accessibilité | PARTIEL | États de chargement, statuts, légendes, couches, popup et identifiants partagés sont présents. Audit clavier/lecteur d'écran, annulation des calculs et accessibilité colorimétrique non démontrés. | Build PASS; tests UX automatisés absents | Ajouter tests de flux et revue clavier/focus/libellés sans introduire de régression. |
| TEST-01 | Couverture, reproductibilité et performance | PARTIEL | Suite backend et tests frontend PASS; build strict PASS; la configuration décluttering a son test API. Pas de benchmark grande volumétrie, FPS, latence, mémoire, 3D/WebGL, AC ou validateur électrique indépendant. | 164 backend + 12 frontend PASS; mesure navigateur NON EXÉCUTÉE | Benchmarks UI et tests WebGL restent nécessaires; les paramètres decluttering sont explicitement provisoires. |

## Plan de réalisation

1. **Robustesse mathématique** : corriger `_solve()` pour refuser les systèmes invalides; ajouter tests 2-bus/3-bus, mise à l'échelle, singularité et valeurs non finies.
2. **Vérité 3D** : retirer la génération de pylônes synthétiques; séparer empreintes de bâtiments et extrusions avec hauteur sourcée; indiquer explicitement le caractère schématique des postes/centrales.
3. **Géospatial** : tests de référence Haversine, axes Leaflet/GeoJSON, limites géographiques, coordonnées non finies et géométries vides; étendre la validation aux imports sans altérer la source brute.
4. **Performance mesurée** : protocole de volumétrie froide/chaude, timing des mises à jour carte, FPS et mémoire; comparer avant/après et conserver un fallback si l'optimisation dégrade l'interaction.
5. **Réseau, contingences, optimisation et agent** : documenter les données manquantes; enrichir uniquement les calculs que les données et un validateur indépendant permettent de vérifier.

Chaque lot garde les limites du prototype visibles. Aucun changement de données utilisateur ou migration destructive n'est inclus dans ce plan.

## Journal des lots réalisés

### Lot MATH-01 — solveur DC

- `_solve()` rejette désormais les matrices non carrées, non finies, singulières ou mal conditionnées au seuil relatif configuré.
- Le vecteur résolu est contrôlé contre le résidu du système avant d'être renvoyé; il n'y a plus de continuation avec des pivots manquants.
- Nouveau `backend/tests/test_math_solver.py` : référence Haversine, symétrie/distance nulle, coordonnées Corse valides/inversées/non finies, système réduit d'un réseau 3-bus, système 2-bus avec les deux orientations de ligne, bilan quand la source est limitée, invariance d'échelle, systèmes singuliers, dimensions et valeurs non finies.
- Tests ciblés après les cas géographiques : `python -m pytest tests/test_math_solver.py -q` depuis `backend/` — **16 tests PASS**, 3,09 s.
- Vérification complète après lot : `python -m pytest -q` depuis `backend/` — **163 tests PASS**, 41,54 s; 3 avertissements de dépréciation connus.

Le statut MATH-02 ci-dessus décrit le défaut au début de l'audit; ce lot corrige ce défaut précis. Les autres validations DC/AC restent ouvertes.

### Lot MAP-01 — désencombrement 2D et fidélité 3D

- Nouveau `frontend/src/map-declutter.ts` : regroupement spatial en pixels par catégorie, compteurs de contraintes, placement de libellés par priorité, obstacles marqueurs/lignes, stabilité de position et limites de vue.
- `mapview.ts` : modes intelligent/simplifié/détaillé/personnalisé, filtres persistants d'alertes avec critiques toujours visibles, clusters avec compteurs de contraintes sources uniques, étiquettes et marqueurs sélectionnables, liste clavier des postes; les valeurs électriques et coordonnées ne sont jamais fusionnées ni déplacées.
- `view3d.ts` : mêmes règles de collision pour les étiquettes; animations de flux arrêtées sans flux actif, si la couche est masquée, l'onglet masqué ou la carte détruite. Les estimations DEM sont affichées comme approximatives.
- Nouveau `building-policy.ts` : empreintes OSM à plat à partir du zoom 14; la hauteur générique des tuiles n'est pas traitée comme une hauteur mesurée. Les géométries 3D synthétiques (blocs de poste, pylônes périodiques, détails d'installation) ont été retirées.
- Configuration, types, docs d'architecture/configuration/démo et test de configuration API actualisés. Nouvelles suites frontend : 12 tests PASS.
- Paramètres de clustering/libellés = valeurs initiales, pas un résultat de benchmark. Aucune mesure FPS, mémoire GPU/CPU ou test WebGL/navigateur automatisé n'a été exécuté dans cet environnement.

### Lot MAP-02 — recherche, mesures et configurations 3D

- frontend/src/map-search.ts et mapview.ts : recherche 2D par nom ou identifiant de poste/ligne, insensible à la casse et aux accents, avec résultats limités et centrage/ouverture de la fiche. Les données réseau ne sont pas modifiées.
- frontend/src/geodesy.ts : distances de segments calculées par la solution inverse de Vincenty sur WGS84; les paires quasi antipodales non convergentes sont refusées au lieu d'être présentées comme exactes. La surface utilise un modèle sphérique authalique WGS84 adapté aux tracés régionaux; les polygones auto-intersectés ou d'aire numériquement nulle sont refusés.
- mapview.ts : outils interactifs de distance cumulée et de surface avec unités métriques, sommets visibles, limite à 500 points, effacement et messages d'indisponibilité. Ils restent des mesures cartographiques indicatives, pas un relevé cadastral.
- frontend/src/view3d-settings.ts et view3d.ts : préférences normalisées, modes prédéfinis, couches et informations techniques activables, configurations nommées conservées dans le stockage local du navigateur. Les fiches et étiquettes respectent les options nom/identifiant; les valeurs sans source restent signalées comme indisponibles ou approximatives.
- frontend/tests/geodesy.test.ts, map-search.test.ts et view3d-settings.test.ts : références de distance WGS84 (1° à l'équateur), cas traversant l'antiméridien, aire d'un carré de référence, orientation/fermeture de polygone, auto-intersection, accents et normalisation du stockage local.
- Vérifications après MAP-02 : npm test — 20 tests PASS; npm run build — TypeScript strict PASS, Vite 6.4.6, 36 modules; git diff --check — PASS (avertissements Git de conversion CRLF/LF seulement).
- Les interactions n'ont pas été automatisées dans un navigateur. FPS, latence, mémoire, rendu WebGL, fidélité des hauteurs 3D et comparaison avec un levé terrain restent non mesurés; le mode de surface authalique doit être conservé comme approximation dans les affichages/exportations.

### Lot MAP-03 — visibilité du réseau 3D et surcharge

- La charge des lignes est désormais convertie en classes visuelles à partir des seuils API configurés : charge élevée dès le seuil high_load_pct (90 % par défaut), surcharge à partir de overload_pct (100 % par défaut). Deux halos MapLibre dédiés distinguent l'alerte orange et la surcharge rouge; la légende reprend les seuils réellement configurés.
- Le bandeau compact confirme l'état du rendu et le nombre de postes/lignes acceptés. Une géométrie invalide est ignorée individuellement et comptée; si les couches « lignes » ou « postes » sont masquées dans les préférences, le bandeau l'indique. Une erreur MapLibre est affichée au lieu de laisser une carte silencieusement vide.
- Le relief est facultatif : l'échec du calcul d'altitude ne bloque plus l'affichage des lignes/postes; les risques relief restent indisponibles et explicitement signalés.
- L'écran 3D s'ouvre avec le panneau latéral replié, les informations réseau dans un résumé compact, les indicateurs détaillés accessibles sur demande, le tiroir de couches replié et les sections contre-expertise/transits/journal/relief fermées. Le panneau peut être réouvert et reste utilisable sur écran étroit.
- Vérification API sur l'état du 12 décembre 2026 à 14 h : 30 postes et 41 lignes dans l'état daté (42 ouvrages de ligne dans le jeu initial), géométries/coordonnées valides; maximum de charge observé 85 %, 0 surcharge calculée. Les messages ne qualifient donc pas cette date de congestion.
- Tests après MAP-03 : npm test — 22 tests PASS, dont les seuils de charge; npm run build — TypeScript strict PASS et 37 modules Vite. Rendu visuel WebGL et interactions navigateur non automatisés; FPS/mémoire restent à mesurer.
