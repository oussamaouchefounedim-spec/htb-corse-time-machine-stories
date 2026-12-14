# Prompts to continue the project with an AI assistant

With **Claude Code** in this repo, `CLAUDE.md` is loaded automatically, so start directly with a task prompt (section 2).
With another assistant (web chat, Copilot…), paste the **context prompt** (section 1) first.

---

## 1. Context prompt (paste first)

```
You are helping a team of 4 students in a 48 h hackathon (EDF challenge, 9–11 Dec 2026).
Challenge: a web prototype to visualise the state of the Corsican very-high-voltage (HTB, 90 kV) grid at any date/time,
navigate between history (from a database) and forecast (from an imported planned-works export file), and compare two states.
Jury criteria: fit to the theme, creativity, functionality/quality, technical difficulty (diversity of APIs, code quality,
several languages), scope and evolution potential.

Our repo (already working):
- backend/ Python FastAPI + SQLite + NetworkX:
  state.py (state at instant t; rules: history if t<=now, forecast after; 'journalier' outage = daytime only;
  commissioned_at/decommissioned_at), analysis.py (N-1 via max-flow from a super-source: 0 path = non_alimente,
  1 = n1_fragile, >=2 = securise; critical lines; KPIs), risks.py (conflict detector comparing with/without works,
  suggest_shift dry-run in a SAVEPOINT), importer.py (tolerant CSV/XLSX with column aliases), main.py (REST API).
- frontend/ TypeScript + Vite + Leaflet, vanilla (no framework): explore.ts, compare.ts, planning.ts, mapview.ts, api.ts, types.ts.
- data/network/*.json topology (approximate, demo), data/forecast/*.csv works programme. History is simulated by scripts/seed.py.
Conventions: UI text in French, code in English, timestamps 'YYYY-MM-DDTHH:MM' local time, keep types.ts in sync with
the API, add a pytest for each backend rule. Keep changes small and focused; show me the full diff of each file you change.
```

---

## 2. Task prompts (one feature each)

### P0: plug in EDF's real data
```
Here is a sample of EDF's real works-programme export: <paste 10 lines / column headers>.
Update backend/app/importer.py (ALIASES, date/regime/status parsing) so this file imports with 0 errors,
add it as a test fixture in backend/tests/ and a test asserting the row count. Do not break existing tests.
```
```
Here is the structure of EDF's history database: <tables/columns or a CSV sample>.
Write backend/app/adapters/edf_history.py that loads it into our line_events table (source='historique'),
mapping their states to ours (en_service is implicit, consignee, defaut). Add a CLI in scripts/ and a test.
```

### P1: weather risk on planned works (Open-Meteo, free, no key)
```
Add a weather-risk layer to the conflict detector. For each planned work, call the Open-Meteo forecast or climate API
(https://api.open-meteo.com/v1/forecast, or the archive API for climatology when the date is beyond 16 days)
at the midpoint of the line, and get max wind gusts, thunderstorm probability (CAPE / weather code) and temperature.
Create backend/app/weather.py with caching (dict + TTL), a function weather_risk(lat, lon, start, end) -> {level, reasons},
and include it in risks.scan(): an 'alerte' becomes 'critique' if the weather risk is high. Handle the network being down
(fallback: no weather info). Show the reasons in planning.ts risk cards with an icon. Add tests with a mocked HTTP call.
```

### P1: MW at risk
```
Add an estimated load (MW) per poste in data/network/substations.json (field load_mw; a reasonable demo value,
roughly proportional to the town's population). In analysis.py compute: mw_non_alimente (sum of load of non-supplied postes)
and mw_at_risk_n1 (sum of load of n1_fragile postes). Add both to KPIs, to the compare table and to the risk cards
("12 MW coupés si…"). Update types.ts and add tests.
```

### P1: natural-language time travel (Claude API)
```
Add a search bar in the top bar: "Pose une question sur le réseau…". Backend: POST /api/ask {question} calls the Claude API
(model claude-sonnet-5-5, key from env ANTHROPIC_API_KEY, never hard-coded) with tool use; tools = get_state(at),
compare(t1,t2), list_risks(), suggest_shift(work_ref) mapped to our existing Python functions. Return {answer, actions}
where actions can be {type:'goto', at} or {type:'compare', a, b}; the frontend executes the action and shows the answer.
If no API key is set, the endpoint returns 503 and the bar is hidden.
Example questions: "Quel est le pire jour de l'été 2028 ?", "Compare Noël 2026 et Noël 2029".
```

### P1: swipe compare
```
In compare view, add a toggle "Côte à côte / Rideau". Rideau mode: one single Leaflet map with state A and state B
in two layer groups, and a vertical draggable divider; clip layer B with CSS clip-path on its pane according to the divider
position. No new dependency. Keep the diff highlight.
```

### P1: incident replay (story mode)
```
Add a "Rejouer" button in Explorer that plays a scripted story: list of steps {at, caption, focusSubId?, durationMs}.
First story: storm of 23 Nov 2025 (02:00 → 08:00, 30 min steps) with captions in French. Show captions in an overlay at the
bottom of the map, with pause/skip. Stories are defined in frontend/src/stories.ts.
```

### P2: misc
```
Add an export button in compare view that downloads a PNG of both maps + KPI table (use html-to-image or canvas,
ask me before adding a dependency) and a "Copier le lien" button that copies the current URL.
```
```
Make the Gantt interactive: drag a bar horizontally to move a work (snap to days), call a new endpoint
PATCH /api/forecast/works/{work_ref} {shift_days}, then refresh the risks. Add an "Annuler" (undo) button.
```

---

## 3. Review prompt (before merging into main)
```
Review this diff for bugs, edge cases (timezones, journalier regime across midnight, empty programme, unknown line ids),
and consistency with CLAUDE.md conventions. List problems ranked by severity, then propose minimal fixes.
```

## 4. Pitch prompt
```
Using docs/HACKATHON_PLAN.md, write the French script of a 5-minute pitch + demo for the EDF jury, with timings,
the exact URLs/clicks for each demo step, and 5 likely jury questions with short answers.
```
