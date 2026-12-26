# Changelog

## 1.4.0

Wildfire answers were wrong by default and are fixed, and Earthdata searches now cover keywords, variables, services, web tools and citations. Everything new works without a key except the optional Harmony tools.

### Fixes

- **`nasa_firms` uses NOAA-20 by default** (`VIIRS_NOAA20_NRT`). The old default, Suomi NPP, has no near real-time data after 2026-11-02, so the tool reported no fires anywhere. An empty result now also says when FIRMS has no data for that source and date, instead of looking like "no fires".
- **Security updates for bundled packages**, including the MCP SDK, `zod` and `body-parser`.
- **`nasa_gibs` images of small areas are sharp.** The default was 2 pixels per degree (a 1-degree area came back as 2x2 pixels) and the maximum was 40. Without `resolution`, the longest side is now 1024 pixels, and any `resolution` works as long as each side stays within 4096 pixels.

### New

- `nasa_cmr_lookup`: a dataset's variables, access services, web tools and citations, by dataset, keyword or DOI.
- `nasa_cmr_keywords`: official NASA terms for everyday words, with definitions.
- `nasa_eonet` filters by `start_date`/`end_date`, `bbox` and size (`mag_id`, `mag_min`, `mag_max`), and shows each event's size. Sizes in acres also match fires reported in hectares, and the other way round.
- `nasa_gibs` stacks up to 5 layers, for example fire detections over true-colour imagery, and says when an image is blank.
- `nasa_cmr` accepts a GeoJSON Polygon or MultiPolygon as `polygon`, and corrects clockwise shapes, which CMR would reject.
- `wildfire-report` prompt: finds a fire and combines imagery, fire detections, weather and datasets.
- With `EARTHDATA_TOKEN` set, `nasa_harmony_options`, `nasa_harmony_submit`, `nasa_harmony_status` and `nasa_harmony_control` crop, convert and reproject files with NASA Harmony. They are not listed otherwise. Submit and control change jobs on your Earthdata account; every other tool is still read-only.
- The server tells AI apps how to find a dataset, check that it has data for the place and time, and explain how to get it.
- Ready for the MCP registry, as `io.github.ProgramComputer/nasa-mcp-server`.

### Changes to existing results

- `nasa_gibs` returns JPEG by default for true-colour layers (pass `format: "png"` for the old format) and rejects images over 5 MB.
- `nasa_cmr` accepts at most 5500 characters of `polygon` text (about 300 points) and says how far to simplify a longer one. Before, longer shapes failed at CMR or lost their cursor.
- `nasa_eonet` no longer advertises a default for `days`; it is still 60 when no dates are given.

## 1.3.1

The server now ships as a single bundled file with no runtime dependencies, so it starts faster; code that imports it as a library must install `@modelcontextprotocol/sdk` and `zod` itself for its TypeScript types.

## 1.3.0

Three new tools for the Mikulski Archive for Space Telescopes (MAST), NASA's archive for TESS, Hubble, JWST, Kepler and other missions. Existing tools are unchanged. The new tools need no API key and return download links rather than files, so a client can find TESS light curves and other data but cannot read the FITS files through this server.

### New tools

- `nasa_mast_observations`: observations of a named object, a TIC ID or a sky position. For TESS (the default) it matches TESS Input Catalog stars and lists their light curves by sector: SPOC 2-minute and 20-second light curves, and high-level science product (HLSP) light curves made from full-frame images, such as QLP and TESS-SPOC. Multi-sector transit searches are shown as sector ranges and are not counted as observed sectors. Other collections (`HST`, `JWST`, `Kepler`, `all` and others) and data product types use MAST's position search, which can take a minute when MAST is busy. Its radius defaults to 60″ because recent observations of fast-moving nearby stars lie tens of arcseconds from their catalog position, and the summary counts all matches by type and instrument.
- `nasa_mast_products`: the files of up to 20 observations, with type, size and a download URL for each. It lists science files by default; `subgroups` and `minimum_recommended` narrow Hubble and JWST observations, which can list hundreds of files. Files still in their proprietary period are marked `EXCLUSIVE_ACCESS` and need a MAST token.
- `nasa_tess_ffi`: the TESS sectors, cameras and CCDs whose full-frame images cover a position, with sector dates and a TESSCut cutout URL (a ZIP of FITS target pixel files) for each sector.

## 1.2.0

