import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createNasaMcpServer } from '../../src/server';
import { loadConfig } from '../../src/config';
import { cmrOutputSchema } from '../../src/handlers/nasa/cmr/schema';
import { firmsOutputSchema } from '../../src/handlers/nasa/firms';

/**
 * Opt-in, low-volume checks against the real services. Run with
 *   NASA_MCP_LIVE=1 npm run test:live
 * Missing opt-in or credentials produce explicit skips (never passes), and
 * any requested check that fails exits nonzero.
 */
const live = process.env.NASA_MCP_LIVE === '1';
const skipLive = live ? false : 'set NASA_MCP_LIVE=1 to run live upstream checks';
const skipFirms = !live ? skipLive : process.env.FIRMS_MAP_KEY ? false : 'FIRMS_MAP_KEY not set: live FIRMS check skipped (deterministic FIRMS tests still ran)';

function server() {
  return createNasaMcpServer({ config: loadConfig(process.env, []) });
}

describe('live CMR', { skip: skipLive }, () => {
  it('collection search returns normalized records with CMR-Hits totals', async () => {
    const result = await server().callTool('nasa_cmr', { keyword: 'sea surface temperature', limit: 2 });
    const env = cmrOutputSchema.parse(result.structuredContent);
    assert.equal(env.status, 'success', JSON.stringify(env.error));
    assert.equal(env.returned_count, 2);
    assert.ok((env.total_hits ?? 0) >= 2);
    assert.match(env.results[0].concept_id, /^C\d+-/);
  });

  it('granule search by collection_concept_id works', async () => {
    const result = await server().callTool('nasa_cmr', { search_type: 'granules', collection_concept_id: 'C1996881146-POCLOUD', limit: 1, sort_key: '-start_date' });
    const env = cmrOutputSchema.parse(result.structuredContent);
    assert.equal(env.status, 'success', JSON.stringify(env.error));
    assert.equal(env.results[0].collection_concept_id, 'C1996881146-POCLOUD');
  });

  it('Search After cursor continues with the cursor alone and returns different records', async () => {
    const nasa = server();
    const first = cmrOutputSchema.parse((await nasa.callTool('nasa_cmr', { keyword: 'MODIS', limit: 2, bounding_box: '-10,-10,10,10' })).structuredContent);
    assert.ok(first.next_cursor, 'first page should offer a cursor');
    const second = cmrOutputSchema.parse((await nasa.callTool('nasa_cmr', { cursor: first.next_cursor })).structuredContent);
    assert.equal(second.status, 'success', JSON.stringify(second.error));
    const firstIds = new Set(first.results.map((r) => r.concept_id));
    assert.ok(second.results.every((r) => !firstIds.has(r.concept_id)), 'second page must not repeat the first');
  });

  it('upstream validation errors surface as status error', async () => {
    const result = await server().callTool('nasa_cmr', { polygon: '0,0,2,2,2,0,0,2,0,0' });
    const env = cmrOutputSchema.parse(result.structuredContent);
    assert.equal(env.status, 'error');
    assert.equal(env.error?.http_status, 400);
  });
});

