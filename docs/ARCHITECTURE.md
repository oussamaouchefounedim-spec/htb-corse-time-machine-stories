# Architecture

## Vue d'ensemble

```mermaid
flowchart LR
  subgraph Sources["Sources de données"]
    J["data/network/*.json<br/>topologie anonymisée"]
    F["Programme de travaux<br/>CSV / XLSX"]
    C["config/app.config.json<br/>paramétrage"]
  end

  subgraph Back["Backend (Python, FastAPI)"]
    S["scripts/seed.py<br/>création des bases"]
    DB[("htb.sqlite<br/>postes, lignes,<br/>événements")]
    TDB[("transits.sqlite<br/>mesures horaires")]
    ST["state.py<br/>état à la date t"]
    AN["analysis.py<br/>N-1 (flot max)"]
    FL["flows.py<br/>répartition DC"]
    CO["constraints.py<br/>contraintes"]
    RI["risks.py<br/>conflits + décalages"]
    EX["exporter.py<br/>rapport Word"]
    API["main.py<br/>API REST /api/*"]
  end

  subgraph Front["Frontend (navigateur)"]
    UI["Explorer · Simulation · Comparer ·<br/>Planning · Schéma · Dashboard"]
    MAP["Leaflet<br/>carte + couches + popups"]
    SVG["schema.ts<br/>schémas SVG"]
  end

  J --> S --> DB
  F -->|import| API --> DB
  S --> TDB
  C --> API
  DB --> ST --> AN --> FL --> CO
  TDB --> FL
  CO --> API
  RI --> API
  EX --> API
  API <-->|JSON| UI
  UI --> MAP
  UI --> SVG -->|PNG| API
```

En production Docker : `frontend` (nginx) sert les fichiers statiques et relaie `/api` vers `backend` ; `data` crée les bases dans un volume partagé.

## Backend (`backend/app/`)