A migration release. APOD and DONKI moved to new upstream APIs (the old api.nasa.gov endpoints no longer return data), and nine tools were added. It is published as a minor version, but **`nasa_apod` and `nasa_donki` parameters and output changed**. Review the list below before upgrading, or pin `1.1.0`; note that APOD and DONKI no longer work in 1.1.0.

### Breaking changes and migration

- **`nasa_apod` uses the NASA Science APOD API** (`science.nasa.gov/wp-json/wp/v2/apod-basic`). The api.nasa.gov `/planetary/apod` endpoint returns HTTP 503/504 and the api.nasa.gov catalog says the legacy API goes offline on 2026-12-01. The new API needs no key, so `nasa_apod`, the `nasa://apod/image` resource template and the APOD prompts work without `NASA_API_KEY`.
  - `count` (random pictures) and `thumbs` are retired: the new API has no random mode or thumbnail option. Calls that pass them get a migration message.
  - `date` defaults to the latest published picture. Dates before 1995-06-16 or in the future are rejected before any request, and a day without a picture reports HTTP 404 clearly.
  - Titles, credits and explanations are plain text (the new API returns HTML). Video entries report the video URL and a still frame. Embedded images are 1024-pixel-wide renditions when the image host offers them.
  - The `nasa://apod/image` resource returns one entry object, without the upstream `basic_html` page.
  - The `nasa/get-astronomy-picture` and `apod-daily` prompts no longer take `count` or `thumbs`.
- **`nasa_donki` uses the NASA CCMC DONKI API** (`ccmc.gsfc.nasa.gov/DONKI-API/get`). CCMC moved the public API there on 2026-09-30, and `api.nasa.gov/DONKI/*` now redirects to a CCMC news page instead of returning data. The new API needs no key, so `nasa_donki` works without `NASA_API_KEY`. CCMC kept the parameters and record formats but now rejects ranges longer than 30 days. The tool checks this before calling, and with only `endDate` it requests the 30 days before it (CCMC would count back from today and fail).
- **`nasa_donki` returns one line per event by default** (`response_mode: "compact"`), with the key fields for each type: flare class and peak time, CME speed, cone angle and modeled Earth arrival, the highest Kp of a geomagnetic storm, and so on. `response_mode: "raw"` returns the full records as before, and `limit` keeps the most recent N events. The retained resource always has the full records. A month of CMEs is about 21 KB compact; the full records (about 270 KB) exceeded the output limit.

### New tools

- `nasa_insight_weather`: InSight Mars weather. Historical data only: the feed is frozen at sols 675-681 (October 2020). Needs `NASA_API_KEY`.
- `nasa_tle`: satellite two-line element sets by NORAD catalog number or name search (tle.ivanstanojevic.me, with CelesTrak data).
- `nasa_ssc_observatories` and `nasa_ssc_locations`: the Satellite Situation Center observatory list and spacecraft positions in GEO, GM, GSE, GSM, SM and GEI coordinates. Long ranges are thinned automatically to keep the output bounded.
- `nasa_techport`: TechPort project search and project details. These endpoints need no token.
- `nasa_techtransfer`: NASA patents, issued patents, software and spinoffs from technology.nasa.gov (the api.nasa.gov `/techtransfer` route only serves a help page).
- `nasa_trek_layers` and `nasa_trek_tile`: Mars, Moon and Vesta Trek layer search and WMTS tiles, addressed by zoom/row/column or by latitude/longitude.
- `jpl_mission_design`: the JPL Small-Body Mission Design API in object mode and accessible-targets mode. Porkchop-plot maps (mode M) and mission-extension searches (mode T) are not exposed: their responses are too large or too slow for a tool call.

### Fixes

- Upstream error messages include the `{"response":{"message":...}}` bodies returned by the TLE API.

## 1.1.0

A reliability and CMR release. It is published as a minor version, but **default responses, parameter validation and runtime support changed in ways existing clients can notice**. Anyone depending on `^1.0.x` (or `@latest`) will receive these changes, so review the list below before upgrading, or pin `1.0.14`.

### Breaking changes and migration

