# NOTAMalert Web

Interactive public dashboard visualizing active aviation airspace advisories, closed ATS airway segments, and correlated launch/exercise events around East Asia and the Western Pacific.

**Live Dashboard:** https://aistudiogeminipro-prog.github.io/NOTAMalert-web/

## Features

- **Interactive Map:** Color-coded threat levels (`P1`–`P4`), closed airway corridors with waypoint markers, launch-site pins, and event trajectory overlays powered by Leaflet and OpenStreetMap.
- **Collision-Free Labels:** Screen-space callout and waypoint placement with leader lines for clear viewing at any zoom level.
- **Filtering & Search:** Filter by time window (`active_now`, `next_24h`, `next_7d`), threat tier, category, geometry type, FIR/aerodrome, dataset month, and full-text keywords.
- **5Ws/1H & Raw View:** Inspect structured summaries or raw bulletin text, cycle overlapping features, and switch between light and dark themes.
- **Static Public Data:** Powered solely by public JSON/GeoJSON datasets under `docs/data/`:
  - `notams.geojson` — active RFC 7946 FeatureCollection
  - `meta.json` — summary counts, FIR catalog, timestamps, and archive listing
  - `events.json` — correlated event clusters
  - `launches.json` & `launch_sites.json` — launch schedules and spaceport coordinates
  - `archive/` — monthly archived snapshots

## Attribution

- Basemap tiles: &copy; [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.
- Airspace and launch data compiled from publicly available aviation and spaceflight notices.

## Disclaimer

**Not for navigation.** This dashboard is provided for informational, situational-awareness, and educational purposes only. It must not be used for flight planning, air traffic control, safety-of-life decisions, or operational navigation. Always consult official Aeronautical Information Publications (AIP) and authorized NOTAM briefing systems.
