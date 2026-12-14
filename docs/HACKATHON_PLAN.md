# EDF Hackathon 2026: HTB Corse Time Machine

> Team of 4 · Challenge set by EDF · 9–11 December 2026
> **One-line pitch (FR):** *« On ne se contente pas de montrer l'état du réseau à une date : on dit s'il est en danger, et comment l'éviter. »*

---

## 1. The challenge

**EDF: Visualisation dynamique et temporelle du réseau Très Haute Tension (HTB) Corse**
(data-visualisation tool built on historical and forecast data)

> Build a **web application prototype** that shows the **state of the Corsican HTB network at a given date and time**.
> Users can **move between historical and forecast situations**, then **quickly compare two network states**.
> - Past states come from a **database** holding the history of every line.
> - Future states are **imported from an export file** describing the **planned works programme**.

### Jury criteria and how we answer each one

| Criterion (from the slides) | Our answer |
|---|---|
| **Adéquation au thème** | All 3 asks are covered: state at a date, history ↔ forecast navigation, A/B comparison. Historical data lives in a DB; forecast comes from an imported export file. |
| **Créativité, dimension innovante** | We go **beyond display**: an **N-1 robustness score**, a **detector of conflicting outages (consignations)** in the forecast, a **rescheduling assistant** that proposes a safe date, and a **"what-if" outage simulator**. |
| **Fonctionnalités & qualité du rendu** | Working end-to-end app: dark map, timeline with activity strip, playback, shareable URLs, Gantt chart, validated import with an error report. |
| **Difficulté technique** (APIs, code quality, several languages) | Python (FastAPI, NetworkX graph max-flow), TypeScript (Vite, Leaflet), SQL (SQLite), REST API, CSV/XLSX parsing, automated tests. Planned: Open-Meteo weather API, EDF open data, Claude API. |
| **Envergure & potentiel d'évolution** | Data model ready for EDF's real data (aliases in the importer, open-data geometry script). Clear roadmap: weather risk, MW at risk, load flow, multi-territory (other islands run by EDF SEI). |

---

## 2. Context: what we learned about EDF and the Corsican grid

- Corsica is a **ZNI (zone non interconnectée)**. **EDF SEI** (Systèmes Énergétiques Insulaires) is both the generator and the **grid operator** there; RTE does not run the Corsican grid.
- The HTB network runs mainly at **90 kV**, with poste sources such as **Travo**. EDF's 2024 *Bilan prévisionnel* says new generation needs **90 kV reinforcements**, that **90 kV lines take longer to build than renewable projects**, and that **several postes sources are saturated**.
- **Interconnections:**
  - **SARCO**: AC cable Sardinia ↔ Corsica (Bonifacio).
  - **SACOI**: HVDC link Sardinia ↔ Corsica ↔ Tuscany, tapped at the **Lucciana** converter station (built 1986). Supplies about **12 %** of Corsican consumption.
  - **SACOI 3** (EDF + Terna) replaces the cables and the 3 converter stations, raises capacity from 300 to 400 MW and the Corsican tap from **50 to 100 MW** (150 MW if SARCO is down). Commissioning is planned for **2029**. Local officials warned that the link could be **unavailable for about 24 months**, making **summers 2028/2029 sensitive** → exactly the type of situation our tool should reveal.
- **Generation:** the **Vazzio** fuel-oil plant (Ajaccio) is being replaced by the **Ricanto bioenergy plant** (8 engines, **130 MW**, construction started Nov. 2024). **Lucciana** is converting to bioliquid. Hydro: Rizzanese, Tolla/Ocana, Sampolo, Calacuccia…
- **Open data:** EDF publishes Corsican **HTB overhead/underground line routes, pylons and postes sources** (data.gouv.fr, *EDF SEI* organisation). The old portal `opendata-corse(-outremer).edf.fr` now redirects to `opendata.edf.fr`. Other open data: real-time production mix, the **eCorsicaWatt** signal (hourly margin of the system), and annual consumption per commune.

**Why this matters for the pitch:** for an island grid with few interconnections, **taking a line out for works is the risky moment**. A tool that only paints lines green/orange is a viewer. A tool that warns *"on 20 April 2027 these 3 jobs overlap and poste P07 will be cut off"* is an **operations planning assistant**. That is our differentiator.