- **`nasa_cmr` returns a compact envelope by default** (`status`, `search_type`, `results`, `returned_count`, `total_hits`, `next_cursor`, `source`, `retrieved_at`, `warnings`) instead of the raw CMR feed. Clients that parsed the raw feed should pass `response_mode: "raw"` and read `raw`. The `raw` option alone does not preserve the old response shape.
- **`nasa_cmr` parameters**: `keyword` is optional and applies only to collection searches (CMR rejects it for granules). Filters that don't apply to the chosen `search_type` are rejected instead of being dropped. `page` still works but is deprecated in favour of `cursor`. The `iso_smap` format, which CMR does not support, was removed.
- **`nasa_firms` needs `FIRMS_MAP_KEY`** (it used `NASA_API_KEY`, which FIRMS never accepted). The area is `bbox` (`west,south,east,north`). `latitude`/`longitude` now require `radius_km`; `radius` without units is rejected. `days` is limited to FIRMS's 1–5. The result is structured (`detections`, `total_detections`, ...).
- **Strict validation**: every tool now rejects unknown parameters, and required/default fields match what is advertised in `tools/list`. Parameters that never worked upstream now return a migration message:
  - `jpl_sentry`: `date_min`/`date_max`. `limit` is now applied locally.
  - `jpl_scout`: `orbit_id` and `summary`. `file` is now `list`/`mpc`, `plot` is `el`/`ca`/`sr`, and `limit` is applied locally.
  - `jpl_fireball`: `req_energy`, `req_impact_e`, `alt_min` and `alt_max`.
  - `jpl_sbdb`: `cad` still works as an alias of `ca_data`, and `sstr`, `spk` or `des` is accepted.
- **`nasa_exoplanet`** uses the Exoplanet Archive TAP service (the old `nstedAPI` rejects current table names and ignored the row limit). Use TAP table names such as `ps`. `limit` now defaults to 100.
- **`nasa_eonet`** returns the matching events. It no longer silently re-runs a broader query when nothing matches.
- **`nasa_gibs`** sends WMS 1.3.0 bounding boxes in the required latitude-first order. Earlier releases requested a different region. `resolution` is now honoured.
- **`nasa_power`** sends `time-standard` (the old `time_standard` was ignored by POWER).
- **Images**: `nasa_apod`, `nasa_epic`, `nasa_images` and `nasa_mars_rover` embed a bounded number of images (`max_images`), only real image responses from nasa.gov hosts, and never null or placeholder image content.
- **Removed**: fabricated sample resources and resource-template generators (templates now fetch real data), the in-process `global.mcp__*` functions, the no-op `nasa/subscribe` method, and the `setupEnvironment` behaviour that copied `.env` into `dist/`.
- **Node.js 22 or newer** is required (Node 20 reached end of life in April 2026). CI tests Node 22 and 24 on Linux and Windows, and Node 24 on macOS.

### Fixes and improvements

- One typed tool registry drives `tools/list`, validation and dispatch. Tool names are never turned into import paths. Aliases such as `nasa/apod` and `nasa/mars-rover` (which previously failed) are explicit.
- `nasa_cmr`: all supported collection/granule filters are exposed and validated. `bbox` is translated to CMR's `bounding_box` (CMR rejected `bbox`). Added `collection_concept_id`, facets, `fields` selection, `total_hits` from `CMR-Hits`, and Search After pagination with a stateless, versioned `next_cursor` that can be continued with the cursor alone.
- Upstream failures (HTTP errors, 429 with retry-after, timeouts, oversized or non-JSON/HTML responses) are reported as MCP tool errors instead of success-shaped text. Every request has a deadline and a response size limit.
- Resources are per server instance, bounded, keyed by the full query, and carry source and retrieval metadata. The stateless HTTP transport shares no state between requests.
- The server version is read from `package.json`. The CLI no longer starts when the module is imported, and nothing but MCP messages is written to stdout.
- `nasa_mars_rover`: the upstream Mars Rover Photos API has been retired (HTTP 404); the tool reports that accurately.

### Security

- Releases up to 1.0.14 shipped a hard-coded FIRMS MAP_KEY in `dist/tests/direct-api-test.js`, and releases up to 1.0.12 shipped a `dist/.env` file containing a NASA API key. Both files and the code that produced them are gone, and the package now uses an explicit file allowlist checked in CI. The exposed keys must be rotated by their owner. Git history was not rewritten.
- Credentials are redacted from results, resources, errors and logs; JPL requests no longer receive the api.nasa.gov key.
- Dependencies were narrowed to what the server uses (`axios`, `express`, `cors` and `@anthropic-ai/sdk` removed; `fetch` is built in), leaving no known vulnerabilities in the production dependency tree at release time.

## 1.0.14 and earlier

Released without a changelog; see the git history.