describe('live Earthdata lookups, events and imagery', { skip: skipLive }, () => {
  const run = async (name: string, args: Record<string, unknown>) => {
    const result = await server().callTool(name, args);
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    assert.equal(result.isError, undefined, text);
    return { result, text };
  };

  it('finds the Park Fire by place, date and size', async () => {
    const { text } = await run('nasa_eonet', { category: 'wildfires', start_date: '2024-07-20', end_date: '2024-07-31', bbox: '-124.5,32.5,-114,42', mag_id: 'ac', mag_min: 20000 });
    assert.match(text, /PARK Wildfire, Butte, California/);
    const until = await run('nasa_eonet', { category: 'wildfires', end_date: '2024-07-24', limit: 5 });
    assert.match(until.text, /"date":"2024-07-2/);
    assert.doesNotMatch(until.text, /"date":"2026/);
  });

  it('draws fire detections over true colour, and flags a satellite with no data', async () => {
    const bbox = '-122.6,39.3,-120.6,40.8';
    const park = await run('nasa_gibs', { layer: 'VIIRS_NOAA20_CorrectedReflectance_TrueColor,VIIRS_NOAA20_Thermal_Anomalies_375m_All', date: '2024-07-26', bbox });
    assert.match(park.text, /1024x768 image\/jpeg/);
    assert.doesNotMatch(park.text, /single colour/);
    assert.match((await run('nasa_gibs', { layer: 'VIIRS_SNPP_CorrectedReflectance_TrueColor', date: '2026-12-19', bbox })).text, /single colour/);
    assert.doesNotMatch((await run('nasa_gibs', { layer: 'VIIRS_NOAA20_Thermal_Anomalies_375m_All', date: '2026-08-15', bbox: '-90,35,-88,37' })).text, /single colour/, 'a few fires are not blank');
    assert.doesNotMatch((await run('nasa_gibs', { layer: 'VIIRS_NOAA20_CorrectedReflectance_TrueColor', date: '2024-12-26', bbox: '80,-80,82,-79' })).text, /single colour/, 'plain ice is not blank');
  });

  it('looks up keywords, variables and citations', async () => {
    assert.match((await run('nasa_cmr_keywords', { query: 'rain' })).text, /"keyword":"RAIN"/);
    assert.match((await run('nasa_cmr_lookup', { type: 'variables', collection_concept_id: 'C2723754864-GES_DISC', limit: 50 })).text, /"name":"precipitation"/);
    assert.match((await run('nasa_cmr_lookup', { type: 'citations', doi: '10.1175/JHM-D-15-0190.1' })).text, /https:\/\/doi\.org\/10\.1175/);
    assert.match((await run('nasa_cmr_lookup', { type: 'citations', keyword: 'IMERG cyclone' })).text, /IMERG/);
  });

  it('accepts a clockwise GeoJSON area', async () => {
    const { result } = await run('nasa_cmr', { search_type: 'granules', collection_concept_id: 'C2734197957-LPCLOUD', temporal: '2024-07-26,2024-07-27', limit: 1, polygon: { type: 'Polygon', coordinates: [[[-122, 39.5], [-122, 40.5], [-121, 40.5], [-122, 39.5]]] } });
    assert.ok((cmrOutputSchema.parse(result.structuredContent).total_hits ?? 0) > 0);
  });

  it('searches the Arctic, not the rest of the planet, for a polygon around the pole', async () => {
    const hits = async (area: Record<string, unknown>) =>
      cmrOutputSchema.parse((await run('nasa_cmr', { search_type: 'granules', short_name: 'MOD021KM', temporal: '2024-07-26T00:00:00Z,2024-07-26T06:00:00Z', limit: 1, ...area })).result.structuredContent).total_hits ?? 0;
    const [cap, box] = await Promise.all([hits({ polygon: '0,60,90,60,180,60,-90,60,0,60' }), hits({ bounding_box: '-180,60,180,90' })]);
    assert.ok(cap > 0 && cap <= box * 1.2, `polygon ${cap}, box ${box}`);
  });

  it('reads Harmony options with EARTHDATA_TOKEN', { skip: process.env.EARTHDATA_TOKEN ? false : 'EARTHDATA_TOKEN not set' }, async () => {
    assert.match((await run('nasa_harmony_options', { collection_concept_id: 'C1996881146-POCLOUD' })).text, /application\/x-netcdf4|application\/netcdf/);
  });
});

describe('live APOD', { skip: skipLive }, () => {
  it('the NASA Science APOD API returns a known date without a key', async () => {
    const nasa = createNasaMcpServer({ config: { ...loadConfig(process.env, []), nasaApiKey: undefined } });
    const result = await nasa.callTool('nasa_apod', { date: '2015-07-14', max_images: 0 });
    const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    assert.equal(result.isError, undefined, text);
    assert.match(text, /## New Horizons Passes Pluto and Charon \(2015-07-14\)/);
    assert.match(text, /Image: https:\/\/assets\.science\.nasa\.gov\//);
  });
});

describe('live MAST', { skip: skipLive }, () => {
  const textOf = (result: { content: Array<{ type: string; text?: string }> }) => result.content.map((c) => c.text ?? '').join('\n');

  it('finds Pi Mensae light curves by TIC star, with SPOC and HLSP sectors', async () => {
    const result = await server().callTool('nasa_mast_observations', { target: 'Pi Mensae', limit: 5 });
    const text = textOf(result);
    assert.equal(result.isError, undefined, text);
    assert.match(text, /Matched TIC 261136679 /);
    assert.match(text, /TESS mission \(SPOC\) target light curves: sectors 1, 4, /);
    assert.match(text, /HLSP\) light curves: .*QLP sectors 1, /);
    assert.match(text, /- obsid \d+: /);
  });

  it('lists the light curve file of a SPOC observation with a working download link', async () => {
    const result = await server().callTool('nasa_mast_products', { obsids: '176755222', subgroups: 'LC' });
    const text = textOf(result);
    assert.equal(result.isError, undefined, text);
    const url = /https:\/\/mast\.stsci\.edu\/api\/v0\.1\/Download\/file\?uri=\S+_lc\.fits/.exec(text)?.[0];
    assert.ok(url, text);
    const head = await fetch(url, { method: 'HEAD', redirect: 'manual' });
    assert.ok([200, 302, 307].includes(head.status), `download link answered HTTP ${head.status}`);
  });

  it('lists TESS full-frame image sectors with dates and cutout URLs', async () => {
    const result = await server().callTool('nasa_tess_ffi', { tic_id: 261136679 });
    const text = textOf(result);
    assert.equal(result.isError, undefined, text);
    assert.match(text, /- Sector 1 \(camera 4, CCD 2\), 2018-07-25 to 2018-08-22: https:\/\/mast\.stsci\.edu\/tesscut\/api\/v0\.1\/astrocut\?/);
  });

  it('searches other collections by position', async () => {
    const result = await server().callTool('nasa_mast_observations', { target: 'TRAPPIST-1', collection: 'JWST', limit: 3 });
    const text = textOf(result);
    assert.equal(result.isError, undefined, text);
    assert.match(text, /^\d+ JWST observations within 60″ of TRAPPIST-1 .*\nBy type: .*\nBy instrument: .*NIRSPEC\/SLIT \d+/, 'NIRSpec slit observations sit about 25″ from the catalog position');
  });
});

describe('live FIRMS', { skip: skipFirms }, () => {
  it('area query with the configured MAP_KEY returns a valid result', async () => {
    const result = await server().callTool('nasa_firms', { bbox: '-125,32,-114,42', days: 1, limit: 5 });
    const out = firmsOutputSchema.parse(result.structuredContent);
    assert.notEqual(out.status, 'error', JSON.stringify(out.error));
    assert.doesNotMatch(JSON.stringify(result), new RegExp(process.env.FIRMS_MAP_KEY!));
  });
});
