# Open notes

- **Cafe/coffee search vs. fast_food (2026-12-29)**: `search_places` maps
  `cafe` / `coffee` / `cafeteria` to OSM `amenity=cafe` via Overpass. Places
  that serve coffee but are tagged `amenity=fast_food` are missed — e.g.
  "Dreams" (Ηρώων Πολυτεχνείου 78, Ζωγράφου) next to home is tagged only
  `amenity=fast_food` (no `cuisine=coffee_shop`). Consider broadening
  cafe/coffee search to `amenity=cafe OR fast_food`, or a distance-based
  fallback when no cafe is near. Deferred by br3.