Sources: [EDF SEI – Bilan prévisionnel 2024 Corse](https://corse.edf.fr/sites/sei_corse/files/2024-12/edf-sei-bilan-previsionnel-2024-corse.pdf) · [CRE – délibération SACOI 3](https://www.cre.fr/fileadmin/Documents/Deliberations/2023/231221_2023-363_CNC_SACOI_3.pdf) · [CRE – communiqué SACOI 2024](https://cre.fr/fileadmin/Documents/Communiques_de_presse/2024/240528_Communique_SACOI.pdf) · [EDF – Ricanto](https://www.edf.fr/groupe-edf/espaces-dedies/journalistes/tous-les-communiques-de-presse/le-groupe-edf-lance-le-chantier-de-construction-de-la-centrale-bioenergie-du-ricanto-en-corse) · [data.gouv – lignes HTB aériennes Corse](https://www.data.gouv.fr/datasets/lignes-haute-tension-htb-aerien-corse-1) · [data.gouv – EDF SEI](https://www.data.gouv.fr/fr/organizations/edf-systemes-energetiques-insulaires/) · [Rapport S3REnR Corse](https://www.corse.developpement-durable.gouv.fr/IMG/pdf/Rapport_Environnemental_S3RER.pdf)

---

## 3. What is built

> **Data note (10 Dec):** the detailed brief asks for a repo with **anonymised data only**. All names in the app and the data are now codes (P01–P19 postes, T1–T3 thermal plants, H1–H5 hydro, IC-A / IC-B interconnections). The section above is public background research only; do **not** write any real-name ↔ code mapping in the repo.

Run it: see [README](../README.md). Jury-facing description of the features: README table "Ce que fait l'outil" and [ARCHITECTURE.md](ARCHITECTURE.md).

- **Explorer**: time slider (history from the DB / forecast from the imported file), playback, toggleable **layers** (lines, postes, names, transformers, transits, constraints, annotations, critical lines), line states *sous tension / dégradée / consignée / défaut / annotation / projet / déposée / simulation*, **open a line from its popup → impact popup** (new constraints), poste popup with **SVG single-line diagram**, transits in MW (measured from the separate transits DB in the past, DC estimate otherwise), N-1 analysis and critical lines.
- **Compare**: two synced maps, changed lines highlighted, KPI deltas.
- **Planning & risks** ⭐: tolerant CSV/XLSX import with error report, **conflict detector** (only responsible works are blamed), **rescheduling assistant** (dry run in a rolled-back SAVEPOINT), Gantt.
- **Schéma & export**: vector network schema with numbered constraints, poste diagrams, export **SVG / PNG / Word report**.
- **Configuration** without code: `config/app.config.json` ([CONFIGURATION.md](CONFIGURATION.md)).

### Demo scenarios built into the data (all fictional)
| Date | What you see |
|---|---|
| 6 Aug 2024 14:00 | Fire → line P07 – H2 switched off as a precaution |
| 23 Nov 2025 04:00 | Storm → P03 and P04 **not supplied** |
| Today (−20 d → +40 d) | Line T1 – P05 **degraded** to 70 %; annotation on P13 – P14 |
| 20 Apr 2027 10:00 | 3 overlapping jobs → **P07 not supplied** (conflict detector + shift suggestion) |
| Jul – Aug 2027 | Summer limitation of P03 – P04 at 75 % |
| 16 May 2028 | Interconnection maintenance during IC-B renewal → **Corsica islanded, 0 MW import** |
| 2028 – 2029 | New line T3 – T2 / T3 – P18, IC-B renewed at 100 MW, T2 stopped |

The 5-minute demo script is in [DEMO.md](DEMO.md).

### Honest limits (say them before the jury does)
Full list in [LIMITES.md](LIMITES.md): fictional data, topological N-1, DC load flow (order of magnitude only), generic poste diagrams.

---

## 4. Architecture

```
frontend/  (TypeScript + Vite + Leaflet)        backend/  (Python + FastAPI)
  main.ts      tabs, shareable URL                app/main.py       REST API (+ serves frontend/dist)
  explore.ts   time machine, KPIs, what-if        app/state.py      state of each line at instant t
  compare.ts   A/B synced maps + diff             app/analysis.py   graph: N-1 max-flow, critical lines, MW
  planning.ts  import, risks, Gantt               app/risks.py      conflict detector + shift assistant
  mapview.ts   Leaflet rendering                  app/importer.py   CSV/XLSX import, aliases, validation
  api.ts / types.ts / format.ts                   app/db.py         SQLite schema
                                                  scripts/seed.py   build DB (topology + history + programme)
data/network/*.json   topology (substations, lines, commissioning dates)
data/forecast/*.csv   sample works programme (+ a file with errors, for the demo)
data/htb.sqlite       generated DB (git-ignored)
```

**Data model:** `substations`, `lines` (with `commissioned_at` / `decommissioned_at` / `geometry` / `link_group`), and **one `line_events` table** for both history (`source='historique'`) and forecast (`source='previsionnel'`, with `regime`, `work_ref`, `batch_id`), plus `import_batches` for traceability.

**Time rule:** if t ≤ now, only history counts. If t > now, the planned works count, plus any historical event still running. `defaut` beats `consignee`.

**API:** `GET /api/meta`, `/api/state?at=&out=`, `/api/compare?t1=&t2=`, `/api/lines/{id}/events`, `/api/events`, `/api/forecast/risks`, `/api/forecast/suggest?work_ref=`, `POST /api/forecast/import`, `/api/forecast/batches`. Interactive docs: <http://localhost:8000/docs>.

---

## 5. Roadmap: what to add on 10–11 Dec (by priority)

### P0: adapt to EDF's real data (as soon as the coaches give it)
1. Map their **history DB** to `line_events` (or write a `adapters/edf_history.py`).
2. Map their **works export** columns in `importer.ALIASES`. Add a sample of their file to the tests.
3. Load the **real line routes** with `scripts/import_opendata.py` and fix substation coordinates and names.

### P1: wow features (original and quick)
| Idea | Why it's different | Effort |
|---|---|---|
| **Weather risk on planned works** (Open-Meteo API, free, no key): wind gusts, thunderstorms, heat/fire risk on the dates of each job; "N-1 lost + storm forecast" becomes critical | Nobody will cross grid planning with weather. Adds a new API (jury criterion) | ½ day |
| **"MW at risk"**: weight each poste by its load (data.gouv *consommation annuelle par commune* → poste), show MW / customers cut if the next fault happens | Turns topology into business impact | ½ day |
| **Seasonal weighting**: a job in July–August (tourist peak) or during SACOI 3 works counts as more risky | Uses real Corsican context | 2 h |
| **Natural-language time travel** with the Claude API: *« montre-moi le pire jour de l'été 2028 »* → tool calls on our API | Strong demo moment. Another API | ½ day |
| **Swipe compare** (one map, vertical slider between A and B) | Very visual for the pitch | 2 h |
| **Incident replay** "story mode": plays the 2025 storm with captions | Great pitch opener | 2 h |

### P2: if time remains
Export a comparison as PNG/PDF · ICS export of the programme · edit a job in the Gantt by drag & drop with instant re-check · pylons layer · Docker compose · light theme for the projector · "copy link" button.

### Long-term vision (for the "envergure" slide)
Real load flow (pandapower) · real-time SCADA feed · same tool for **other EDF SEI territories** (Réunion, Guadeloupe, Martinique, Guyane…) by swapping `data/network/*.json` · integration with EDF's maintenance planning tool (GMAO).

---

## 6. Team organisation (4 people)

| Role | Owns | First tasks on 10 Dec |
|---|---|---|
| **A: Data & backend** | `backend/app/state.py`, `importer.py`, adapters | Plug in EDF's real data, then extend tests |
| **B: Frontend & UX** | `frontend/src/*` | Swipe compare, projector polish, story mode |
| **C: Innovation / analysis** | `analysis.py`, `risks.py`, new APIs | Weather risk (Open-Meteo), MW at risk |
| **D: Product & pitch** | `docs/`, slides, demo script, coach questions, QA | Run the coach Q&A, write the pitch, test every scenario |

**Git workflow:** `main` always works. One branch per feature (`feat/weather-risk`). Small PRs, and one teammate reviews before merging. Run `pytest` and `npm run build` before pushing.

### Schedule (from the organisers' slides)
| When | Plan |
|---|---|
| **Tue 9 Dec, evening** | ✅ Teams formed, repo, working prototype (this). |
| **Wed 10, 09:00** | Coaching: **ask the questions in §8**, get the data. |
| **Wed 10, 11:00–20:00** | P0 real data → P1 features. Midday checkpoint: everything merged into `main`. |
| **Wed 10, 20:00** | Dinner. Demo dry-run #1 at 21:00. |
| **Thu 11, 02:00** | Break, sleep! |
| **Thu 11, 09:00–12:00** | **Feature freeze at 12:00.** Bug fixes only after that. |
| **Thu 11, 12:00–15:00** | Slides, rehearsals (×3, timed), backup video of the demo. |
| **Thu 11, 15:30** | Pitch to the jury. **17:30** results. |

---

## 7. Pitch plan (≈ 5 min demo + Q&A)

The minute-by-minute demo is in [DEMO.md](DEMO.md). Pitch outline around it:

1. **Hook (30 s):** *« 16 mai 2028. L'interconnexion IC-B est en travaux depuis des mois. Une maintenance de 3 jours est prévue sur IC-A. Qui s'en rend compte que la Corse sera alors une île électrique, sans aucune interconnexion ? Notre outil. »*
2. **The ask, covered (1 min 30):** layers, line states (sous tension / consignée / dégradée / annotation), history from the DB (2025 storm), forecast from the imported file, transits from the second DB.
3. **Impacts (1 min):** open a line from its popup → impact popup (overload, N-1 lost) → poste SVG diagram with the open breaker.
4. **The differentiator (1 min):** Planning tab → conflict on P07 on 20 Apr 2027 → « Proposer un décalage » → the risk disappears.
5. **Robustness of the import (30 s):** import `exemple_avec_erreurs.csv` → clear error report.
6. **Export & config (30 s):** Word report of the day, then change a colour in `config/app.config.json`.
7. **Tech and vision (30 s):** architecture diagram, tests, documented limits; roadmap (real data, AC load flow, weather).

Backup: shareable URLs for each scenario in a text file + a screen recording in case the Wi-Fi fails (the map tiles need the internet).

---

## 8. Questions for the EDF coaches (Wed 10 Dec, 09:00), in French

### A. Données historiques (la « base de données »)
1. Pouvez-vous nous fournir un extrait de la base historique ? Sous quelle forme (SQL, CSV, API) et sur quelle période ?
2. Quelle est la granularité : un enregistrement par changement d'état, ou un état par pas de temps (horaire, journalier) ?
3. Quels sont les états possibles d'une ligne dans vos outils (en service, consignée, hors tension, déclenchée, en défaut, indisponible fortuite…) ? Lesquels sont importants à distinguer à l'écran ?
4. L'historique contient-il aussi les postes (jeux de barres, transformateurs, disjoncteurs), ou seulement les lignes ?
5. Avez-vous l'identifiant unique de chaque ouvrage (code GMAO / nom normalisé) commun entre la base historique et le fichier des travaux ?
6. Fuseau horaire des données : heure locale ou UTC ? Comment est géré le changement d'heure ?

### B. Fichier d'export du programme prévisionnel des travaux
7. Pouvez-vous nous montrer un exemple réel (même anonymisé) du fichier d'export ? Format (Excel, CSV, XML), séparateur, encodage ?
8. Quelles colonnes contient-il : ouvrage, dates de début/fin, heures, régime de consignation, nature des travaux, statut (prévu / confirmé / annulé) ?
9. Les consignations sont-elles souvent « journalières » (restitution le soir) ? Comment est-ce codé dans le fichier ?
10. À quelle fréquence le programme est-il mis à jour ? Un nouvel import doit-il remplacer l'ancien ou s'y ajouter ? Faut-il garder l'historique des versions du programme ?
11. Le programme contient-il aussi les mises en service de nouveaux ouvrages (nouvelles lignes, nouveaux postes, nouvelles centrales, renouvellement d'interconnexion) ?

### C. Topologie du réseau
12. Pouvons-nous utiliser les données open data EDF (lignes HTB aériennes/souterraines, postes sources Corse) comme fond de carte ? Le portail opendata-corse a migré : où télécharger les fichiers ?
13. Pouvez-vous nous donner la liste des postes 90 kV et des liaisons (qui est relié à qui), avec les doubles circuits ?
14. Faut-il représenter les interconnexions et les centrales (thermiques, hydrauliques) ?
15. Y a-t-il des contraintes de confidentialité sur la topologie (ce que l'on peut montrer au jury / publier sur GitHub) ?

### D. Usages métier
16. Qui sont les utilisateurs cibles : conduite (dispatching), planification des travaux, maintenance, direction ?
17. Dans votre quotidien, quelle question voulez-vous que l'outil réponde en 10 secondes ?
18. Quand vous comparez deux états du réseau, que regardez-vous en premier ?
19. Est-ce utile d'**alerter** quand des consignations simultanées font perdre le N-1 ou isolent un poste ? Comment le faites-vous aujourd'hui ?
20. Une suggestion de **décalage de chantier** serait-elle utile, ou est-ce trop contraint (disponibilité des équipes, saisons, météo) ?
21. Quelles sont les règles d'exploitation importantes : N-1, périodes interdites (été, pointe d'hiver), contraintes liées aux interconnexions ?
22. La météo (vent, orages, incendies) intervient-elle dans la planification des consignations ?
23. Avez-vous la charge par poste source ? Pourrait-on afficher les « MW à risque » ?

### E. Technique et livrables
24. Avez-vous des contraintes techniques (langages, hébergement, navigateur, utilisation hors ligne sans fond de carte Internet) ?
25. Faut-il une authentification ou des rôles ?
26. Qu'attendez-vous exactement comme livrable : code source, démo en ligne, documentation, vidéo ?
27. Un prototype « topologique » (connexité, N-1) suffit-il, ou attendez-vous des calculs électriques (transits, load flow) ?

### E bis. Questions issues du cahier des charges détaillé
31. Sous quelle forme existe la base des transits (pas de temps, unité, signe, identifiants des lignes) ? Pouvons-nous en avoir un extrait anonymisé ?
32. Existe-t-il des schémas de postes numérisés (format, niveau de détail : jeux de barres, sectionneurs) ou un schéma unifilaire générique suffit-il ?
33. Quelles « contraintes » voulez-vous voir à l'ouverture d'une ligne : surcharges, perte du N-1, tension, délestage ? Avec quels seuils ?
34. Le rapport Word doit-il suivre un modèle EDF existant ?
35. « État spécial » : quelles situations recouvre-t-il chez vous (limitation de capacité, régime spécial d'exploitation, annotation) ?
36. Pouvons-nous utiliser le logo EDF dans l'interface et le rapport du prototype ?

### E ter. Questions sur le classeur de référence
37. Quels postes sont des **sources** (centrales, interconnexions) ? Nous supposons les 8 postes sans consommation (`reference.sources`).
38. Quelles sont les **capacités** des lignes ? Nous les déduisons du transit maximal 2025 (× 2).
39. Quel est le **sens** des transits de `lignes_puissance_histo` (toutes les valeurs sont positives) ?
40. Une ligne de la feuille `lignes` a une extrémité absente de la feuille `postes` (et un événement prévu dessus) : est-ce voulu ?
41. « Preprise poste N-2 » : est-ce bien la puissance reprenable si le poste est coupé ? Pourquoi N-2 ?
42. Pouvons-nous publier le classeur anonymisé dans notre dépôt Git, ou doit-il rester hors du dépôt ?

### F. Jury
28. Qui sera dans le jury (métier, technique) ? Le jury verra-t-il le code ?
29. Combien de temps pour la présentation et la démo ? Vidéoprojecteur : quelle résolution ? Internet disponible ?
30. Qu'est-ce qui ferait dire à EDF « on veut continuer ce projet après le hackathon » ?

---

## 9. Risks and fallbacks
| Risk | Fallback |
|---|---|
| EDF data arrives late or is in a strange format | The demo dataset works. Write an adapter and keep the same tables. |
| No internet in the room → no map tiles | The lines and postes still draw on a dark background. Record a backup video. |
| Real network is much bigger | NetworkX max-flow on a few hundred nodes is still well under 1 s. Cache `/api/forecast/risks` (already cached). |
| Merge conflicts at the end | Feature freeze Thursday 12:00. One person merges. |
