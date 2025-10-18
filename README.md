# Home Rental Scraper

Scrapes recent multi-bedroom house & townhouse rental listings from Kijiji, enriches them with geographic coordinates, clusters spatially to surface affordable pockets, and exports structured datasets (JSON, CSV, GeoJSON) for analysis.

## ✨ Key Features
- Multi-region scraping via configurable seed URLs
- Robust pagination with politeness delay and navigation fallbacks
- Resilient multi-selector listing card detection + page snapshots when zero results
- Structured extraction & normalization (price, bedrooms, date, town, unit type)
- Rich date parsing (relative phrases, shorthand tokens, absolute formats)
- Canonical city collapsing for neighborhood-level names
- Coordinate enrichment via detail-page JSON-LD + regex fallback
- Greedy centroid-based geographic clustering (Haversine distance)
- Outlier trimming (IQR) before median rent calculations
- Timestamped, level-based logging and per-reason rejection stats
- Multiple output formats: raw listings JSON, town summary CSV, cluster summary CSV, cluster composition JSON, GeoJSON (centroids + points)
- MIT licensed

## 📦 Tech Stack
- Node.js (ES Modules)
- Playwright (Chromium) for scraping
- Day.js for date manipulation
- csv-writer for CSV exports

## 🔧 Configuration (`CONFIG` in `scrape.js`)
| Key | Description | Default |
|-----|-------------|---------|
| baseUrls | Array of Kijiji search URLs to scrape | Ontario, Vancouver, Canada-wide examples |
| maxPagesPerUrl | Pagination cap per seed URL | 25 |
| requestDelayMs | Delay between page navigations (ms) | 2500 |
| daysBack | Freshness window (listings newer than this many days) | 21 |
| minListingsPerTown | Minimum listings required to include a town in summary | 2 |
| priceMin / priceMax | Accepted monthly rent range | 1500 / 5000 |
| requireTypes | Accepted unit type keywords | [house, townhouse] |
| requireBedrooms | Minimum bedrooms (>=) | 3 |
| waitForListingSelectorMs | Max wait for first listing anchor | 15000 |
| enableDetailFetch | Fetch detail pages for coordinates | true |
| maxDetailFetches | Safety cap on detail navigations | 50 |
| distanceThresholdKm | Cluster radius (km) | 12 |

Adjust values directly at the top of `scrape.js`.

## 🗃 Data Model
Each accepted listing (after dedupe by URL) has:
```jsonc
{
  "title": "Spacious 3BR Townhouse Near Park",
  "town": "Ottawa",
  "price": 2600,
  "bedrooms": 3,
  "posted": "2025-10-15",
  "url": "https://www.kijiji.ca/v-view-details.html?...",
  "lat": 45.4215,
  "lon": -75.6972
}
```

## 📊 Outputs (timestamped in `data/`)
| File | Purpose |
|------|---------|
| `raw_listings_<ts>.json` | All accepted listings (deduped) |
| `weekly_town_summary_<ts>.csv` | City-level median rent + listing counts (legacy reference) |
| `weekly_cluster_summary_<ts>.csv` | Spatial cluster stats (median, min, max, count, label) |
| `clusters_<ts>.json` | Raw cluster composition (centroids + member listings) |
| `clusters_<ts>.geojson` | GeoJSON for mapping (centroids + individual listing points) |
| `card_first_outer.html` | Debug: first encountered card's outer HTML |
| `page_<n>_snapshot_{early,late}.html` | Debug snapshots when zero cards detected |

Cluster CSV fields:
```csv
Cluster ID,Centroid Lat,Centroid Lon,Median Rent,# Listings,Min Price,Max Price,Representative Label
```
Representative label format: `DominantCity (N listings)`.

## 🧪 Filtering Logic Summary
- Price must parse and fall within `[priceMin, priceMax]`.
- Bedrooms must be `>= requireBedrooms` (uses structured + analytics JSON + regex heuristics).
- Unit type must match a keyword in `requireTypes` (structured field fallback to textual heuristic).
- Posting date must parse and be within `daysBack` days.
- Town & link must exist.
- Deduplicated by URL after all URLs processed.

## 🗺 Coordinate Enrichment
- If card-level coordinates unavailable (currently stub), scraper visits detail pages (capped by `maxDetailFetches`).
- Parses JSON-LD scripts first (looking for `geo.latitude`/`geo.longitude`).
- Falls back to regex search over entire HTML for `lat|latitude` and `lon|lng|longitude` keys.
- Captures source (jsonld vs regex) in internal counters (logged).

## 🧮 Clustering
- Greedy assignment: each listing joins first cluster within `distanceThresholdKm` of its centroid.
- Centroids updated as means of member coordinates.
- Statistics computed with outlier-trimmed prices (IQR) before median.
- GeoJSON includes both centroid feature and individual listing point features for each cluster.

## 📈 Town Aggregation
- Neighborhood names mapped to canonical cities (e.g., Kanata → Ottawa).
- Outlier trimming applied to price list per town before median.
- Town summary retained as supplemental reference.

## 🪵 Logging & Diagnostics
Set verbosity: `LOG_LEVEL=debug`.
- Per-page timing and total run timing.
- Rejection counters by category.
- Early debug artifacts dumped only once (first card, missing field cases).
- Listing-related network responses logged at debug level (truncated URL).

## 🚀 Quick Start
```bash
# Install dependencies
npm install

# Run headless (default)
node scrape.js

# Enable verbose logging
LOG_LEVEL=debug node scrape.js

# Run with browser UI for debugging
HEADFUL=1 node scrape.js
```
Outputs appear in `data/`.

## 🛠 Troubleshooting
| Symptom | Suggested Action |
|---------|------------------|
| 0 listings accepted | Inspect rejection counts; raise price range; relax bedroom/type filters. |
| All dates rejected | Check selector changes; enable debug logging; inspect `page_*_snapshot_*.html`. |
| No coordinates | Increase `maxDetailFetches`; verify JSON-LD presence; adjust regex if site changed. |
| Too many tiny clusters | Increase `distanceThresholdKm` (e.g., 15); or switch to density-based clustering. |
| Single giant cluster | Decrease radius (e.g., 8); consider DBSCAN for variable density. |

## 🧩 Extensibility Ideas
- Add CLI flags (yargs) for overriding `CONFIG` without code edits.
- Implement card-level coordinate extraction (avoid detail navigation).
- Switch clustering algorithm (DBSCAN, HDBSCAN) for density sensitivity.
- Persist historical runs & visualize trends.
- Add unit tests for parsing helpers (`parsePostedDate`, `normalizePrice`).
- Improve canonical city map via external config JSON.

## ✅ License
MIT License. See `LICENSE` file. SPDX header embedded in `scrape.js`.

## 🤝 Contributing
1. Fork & branch: `feat/<your-feature>`
2. Keep changes focused; avoid broad formatting diffs.
3. Run scraper with `LOG_LEVEL=debug` to validate extraction.
4. Update README if adding configuration keys or output types.

## 📄 Disclaimer
This tool scrapes publicly available listing pages. Respect Kijiji's terms of service and avoid aggressive scraping (tune delays responsibly). Use results for analysis only.

---
*Generated README capturing current capabilities as of 2025-10-18.*
