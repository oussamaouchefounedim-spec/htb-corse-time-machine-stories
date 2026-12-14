# Configuration

Tout le paramétrage est dans **`config/app.config.json`** : aucune modification du code n'est nécessaire.
Après une modification, **redémarrer le backend** (`docker compose restart backend`, ou relancer uvicorn), puis recharger la page.
Une clé absente reprend sa valeur par défaut (`backend/app/config.py`, `DEFAULTS`) : on peut donc n'écrire que ce qui change.

Pour utiliser un autre fichier : variable d'environnement `HTB_CONFIG=/chemin/vers/fichier.json`.

## Sections

### `app`: identité de l'application
| Clé | Exemple | Effet |
|---|---|---|
| `title`, `subtitle` | `"HTB Corse · Time Machine"` | titre de l'en-tête et de l'onglet du navigateur ; le sous-titre est dans l'infobulle du titre |
| `logo` | `"/brand/logo.png"` | chemin dans `frontend/public/` ; vide = pas de logo |
| `default_theme` | `"dark"` / `"light"` | thème au premier lancement (l'utilisateur peut basculer) |
| `demo_badge` | `"Données de démonstration anonymisées"` | mention de démonstration, affichée dans l'infobulle du titre (plus de badge dans la barre) |

### `data`: emplacement des données (chemins relatifs à la racine du dépôt)
| Clé | Effet |
|---|---|
| `network_dir` | dossier de `substations.json` et `lines.json` |
| `forecast_file` | programme de travaux chargé par `seed.py` |
| `history_start` | début de l'historique simulé |
| `transits_db` | base des transits mesurés (surchargée par `HTB_TRANSITS_DB`) |
| `transits_history_days` | nombre de jours de mesures générés pour la démo |
| `dataset` | `auto` (classeur EDF s'il est présent, sinon démo), `reference` ou `demo` |
| `reference_file` | chemin du classeur de référence EDF (défaut `data/private/…`, non versionné) |

### `reference`: hypothèses pour le classeur EDF
Le classeur ne contient pas ces informations : elles sont donc paramétrables et **à valider avec EDF**.
| Clé | Défaut | Effet |
|---|---|---|
| `label` | « Jeu de référence EDF (anonymisé) » | texte du badge |
| `sources` | 9 postes sans consommation (dont `PosteX1`) | postes qui produisent : `{"Poste16": {"kind": "centrale", "source_mw": 80}}` |
| `default_source_mw` | 80 | puissance d'une source sans valeur |
| `capacity_factor`, `min_capacity_mw` | 2,0 / 60 | capacité d'une ligne = max(transit maximal mesuré en 2025 × facteur, minimum) |
| `parallel_offset_deg` | 0,004 | écart graphique entre les circuits `_A` et `_B` |
| `positions` | `{}` | coordonnées `[lat, lon]` d'un poste absent de la feuille `postes`, ex. `{"PosteX1": [42.1, 9.2]}` ; sinon il est placé à côté d'un voisin |
| `bouclages` | 3 bouclages fictifs | lignes normalement ouvertes ajoutées par l'équipe : `[{"from": "Poste19", "to": "Poste20", "close_above_mw": 450}]` ; `capacity_mw` facultatif (défaut `min_capacity_mw`) ; `close_above_mw` = production locale au-delà de laquelle la fermeture est suggérée |

### `time`
`now` : fige « maintenant » (ex. `"2026-12-11T15:30"` pour la soutenance), `null` = horloge réelle. La variable `APP_NOW` est prioritaire.

### `map`
`bounds` (emprise initiale), `tiles_url` et `tiles_attribution` (fond de carte, par ex. un serveur de tuiles interne), `labels_min_zoom` (zoom à partir duquel les noms s'affichent).
`decluttering` règle le regroupement des postes et le placement des libellés en pixels écran. Les valeurs ci-dessous sont des paramètres initiaux ; elles restent à recalibrer sur des benchmarks représentatifs.

| Clé | Défaut | Rôle |
|---|---:|---|
| `cluster_radius_px` | `38` | rayon écran utilisé pour regrouper les marqueurs proches ; aucun attribut réseau n'est fusionné |
| `zoom_overview_max`, `zoom_detail_min` | `8.5`, `10.5` | bornes de zoom des modes intelligents : vue d'ensemble, priorité aux sources et éléments en difficulté, puis détails |
| `max_labels_per_viewport` | `40` | budget initial de libellés secondaires dans une vue |
| `collision_padding_px` | `4` | espace minimal autour d'un libellé |
| `label_debounce_ms` | `120` | délai après un mouvement de carte avant de recalculer la disposition |
| `default_display_mode` | `"intelligent"` | mode initial ; l'utilisateur peut choisir intelligent, simplifié, détaillé ou personnalisé |
| `label_priority` | critique `1000`, attention `400`, source `250`, standard `100` | ordre de placement ; les alertes critiques restent signalées même lorsque les libellés secondaires sont masqués |
Si vous changez de serveur de tuiles en Docker, ajoutez son domaine à `img-src` **et** `connect-src` dans `frontend/nginx.conf` (politique de sécurité du contenu ; la vue 3D charge les tuiles avec `fetch`).

### `review` : Contre-expertise d'une stratégie
**Seuils = hypothèses de l'équipe**, pas des règles EDF.

| Clé | Défaut | Rôle |
|---|---|---|
| `stress` | capacités `-20`, consommation `+10`, reprise HTA `-10` (%) | variations des tests de robustesse ; une seule hypothèse change à la fois |
| `high_loading_pct` | `80` | au-delà, une ligne chargée est signalée comme jugée sur une capacité estimée |
| `hta_margin_pct` | `15` | marge de reprise HTA en dessous de laquelle la conclusion dépend de l'hypothèse de charge |
| `measured_gap_pct`, `measured_gap_mw` | `30`, `10` | écart modèle / mesures jugé important (les deux conditions) |
| `weather_enabled`, `weather_url` | `true`, Open-Meteo archive | contexte météo (réanalyses, sans clé) ; `false` = pas d'appel externe |
| `weather_points` | Nord, Centre, Ouest, Sud | **seuls points envoyés** au service météo ; chaque poste est rattaché au plus proche, localement |
| `climatology_years`, `window_days` | `5`, `7` | normales sur les 5 dernières années complètes, ± 7 jours autour de la date |
| `gust_kmh`, `snow_cm`, `frost_c`, `vigilance_freq` | `70`, `1`, `-2`, `0.2` | seuils de rafales, neige, gel ; un point de vigilance apparaît si le seuil est dépassé sur au moins 20 % des jours |
| `timeout_s` | `60` | délai maximal d'un appel externe (le premier téléchargement météo prend ~20 s ; il est fait au démarrage puis gardé en cache) |
| `external_budget_s` | `20` | temps maximal d'attente des sources externes pendant une revue ; une source plus lente est déclarée « récupération en cours » et continue en arrière-plan |
| `forecast_url` | API de prévision Open-Meteo | prévision du jour étudié s'il est à moins de 16 jours |
| `user_agent` | `htb-corse-prototype/0.1 (demonstrateur)` | identifiant neutre envoyé aux services publics (Overpass refuse les clients anonymes) ; aucune donnée personnelle |
| `overlap_days` | `2` | fenêtre (± jours) de recherche des chevauchements de travaux autour de l'étude |
| `fire_enabled`, `fire_url`, `fire_layer` | `true`, WMS EFFIS, `mf010.fwi` | danger d'incendie (indice forêt-météo FWI, Copernicus EFFIS) |
| `fire_bbox`, `fire_px_deg` | emprise de la Corse, `0.01` | **seule zone envoyée** à EFFIS ; finesse de lecture de l'image |
| `fire_forecast_days`, `fire_years` | `10`, `3` | au-delà de cette échéance, même jour des 3 dernières années (EFFIS publie ~2 ans d'historique) |
| `fire_high_class`, `fire_severe_class` | `3` (élevé), `4` (très élevé) | classe à partir de laquelle un constat apparaît / devient prioritaire |
| `terrain_enabled`, `terrain_url`, `terrain_tile_deg`, `terrain_step_deg` | `true`, API Elevation Open-Meteo, `0.05`, `0.005` | altitude Copernicus DEM : grille de 10 × 10 points par tuile de ≈ 5 km (la position du poste n'est pas envoyée) |
| `roads_enabled`, `roads_url`, `roads_tile_deg` | `true`, Overpass, `0.05` | routes OpenStreetMap de la tuile du poste |
| `road_far_m`, `access_altitude_m` | `500`, `600` | un poste fragile pendant l'étude avec une route carrossable cartographiée au-delà de 500 m (250 m au-dessus de 600 m d'altitude) donne un constat d'accès |

### `relief` : vue 3D et risques liés au relief
Bouton « 🏔 3D relief » de la carte (Explorer et Simulation). **Les seuils sont une hypothèse de l'équipe, pas une donnée EDF.**

| Clé | Défaut | Rôle |
|---|---|---|
| `enabled` | `true` | affiche le bouton 3D |
| `imagery_url`, `imagery_attribution` | Esri World Imagery (sans clé) | fond **satellite** de la vue 3D, en couleurs réelles (forêts, maquis, neige) ; si l'adresse change, mettre à jour `img-src` et `connect-src` de `frontend/nginx.conf` |
| `buildings_url` | OpenFreeMap (`https://tiles.openfreemap.org/planet`, sans clé) | empreintes OpenStreetMap affichées à plat à partir du zoom 14 ; la hauteur `render_height` des tuiles est une approximation sans provenance individuelle vérifiable et n'est donc pas rendue ; vide = pas de bâtiments ; si l'adresse change, mettre à jour `connect-src` de `frontend/nginx.conf` |
| `default_basemap` | `"satellite"` | fond affiché à l'ouverture de la 3D : `satellite` ou `plan` (OpenStreetMap) ; le choix de l'utilisateur est ensuite gardé dans le navigateur |
| `dem_url`, `dem_attribution` | tuiles Terrarium (AWS Open Data, sans clé) | source d'altitude (PNG encodé `(R × 256 + G + B / 256) − 32768`) ; si elle change, mettre à jour `img-src` et `connect-src` de `frontend/nginx.conf` |
| `dem_zoom` | `9` | zoom des tuiles lues pour calculer les altitudes (≈ 220 m par pixel ; 6 tuiles pour la Corse). Les altitudes calculées sont gardées dans le navigateur |
| `dem_max_zoom` | `11` | finesse maximale du relief affiché (plus haut = plus net, plus de tuiles) |
| `exaggeration`, `pitch` | `1.5`, `60` | exagération verticale du relief, inclinaison initiale (degrés) |
| `icing_altitude_m` | `800` | **givre / neige** : ligne aérienne dont le point haut dépasse ce seuil pendant `analysis.winter_months` → alerte (critique si sa perte isole un poste) ; hors hiver → info |
| `access_altitude_m` | `600` | **accès difficile** : poste au-dessus de ce seuil → info (alerte s'il est en N-1 non garanti, critique s'il est non alimenté) |
| `sample_km` | `0.5` | pas d'échantillonnage du tracé pour trouver le point haut d'une ligne |

### `statuses`: états des lignes
Pour chaque état (`en_service`, `degrade`, `consignee`, `defaut`, `projet`, `deposee`, `simulee`, `ouverte` = bouclage ouvert en exploitation normale) : `label` et `color`. Utilisés par la carte, la légende, les popups, les schémas SVG et les exports.

### `layers`: couches de la carte
Pour chaque couche (`lignes`, `postes`, `noms`, `transformateurs`, `transits`, `contraintes`, `annotations`, `fragilites`) : `label` et `visible` (état par défaut). Le choix de l'utilisateur est ensuite mémorisé dans son navigateur.

### `analysis`: seuils et hypothèses de calcul
| Clé | Défaut | Effet |
|---|---|---|
| `overload_pct` | 100 | seuil de **surcharge** (contrainte critique) |
| `high_load_pct` | 90 | seuil de **charge élevée** (alerte) |
| `import_dispatch_pct` | 85 | part de la capacité des interconnexions utilisée pour l'import |
| `reactance_ohm_per_km` | 0,4 | réactance linéique pour la répartition DC |
| `hour_profile` | 24 valeurs | consommation relative à la pointe, heure par heure (jeu démo ; pas pour la consommation hebdomadaire du classeur EDF, sauf si `weekly_load_continuous` = false) |
| `month_profile` | 12 valeurs | coefficient saisonnier (pointe d'hiver, pic touristique d'été) ; ignoré quand la consommation hebdomadaire est connue |
| `winter_months` | 11, 12, 1, 2, 3 | mois où s'applique la capacité de reprise « hiver » |
| `transformer_power_factor` | 0,95 | MW délivrables par MVA de transformateur, quand des transformateurs sont ouverts |
| `hta_neighbours`, `hta_max_km` | 2 / 40 | reprise HTA (20 kV) d'un poste coupé : nombre de postes voisins encore alimentés retenus, distance maximale |
| `weekly_load_continuous` | true | classeur EDF : la consommation de la semaine (pointe soir Q80) s'applique **en continu** à toute la semaine (règle métier). `false` = modulée par `hour_profile` |
| `max_scenarios` | 6 | nombre maximal de stratégies de l'onglet Simulation (tableau sous la carte, comparaison côte à côte) |

### `line_types`: catalogue des lignes (Dashboard)
Pour chaque type (`aerien`, `souterrain`, `sous-marin`, `hvdc`) : `label`, `voltages_kv` proposées, `capacity_mw` par défaut (80), `reactance_ohm_per_km` (`null` = valeur globale `analysis.reactance_ohm_per_km`, pour ne pas changer les transits du jeu démo), `cost_keur_per_km` (indicatif, sert seulement à classer les propositions de raccordement).

### `planner`: proposition de raccordement
| Clé | Défaut | Effet |
|---|---|---|
| `neighbours` | 5 | nombre de postes en service les plus proches examinés |
| `max_km` | 60 | rayon de recherche (km à vol d'oiseau) |
| `detour_factor` | 1,15 | longueur d'une nouvelle ligne = distance haversine × ce facteur |

### `risks`
`max_shift_days` : amplitude maximale (en jours) des décalages proposés pour un chantier.

### `security`
| Clé | Effet |
|---|---|
| `api_key` | si renseignée, l'import du programme exige l'en-tête `X-API-Key` (le navigateur la demande une fois). Préférer la variable `HTB_API_KEY` pour ne pas l'écrire dans un fichier versionné. |
| `max_upload_mb` | taille maximale d'un fichier importé |
| `allowed_upload_extensions` | extensions acceptées |
| `cors_origins` | origines autorisées à appeler l'API depuis un autre port (développement) |

### `export`
`document_title`, `organisation` : en-tête du rapport Word.

### `ai` : « Proposer une stratégie » avec l'IA (OpenRouter ou OpenAI)
La clé n'est **jamais** dans ce fichier : variable d'environnement `OPENROUTER_API_KEY` (prioritaire) ou `OPENAI_API_KEY`, ou fichier `.env` à la racine du dépôt (copie de `.env.example`, ignoré par Git), lu par Docker Compose et par le backend. Sans clé, « Proposer une stratégie » utilise la recherche sur le graphe seule.

| Clé | Défaut | Effet |
|---|---|---|
| `enabled` | true | autorise l'IA quand une clé est présente |
| `base_url` | `https://api.openai.com/v1` | API compatible OpenAI (`/chat/completions`) |
| `model` | `gpt-5-mini` | modèle OpenAI ; la variable `HTB_AI_MODEL` a priorité. Il doit accepter les sorties structurées (`json_schema`) |
| `openrouter_base_url` | `https://openrouter.ai/api/v1` | API OpenRouter (même format que OpenAI) |
| `openrouter_model` | `meta/muse-ember-1.1:free` | modèle OpenRouter (`fournisseur/modèle`), gratuit par défaut (compte sans crédit) ; avec du crédit, `openai/gpt-5-mini` est plus fiable. Seuls les fournisseurs qui respectent le schéma JSON sont utilisés ; les modèles `:free` peuvent disparaître ou être limités par jour |
| `reasoning_effort` | `low` | envoyé seulement aux modèles de raisonnement (gpt-5, o1, o3, o4) |
| `timeout_s` | 60 | délai maximal d'une réponse (le proxy nginx attend 120 s) |
| `max_completion_tokens` | 16000 | taille maximale de la réponse (réflexion du modèle comprise ; trop bas, la réponse est coupée) |
| `retries` | 1 | nouvel essai automatique si la réponse de l'IA est coupée, vide ou illisible (fréquent avec les modèles gratuits) |
| `max_calls_per_minute` | 10 | appels à l'IA au plus par minute pour tout le serveur (chaque appel est payant) |
| `max_strategies` | 3 | stratégies demandées à l'IA, chacune vérifiée par le simulateur |
| `max_actions` | 4 | manœuvres au plus par stratégie |

## Variables d'environnement
| Variable | Rôle |
|---|---|
| `HTB_CONFIG` | chemin du fichier de configuration |
| `HTB_DB` | chemin de la base réseau (défaut `data/htb.sqlite`) |
| `HTB_TRANSITS_DB` | chemin de la base des transits |
| `HTB_API_KEY` | clé d'API pour les écritures (et pour l'appel à l'IA quand elle est définie) |
| `OPENROUTER_API_KEY` | clé OpenRouter pour « Proposer une stratégie » avec l'IA, prioritaire (aussi lue dans `.env`) |
| `OPENAI_API_KEY` | clé OpenAI, utilisée s'il n'y a pas de clé OpenRouter (aussi lue dans `.env`) |
| `HTB_AI_MODEL` | modèle OpenAI, à la place de `ai.model` (aussi lu dans `.env`) |
| `APP_NOW` | fige « maintenant » |
| `HTB_ADMIN_PASSWORD` | mot de passe de l'onglet Dashboard ; jamais écrit dans un JSON servi au navigateur. Absent → administration non configurée (503) |