| Module | Rôle |
|---|---|
| `config.py` | lit `config/app.config.json` (fusion avec des valeurs par défaut), variables d'environnement `HTB_CONFIG`, `HTB_DB`, `HTB_TRANSITS_DB`, `HTB_API_KEY`, `HTB_ADMIN_PASSWORD`, `APP_NOW` |
| `db.py` | schéma SQLite : `substations`, `lines`, `line_events`, `import_batches`, `admin_audit` |
| `auth.py` | session administrateur (cookie HttpOnly, mot de passe `HTB_ADMIN_PASSWORD` en PBKDF2) |
| `admin_network.py` | écritures datées du Dashboard : postes et lignes (`commissioned_at` / `decommissioned_at`), jamais utilisées par la Simulation |
| `grid_planner.py` | proposition de raccordement (graphe, lecture seule jusqu'à « Appliquer ») |
| `timeutil.py` | dates locales `YYYY-MM-DDTHH:MM` (triables comme du texte), « maintenant » figeable |
| `state.py` | **état de chaque ligne et poste à l'instant t** |
| `analysis.py` | sécurité N-1 des postes et lignes critiques |
| `flows.py` | **transits** estimés (répartition de puissance DC) |
| `transits.py` | lecture des **transits mesurés** dans la base séparée |
| `constraints.py` | transforme l'état en liste de **contraintes** affichables |
| `service.py` | assemble état + analyse + transits + contraintes (une seule fonction `full_state`) |
| `risks.py` | détection des conflits de consignation et proposition de décalage |
| `scenarios.py` | **stratégies (scénarios de simulation)** à la même date, comparées à la référence (lecture seule) |
| `propose.py` | **proposition de stratégie** : recherche de manœuvres sur le graphe (fermer des bouclages, refermer un ouvrage simulé) et vérification des stratégies de l'IA, lecture seule |
| `weekplan.py` | **prévision et optimisation du réseau** : semaine par semaine sur un an au plus, réseau de référence évalué à la pointe et à chaque changement du réseau, meilleure configuration testée de bouclages (mêmes règles que `propose.py`), lecture seule |
| `ai.py` | étape IA facultative (OpenRouter ou OpenAI, même API ; clé `OPENROUTER_API_KEY` prioritaire ou `OPENAI_API_KEY`) : description compacte du réseau, liste fermée des manœuvres autorisées, appel et lecture de la réponse |
| `loops.py` | **suggestions de bouclage** : quels bouclages normalement ouverts fermer, et pourquoi (aide à la décision, rien n'est écrit) |
| `importer.py` | import tolérant du programme de travaux |
| `exporter.py` | génération du rapport Word |
| `scripts/import_reference.py` | import du classeur de référence EDF (topologie, disponibilités, travaux, transits, textes, consommations, reprise) |
| `main.py` | API REST, validation des entrées, protection des écritures |

### Règles de calcul de l'état (`state.py`)
- **t ≤ maintenant** : seuls les événements historiques comptent ; **t > maintenant** : le programme prévisionnel, plus les événements historiques encore en cours.
- Régime `journalier` : la ligne n'est ouverte qu'entre l'heure de début et l'heure de fin de chaque jour.
- Priorité si plusieurs événements se recouvrent : `defaut` > `consignee` > `degrade` > `annotation`.
- `degrade` : la ligne reste sous tension, sa capacité utilisable est réduite à `limit_pct` %.
- `annotation` : note libre, ne change jamais l'état électrique.
- `commissioned_at` / `decommissioned_at` donnent les états `projet` et `deposee`.
- **Bouclage** (`normally_open = 1`) : ligne ouverte en exploitation normale, état `ouverte`. Elle ne compte ni comme chemin ni comme ouvrage hors service. Fermée en simulation (`CLOSE:<ligne>`), elle passe `en_service`. Un événement (travaux, défaut) reste prioritaire.

### Sécurité N-1 (`analysis.py`)
Graphe NetworkX des lignes sous tension. Pour chaque poste, un **flot maximal** depuis une super-source reliée à toutes les sources (centrales, interconnexions) compte les chemins indépendants : 0 = non alimenté, 1 = N-1 non garanti, ≥ 2 = sécurisé. Une ligne est **critique** si son retrait seul isole un poste.

### Transits (`flows.py`, `transits.py`)
1. Consommation de chaque poste :
   - jeu démo : charge de pointe × profil horaire × profil mensuel (`analysis.hour_profile`, `month_profile`) ;
   - classeur EDF (**règle métier**) : les consommations ne sont pas horaires, elles sont données **semaine par semaine, en pointe soir Q80**. Cette valeur s'applique **en continu à tous les jours et toutes les heures de la semaine ISO** (`analysis.weekly_load_continuous`, `load_week` dans l'état). C'est aussi elle qu'on compare à la capacité de reprise HTA du poste, limite hiver ou été selon la date (`winter_months`) : reprise totale, ou déficit en MW.
2. Pour chaque îlot électrique : import par les interconnexions (part `import_dispatch_pct` de la capacité), puis production locale au prorata des puissances ; un déficit donne un délestage proportionnel.
3. **Répartition DC** : réactance = (`lines.reactance_ohm_per_km` si renseignée, sinon `analysis.reactance_ohm_per_km`) × longueur ; système linéaire résolu par élimination de Gauss (pas de dépendance lourde).
4. Pour une date passée couverte par la base des transits (sans simulation), les **valeurs mesurées** remplacent l'estimation (`flow_source = "mesure"`).

### Contraintes (`constraints.py`)
| Type | Niveau | Déclencheur |
|---|---|---|
| `non_alimente`, `delestage` | critique | poste sans chemin / charge non desservie |
| `surcharge` | critique | transit ≥ `overload_pct` % de la capacité utilisable |
| `charge_elevee` | alerte | transit ≥ `high_load_pct` % |
| `n1` | alerte | poste alimenté par un seul chemin |
| `import` | alerte | aucune interconnexion disponible |
| `secours` | critique / alerte | poste coupé : **reprise par le réseau HTA (20 kV)** depuis les postes voisins encore alimentés ; consommation de la semaine comparée à la capacité de reprise de la saison |
| `limitation`, `defaut`, `annotation` | info | ligne dégradée, en défaut, annotée |
| `consigne` | info | ligne ouverte ayant des contraintes d'exploitation écrites (`contraintes_texte`) |
| `bouclage` | info | bouclage fermé en simulation : le réseau est maillé |

Une contrainte `n1` indique aussi **le second ouvrage dont la perte couperait le poste** (champ `details`) et, si la donnée existe, la capacité de reprise.

### Explorer (lecture seule) et Simulation
Les deux onglets partagent la même carte. L'**Explorer** montre le réseau de référence (historique, travaux prévus) sans aucun bouton de manœuvre ; depuis une popup, « Ouvrir dans Simulation » préremplit un essai à la même date. L'onglet **Simulation** (cadre bleu) a **sa propre date** et ses hypothèses (`out`) ; quitter la Simulation ne change pas l'Explorer. Exception volontaire : la case « Afficher la stratégie retenue » (désactivée par défaut) superpose dans l'Explorer la stratégie confirmée, signalée par un bandeau vert « 📌 Stratégie retenue affichée » avec un bouton « Masquer » ; elle n'est pas mise dans l'URL. **Règle d'or** : aucune simulation n'écrit dans `substations`, `lines` ou `line_events` (test `test_propose.py`).

Le paramètre `out` de `/api/state` accepte : un identifiant de ligne, `BUS:<poste>` (jeu de barres 90 kV : toutes les lignes du poste sont ouvertes), `TR:<poste>:<transformateur>` (le poste ne délivre plus que la puissance des transformateurs restants) et `CLOSE:<ligne>` (fermeture d'un bouclage normalement ouvert).

### Suggestions de bouclage (`loops.py`)
`suggest(conn, t, out)` cherche des bouclages à fermer quand le réseau a un problème (poste non alimenté, délestage, surcharge, charge élevée) ou quand la production locale dépasse le seuil `close_above_mw` d'un bouclage. Chaque bouclage ouvert est fermé en simulation et comparé à l'état de départ, les deux avec les transits estimés (DC). Il est **proposé** s'il réalimente un poste, réduit le délestage, soulage une ligne chargée (au moins 5 points de moins) ou répond à la règle de production, et s'il ne crée aucune contrainte critique sur un ouvrage qui n'en avait pas. Les effets et les points de vigilance (nouvelles alertes, lignes déjà chargées qui le seraient davantage) sont listés. **La base n'est jamais modifiée et la décision reste à l'opérateur.**

### Stratégies : scénarios de simulation multiples (`scenarios.py`)
Dans l'onglet Simulation, l'utilisateur enregistre plusieurs simulations (les **stratégies**, tableau sous la carte) (chacune = un nom + une liste d'ouvrages modifiés, mêmes identifiants que `out`), **indépendantes** les unes des autres. `compare(conn, t, scenarios)` calcule chaque scénario **à la même date** (celle affichée dans l'onglet Simulation), et la **référence** = le même instant sans simulation (travaux et historique inclus). Transits estimés (DC) partout, pour comparer à l'identique. Pour chaque scénario : indicateurs (postes non alimentés, déficit de reprise HTA, MW non desservis, surcharges, postes en N-1 non garanti, robustesse, ligne la plus chargée, contraintes critiques), écart avec la référence, postes coupés / réalimentés / qui perdent le N-1, nouvelles contraintes. Un **meilleur score** indicatif est donné seulement s'il n'y a pas d'égalité (ordre : postes coupés, puis déficit HTA, puis MW non desservis, puis surcharges, puis N-1). Lecture seule : la base n'est jamais modifiée.

Chaque scénario liste aussi les **transits qui changent le plus** par rapport à la référence (`flow_changes` : MW avant → après et charge après, ligne par ligne, variations d'au moins 1 MW, 6 lignes au plus).

### Proposer une stratégie (`propose.py`)
`propose(conn, t, out)` part de la simulation en cours (`out`, éventuellement vide) à l'instant `t`. Candidats : fermer 1 à 3 bouclages ouverts ; quand des postes sont coupés, refermer aussi un ouvrage ouvert dans la simulation (jamais un ouvrage consigné par l'historique ou les travaux). Au plus 80 candidats, du plus simple au plus complexe, chacun calculé avec les transits estimés (DC). Un candidat est **rejeté** s'il crée une contrainte critique sur un ouvrage qui n'en avait pas. Il est **accepté** s'il améliore strictement (dans l'ordre) postes coupés, déficit de reprise HTA, MW non desservis, surcharges ; ou, à égalité, s'il soulage une ligne très chargée (au moins 5 points) sans en charger une autre, ou répond au seuil de production `close_above_mw` d'un bouclage. Le N-1 sert seulement à départager : fermer un bouclage réduit presque toujours le nombre de postes en N-1, ce qui ne suffit pas à justifier une manœuvre. Le meilleur candidat (moins de manœuvres à gain égal) est renvoyé avec ses **raisons** ; le navigateur le crée en brouillon « Proposition graphe ». Rien n'est écrit et aucun ouvrage n'est créé.

**Avec l'IA** (`ai=true`, quand le serveur a une clé `OPENROUTER_API_KEY` ou `OPENAI_API_KEY`) : `ai.py` envoie au fournisseur une description compacte de l'état (postes, lignes, transits, contraintes, simulation en cours, bouclages dont le seuil de production est atteint ; identifiants et noms, sans coordonnées) et la **liste fermée des manœuvres autorisées** : `CLOSE:<bouclage>`, `UNDO:<changement de la simulation>`, `OPEN:<ligne en service>`. La réponse suit un schéma JSON strict dont les manœuvres sont une énumération : l'IA ne peut pas inventer d'ouvrage. Elle renvoie au plus 3 stratégies avec une analyse et une justification en français. **Chaque stratégie est simulée par `propose.evaluate`, avec exactement les mêmes règles** que les candidats du graphe ; une stratégie rejetée l'est avec son motif (« crée une contrainte critique : … », « n'améliore pas l'état »). La meilleure stratégie vérifiée l'emporte sur celle du graphe à score égal ou meilleur. Sans clé, en cas d'erreur, de délai dépassé ou de limite d'appels, le graphe répond seul et le motif est affiché. L'IA n'est appelée que s'il y a quelque chose que les règles pourraient accepter (poste coupé, délestage, surcharge, ligne très chargée, seuil de production atteint) : le N-1 seul ne déclenche pas d'appel payant. Une réponse coupée, vide ou illisible (fréquent avec les modèles gratuits) est redemandée une fois (`ai.retries`). Avec l'IA, la réponse contient aussi `graph`, le résultat de la recherche sur le graphe seule : la fenêtre de proposition l'affiche dans « Ce que propose la recherche sur le graphe » (« même manœuvre que l'IA », ou ses chiffres et un bouton « Ajouter au tableau » quand l'IA l'a emporté).
### Prévision et optimisation du réseau (`weekplan.py`)
`POST /api/forecast/plan {start, end}` (un an au plus, lecture seule) découpe la période en semaines ISO. Pour chaque semaine :
- **Instants évalués** : la pointe de chaque jour (heure du maximum de `analysis.hour_profile`, 19 h) et chaque instant où le réseau change dans la semaine : début et fin des travaux (pour une consignation journalière, chaque début et chaque fin de fenêtre), mises en service et déposes, début et fin d'une production. La demande est celle de `full_state` à cet instant : pointe hebdomadaire Q80 du classeur EDF (appliquée toute la semaine), profil horaire × mensuel du jeu démo. Aucune mesure horaire n'est inventée. Deux instants au même réseau et à la même demande ne sont calculés qu'une fois (signature de l'état).
- **Référence** : le réseau de l'instant sans simulation (travaux et mises en service programmés). Ses contraintes (N-1 compris) sont listées comme **risques de la semaine** dès le calcul. La semaine demande un changement si un instant a un problème qu'une manœuvre peut traiter (poste coupé, délestage, surcharge, charge élevée) ou atteint le seuil de production d'un bouclage.
- **Variantes** : fermer 1 à 3 bouclages ouverts dans la semaine (les candidats de `propose.py`), 12 au plus, plus « aucun changement ». Jamais d'annulation d'un défaut ou d'un chantier, jamais d'ouvrage créé.
- **Validation** (`propose.judge`, mêmes règles que « Proposer une stratégie ») : à **chaque** instant évalué, aucune nouvelle contrainte critique et pas moins bon sur les critères principaux ; à un instant au moins, une amélioration. Une amélioration à la pointe ne compense jamais une contrainte critique nouvelle ailleurs dans la semaine.
- **Classement** : valeur la plus défavorable de la semaine pour postes non alimentés, déficit de reprise HTA, MW non desservis, surcharges, puis leur somme sur les instants, puis le moins de changements par rapport à la semaine précédente, le moins de manœuvres, puis le N-1 (il ne justifie pas à lui seul une manœuvre de plus). Résultat présenté comme la « meilleure configuration testée ».
- Transits : estimation DC pour la référence et chaque variante (mêmes instants, même demande, même méthode).

Le panneau `weekplan.ts` (bouton « Prévision », onglet Simulation) affiche la frise ; un clic sur une semaine montre sur la carte de Simulation l'instant le plus contraignant (`map_at`, à la minute près) avec la référence ou la configuration recommandée, comme un essai : aucune stratégie enregistrée, ni le réseau de référence, ni le planning ne changent. Un an sur le jeu démo : environ 3 s.

### Avant / après une modification ponctuelle
Quand l'utilisateur ouvre ou referme un ouvrage, la popup « Impact » compare l'état **avant** et **après** à la même date (seule la modification change) : contraintes nouvelles ou levées, puis les **transits qui changent le plus** (avant → après). Les transits mesurés n'existent que pour le réseau réel : si l'un des deux états en contient, l'Explorer redemande cet état avec `estimate=true`, pour comparer deux estimations DC.

### Schéma HTA d'un poste isolé (`schema.ts` : `htaSvg`)
Affiché **seulement quand un poste est coupé du réseau 90 kV** (fiche du poste, popup, vue Schéma & export, rapport Word) : jeu de barres 90 kV hors tension, transformateurs sans tension, jeu de barres 20 kV, postes voisins encore alimentés qui reprennent la charge par le réseau HTA (liens pointillés, distance), bilan charge à reprendre / capacité de reprise de la saison / déficit. Les postes voisins sont ceux de `constraints.hta_neighbours` ; le réseau HTA lui-même n'est pas modélisé.

Les stratégies et le choix **confirmé** (au plus une : la « stratégie retenue ») sont gardés dans le navigateur (`localStorage`) : tant qu'aucune n'est confirmée, ce sont des hypothèses à comparer. Nombre maximal : `analysis.max_scenarios`.

### Dashboard administrateur (`admin_network.py`, `grid_planner.py`)
Seul l'onglet **Dashboard** écrit `substations` et `lines`. Chaque écriture est datée (`commissioned_at` / `decommissioned_at` : états `projet` / `deposee`) et journalisée dans `admin_audit` (instantané avant / après pour pouvoir **annuler** / **rétablir**). `POST /api/admin/undo` inverse la dernière écriture non annulée ; `POST /api/admin/redo` la rétablit ; une nouvelle écriture abandonne la branche rétablir. Pas de suppression physique s'il existe un historique (`line_events`) ou, pour un poste, des lignes (409 : « Déposer l'ouvrage plutôt que le supprimer »).

`POST /api/admin/substations/{id}/suggest-connection` cherche, parmi les k postes en service les plus proches (`planner.neighbours`, `planner.max_km`) : une antenne, une double antenne, une entrée en coupure (la ligne A–B proche est déposée, remplacée par A–N et N–B). Chaque candidat est évalué dans un `SAVEPOINT` annulé (`full_state`, pas d'écriture). Rejet si contrainte critique nouvelle (`loops._new_critical`) ou si les 4 premières clés de `RANK_KEYS` se dégradent. Classement : poste `securise`, puis `RANK_KEYS`, puis (à égalité) conserver les lignes existantes, coût indicatif, nombre de lignes, charge max, ids. Les 3 meilleures options sont renvoyées ; « Appliquer cette option » **revalide** côté serveur puis écrit en une transaction. Ce n'est pas une étude de raccordement.

### Comparaison de deux dates (`/api/compare`)
Les états A et B sont calculés indépendamment avec les mêmes règles (historique si t ≤ maintenant, programme de travaux sinon). La réponse liste les lignes dont l'état change, les postes dont la sécurité change et l'écart de chaque indicateur. Les **raccourcis** avant / après dépendent du jeu chargé et sont écrits à l'import dans `dataset_info.compare_presets` :
- démo (`seed.py`) : veille / jour du conflit P07, été avant / pendant la rénovation IC-B, avant / après la ligne T3 – T2, tempête 2025 ↔ même jour 2027 ;
- classeur EDF (`import_reference.py`) : passé ↔ futur au même jour calendaire, veille ↔ premier jour de travaux, pointe d'hiver ↔ été de l'année historique.

### Contre-expertise « Red Team » (`review.py`, `review_report.py`, `extsrc.py`, `weather.py`, `fire.py`, `terrain.py`, `roads.py`, `review.ts`)
`POST /api/review {at, name, out}` (lecture seule, déterministe, sans IA) ne calcule pas une nouvelle réponse : il **remet en cause l'étude** de la stratégie sélectionnée (`out` = ses manœuvres, `at` = sa date) et dit quelles preuves soutiennent ou affaiblissent sa conclusion. Les détecteurs réutilisent les moteurs existants :
- **robustesse** : la même étude recalculée avec une seule hypothèse modifiée (`review.stress`), via `full_state(tweak=…)` (en mémoire) ;
- **modèle contre mesures** : transits DC comparés aux transits mesurés (même instant, ou même jour et heure d'une année mesurée) ;
- **N-1** : postes à un seul chemin dans l'étude (analyse topologique), comparés au même instant sans la stratégie ;
- **reprise HTA** : poste coupé sans valeur de reprise (preuve manquante), reprise partielle (problème vérifié), reprise à `hta_margin_pct` près (hypothèse) ;
- **travaux programmés** : moteur de conflits `risks.scan` sur ± `overlap_days` jours autour de l'étude (seuls les travaux responsables) ;
- **qualité des données** : capacités estimées sur lignes chargées, réactance par défaut sur les lignes que l'étude sollicite, absence de calcul AC, bouclage fermé sans vérification ;
- **sources externes**, appelées par le serveur, en parallèle, dans un budget de `external_budget_s` secondes (une source non prête est déclarée « récupération en cours », son téléchargement continue en arrière-plan) et mises en cache dans `data/cache/` (`extsrc.cached`, avec l'heure de récupération) :
  - `weather.py` : **Open-Meteo**, prévision (≤ 16 jours) et réanalyses ERA5 (jour observé, normales de la période) aux points régionaux de la config ;
  - `fire.py` : **Copernicus EFFIS**, couche WMS `mf010.fwi` ; l'interrogation ponctuelle d'EFFIS renvoie un gabarit vide (testé), donc l'image de l'indice est demandée pour l'emprise de l'île et la classe de danger (6 classes de la légende) est lue au pixel du poste, localement (décodeur PNG en bibliothèque standard). Données disponibles d'environ deux ans en arrière à trois jours en avant ; au-delà, même jour calendaire des années passées ; image vide = « sans donnée », jamais « faible » ;
  - `terrain.py` : **Copernicus DEM GLO-90** via l'API Elevation d'Open-Meteo, grille de points couvrant la tuile de 0,05° du poste (jamais le poste lui-même), point de grille le plus proche et relief alentour ;
  - `roads.py` : **OpenStreetMap** via Overpass, routes de la tuile de 0,05° du poste, distance à la route carrossable et à la piste les plus proches calculée localement ; nouvel essai court si le serveur public est saturé.
Constats de trois types seulement : `verifie` (A. problème vérifié), `hypothese` (B. hypothèse à revoir), `manquant` (C. preuve manquante). Chacun porte : titre, priorité (si justifiée), explication, éléments et période concernés, preuves, source (nom, adresse, nature, période, maille, date de récupération), **règle de détection**, limites, information manquante, vérification humaine recommandée, et les postes / lignes à mettre en évidence **seulement si l'association spatiale est justifiée** (résultat électrique, valeur lue au poste) : une valeur météo ou feu n'est jamais attribuée à une ligne (tracé réel inconnu). Un constat n'existe que si sa règle se déclenche. La réponse contient aussi les **observations externes** (source, adresse, récupération, date observée ou prévue, lieu ou maille, résolution, nature), l'état de chaque source, la version des données (jeu, dernier import) et les limites. Pas de score global.
`POST /api/review/report` recalcule la revue et produit le **rapport Word** (`review_report.py`, python-docx) avec les décisions de l'ingénieur envoyées par le navigateur (à examiner, vérifié, limitation acceptée, non applicable + justification) ; ces décisions sont gardées dans le navigateur et ne modifient ni le réseau ni la simulation.

### Relief 3D (`view3d.ts`, `relief.ts`)
Bouton « 3D relief » sur la carte : vue **MapLibre GL** inclinable (relief + ombrage depuis les tuiles d'altitude ouvertes Terrarium, réseau de la date drapé sur le relief, étiquettes de poste avec altitude DEM approximative, sélectionnables au clic et au clavier). MapLibre (~290 ko compressés) est dans un **fichier séparé chargé à la demande** (`import()` dynamique), préchargé quand le navigateur est inactif : la page 2D ne grossit pas (≈ 84 ko compressés). Le réseau s'affiche dès que le style est prêt, sans attendre les tuiles du relief.
**Salle de contrôle** (même vue) : empreintes de bâtiments OpenStreetMap à plat (tuiles vectorielles OpenFreeMap, `relief.buildings_url`, zoom ≥ 14) ; aucune hauteur n'est dessinée, car `render_height` est une approximation sans provenance vérifiable par bâtiment. Postes, centrales et lignes utilisent uniquement les coordonnées et géométries du jeu affiché : aucun bloc de poste, pylône, conducteur ou détail d'installation n'est synthétisé. Un clic sur un poste rapproche la caméra de son point source. Les altitudes et points hauts issus du DEM sont signalés comme approximatifs (résolution d'environ 220 m au zoom de calcul par défaut), les coordonnées électriques source restent inchangées. Les tirets animés suivent le **sens du transit** (géométrie orientée par le signe de `flow_mw`) ; l'animation s'arrête en l'absence de flux visible, lorsque la couche est masquée, l'onglet inactif ou la vue détruite. Bandeau des indicateurs de l'état affiché (production, consommation, non desservi, postes coupés, surcharges, robustesse N-1), lignes les plus chargées, journal (contraintes critiques, étapes de la contre-expertise). Le bouton « Lancer la contre-expertise » appelle `POST /api/review` sur l'étude affichée (`out` de la Simulation) : chaque constat porte une étiquette courte (`tag`) et les lignes / postes concernés (`line_ids`, `substation_ids`, y compris ceux que les tests de robustesse font basculer) ; la vue les signale par des bulles et un halo. Aucune valeur inventée : pas de tension, fréquence ni mesure qui n'existe pas dans les données. Aucun nom de lieu n'est attaché aux postes.
`relief.ts` lit les tuiles d'altitude au zoom `relief.dem_zoom` dans le navigateur, calcule l'altitude de chaque poste et le **point haut** de chaque ligne (échantillonnage tous les `sample_km` le long du tracé), puis les risques : **givre / neige** (ligne aérienne au-dessus de `icing_altitude_m` pendant les mois d'hiver, critique si c'est une ligne critique N-1) et **accès difficile** (poste au-dessus de `access_altitude_m`, aggravé s'il est en N-1 non garanti ou non alimenté). Les altitudes sont mises en cache dans `localStorage` (clé = source, zoom, pas) : les ouvertures suivantes ne téléchargent plus rien pour le calcul. Le serveur ne fait qu'exposer la section `relief` de la configuration (`/api/config`).

### Conflits de consignation (`risks.py`)
À chaque instant où le programme change, l'état **avec** travaux est comparé à l'état **sans** travaux. Un risque est retenu si la sécurité d'un poste se dégrade, si une surcharge apparaît ou si la Corse perd tout import. Seuls les chantiers réellement responsables sont cités (on les rétablit un par un). `suggest_shift()` essaie des décalages de ±N jours dans un `SAVEPOINT` SQLite annulé ensuite : **la base n'est jamais modifiée**.

## Frontend (`frontend/src/`)

TypeScript sans framework + Vite + Leaflet. Un module par vue.

| Module | Rôle |
|---|---|
| `main.ts` | démarrage, lecture de la configuration, onglets, URL partageable (`mode`, `t`, `layers`, `out` en Simulation ; un ancien lien Explorer avec `out` ouvre la Simulation), thème clair/sombre |
| `api.ts` | appels à l'API (demande la clé d'API si le serveur l'exige) |
| `types.ts` | types identiques au JSON de l'API |
| `layers.ts` | couches activables (liste et valeurs par défaut issues de la configuration) |
| `mapview.ts` | carte Leaflet : lignes, postes, transits fléchés, marqueurs de contraintes, popups |
| `schema.ts` | **génération SVG** : schéma unifilaire d'un poste, **schéma HTA (20 kV) d'un poste isolé**, schéma du réseau, conversion PNG |
| `dashboard.ts` | onglet **Dashboard** (admin) : date / KPI / fiche dans la barre latérale ; double-clic (ou clic droit) sur la carte ouvre un popup de création de poste ; Annuler / Rétablir (Ctrl+Z) ; proposition de raccordement (aperçu en pointillés, rien n'est écrit avant « Appliquer ») |
| `explore.ts` | vue carte en deux modes : **Explorer** en lecture seule (curseur temporel, lecture, contraintes, suggestions de bouclage, « Ouvrir dans Simulation », copier le lien, réinitialiser la vue) et **Simulation** (sa propre date, ouverture et fermeture d'ouvrages, popup d'impact) |
| `review.ts` | **espace d'investigation de la contre-expertise**, ancré à droite (la carte reste visible) : constats A / B / C, détail avec preuves, source, règle, limites et vérification, localisation sur la carte (2D ou 3D), décision de l'ingénieur, synthèse des preuves, observations externes, tests, export Word |
| `view3d.ts` | **vue 3D relief** (MapLibre GL, chargée à la demande) : relief, réseau drapé, liste des risques cliquable, popups altitude |
| `relief.ts` | altitudes depuis les tuiles Terrarium (cache navigateur) et **risques liés au relief** (givre, accès) |
| `scenarios.ts` | tableau des **stratégies** sous la carte (Simulation) : nouvelle, enregistrer l'état, dupliquer, renommer, supprimer, indicateurs automatiques, comparaison côte à côte (tableau + schémas), « Proposer une stratégie », stratégie retenue |
| `weekplan.ts` | panneau « Prévision et optimisation du réseau » (bouton « Prévision », Simulation) : période, frise des semaines, bascule référence / configuration recommandée, détail (changements, dates d'effet, indicateurs avant / après, raison, risques) |
| `compare.ts` | vue Comparer (deux cartes synchronisées, lignes qui changent surlignées en violet, écarts, raccourcis avant / après) |
| `planning.ts` | vue Planning & risques (import, conflits, Gantt, décalage) |
| `schemaview.ts` | vue Schéma & export (SVG, PNG, Word) |

Les schémas SVG sont générés à partir de l'état renvoyé par l'API : aucun dessin à maintenir à la main. Pour le rapport Word, le navigateur convertit les SVG en PNG et le serveur assemble le document (python-docx).

## API REST (extrait, documentation interactive sur `/docs`)

| Méthode | Chemin | Description |
|---|---|---|
| GET | `/api/config` | paramètres publics (sans secret) |
| GET | `/api/meta` | bornes temporelles, jalons, dernier import, date d'ouverture et raccourcis de comparaison du jeu chargé |
| GET | `/api/state?at=&out=&estimate=` | état complet à une date, lignes `out` ouvertes en simulation ; `estimate=true` : transits estimés (DC) même là où des mesures existent |
| GET | `/api/compare?t1=&t2=` | deux états + différences |
| GET | `/api/events`, `/api/lines/{id}/events` | événements |
| GET | `/api/forecast/risks`, `/api/forecast/suggest?work_ref=` | conflits, proposition de décalage |
| GET | `/api/loops/suggest?at=&out=` | suggestions de bouclage à fermer (aide à la décision, lecture seule) |
| POST | `/api/scenarios/compare` | plusieurs stratégies à la même date, comparées à la référence (lecture seule, sans clé) |
| POST | `/api/strategies/propose` | manœuvres qui améliorent l'état à une date, au-dessus de la simulation `out` ; `ai=true` : stratégies de l'IA vérifiées par le simulateur (lecture seule ; clé d'API exigée pour l'IA si `HTB_API_KEY` est définie) |
| POST | `/api/forecast/plan` | prévision semaine par semaine sur une période (un an au plus) : risques du réseau de référence et meilleure configuration testée de bouclages par semaine (lecture seule) |
| POST | `/api/auth/login` `/logout` | session admin (cookie HttpOnly, `SameSite=Strict`) |
| GET | `/api/auth/me` | rôle de la session (`admin` ou `null`) |
| POST/PATCH/DELETE | `/api/admin/substations`, `/api/admin/lines` | CRUD daté des ouvrages (admin) |
| POST | `/api/admin/substations/{id}/suggest-connection` | proposition de raccordement (lecture seule) |
| POST | `/api/admin/substations/{id}/apply-connection` | applique une option revalidée (écriture + audit) |
| GET | `/api/admin/history` | dernière action annulable / rétablissable (admin) |
| POST | `/api/admin/undo` `/redo` | inverse ou rétablit la dernière écriture Dashboard (admin, journalisé) |
| POST | `/api/forecast/import` | import d'un programme (protégé si une clé est configurée) |
| POST | `/api/export/docx` | rapport Word (lecture seule : ne modifie rien, taille des images bornée) |
