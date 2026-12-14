# Recorded responses (test fixtures)

Real responses recorded once (11/12/2026) and replayed by `test_review_sources.py`, so that the parsers are
tested on what the services really return, without any network access during the tests.
They cover generic regional areas only (a 5 km tile of central Corsica, the bounding box of the island).

| File | Service | Licence |
|---|---|---|
| `effis_fwi_2025-08-15.png` | Copernicus EFFIS WMS, layer `mf010.fwi`, 15/08/2025 | Copernicus EMS / EFFIS, free reuse with attribution |
| `effis_fwi_empty.png` | same layer, a date without data (empty image) | idem |
| `elevation_tile_42.10_9.10.json` | Open-Meteo Elevation API (Copernicus DEM GLO-90), grid of one 0.05° tile | CC BY 4.0 (Open-Meteo), Copernicus DEM licence |
| `overpass_tile_42.10_9.10.json` | Overpass API, roads of one 0.05° tile | © OpenStreetMap contributors, ODbL |
