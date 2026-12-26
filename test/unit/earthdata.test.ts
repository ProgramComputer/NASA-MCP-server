import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import { isBlank } from '../../src/handlers/nasa/gibs';
import { keywordRank } from '../../src/handlers/nasa/cmr/lookup';
import { findPrompt } from '../../src/prompts';
import { executeTool } from '../../src/tools/execute';
import { serverInstructions } from '../../src/server';
import { listTools, resolveTool } from '../../src/tools/registry';
import type { ServerConfig } from '../../src/config';
import { areaSchema } from '../../src/util/geometry';
import { TEST_FIRMS_KEY, testConfig, testContext, textOf } from '../helpers/context';
import { fakeFetch, jsonResponse, textResponse, type RecordedRequest, type Responder } from '../helpers/fake-fetch';

const EONET = 'eonet.gsfc.nasa.gov';
const GIBS = 'gibs.earthdata.nasa.gov';
const TOKEN = 'test-earthdata-token-0123456789';
const JOB = '0a1b2c3d-0000-4000-8000-0123456789ab';

async function call(name: string, args: Record<string, unknown>, routes: Array<[string | RegExp, Responder]> = [], config: Partial<ServerConfig> = {}) {
  const fake = fakeFetch(routes);
  const result = await executeTool(resolveTool(name)!, args, testContext(fake.fetch, config));
  return { result, calls: fake.calls, text: textOf(result) };
}

const form = (request: RecordedRequest) => new URLSearchParams(String(request.body));
const parsed = (text: string) => JSON.parse(text.slice(text.search(/^[[{]/m)));

describe('nasa_eonet filters', () => {
  const none: Array<[string, Responder]> = [[EONET, () => jsonResponse({ events: [] })]];
  const event = (id: string, date: string, value: number, unit: string) => ({ id, title: id, geometry: [{ date, type: 'Point', coordinates: [1, 2], magnitudeValue: value, magnitudeUnit: unit }] });

  it('uses the last 60 days unless dates are given, never both', async () => {
    assert.equal((await call('nasa_eonet', {}, none)).calls[0].url.searchParams.get('days'), '60');
    const dated = (await call('nasa_eonet', { start_date: '2026-07-01', end_date: '2026-07-31' }, none)).calls[0].url.searchParams;
    assert.deepEqual([dated.get('start'), dated.get('end'), dated.get('days')], ['2026-07-01', '2026-07-31', null]);
  });

  it('always sends both dates, because EONET ignores one without the other', async () => {
    const range = async (args: Record<string, unknown>) => {
      const params = (await call('nasa_eonet', args, none)).calls[0].url.searchParams;
      return [params.get('start'), params.get('end'), params.get('days')];
    };
    assert.deepEqual(await range({ end_date: '2024-07-24' }), ['2024-05-25', '2024-07-24', null]);
    assert.deepEqual(await range({ start_date: '2026-09-01' }), ['2026-09-01', '2026-09-29', null]);
  });

  it('sends the box as west,north,east,south and splits it at the antimeridian', async () => {
    const one = await call('nasa_eonet', { bbox: '-125,32,-114,42' }, none);
    assert.deepEqual(one.calls.map((c) => c.url.searchParams.get('bbox')), ['-125,42,-114,32']);
    const two = await call('nasa_eonet', { bbox: '170,-30,-170,-10' }, none);
    assert.deepEqual(two.calls.map((c) => c.url.searchParams.get('bbox')), ['170,-10,180,-30', '-180,-10,-170,-30']);
  });

  it('always sends a maximum, because EONET hides the largest events without one', async () => {
    const { calls } = await call('nasa_eonet', { mag_id: 'mag_kts', mag_min: 100 }, none);
    assert.deepEqual([calls[0].url.searchParams.get('magMin'), calls[0].url.searchParams.get('magMax')], ['100', '1000000000']);
  });

  it('asks for fires in acres and hectares, then merges them newest first within the limit', async () => {
    const { calls, text } = await call('nasa_eonet', { mag_id: 'ac', mag_min: 20000, limit: 2 }, [
      [EONET, ({ url }) => jsonResponse({ events: url.searchParams.get('magID') === 'ac' ? [event('A', '2026-07-03', 21000, 'acres'), event('B', '2026-07-01', 30000, 'acres')] : [event('C', '2026-07-02', 9000, 'hectare')] })]
    ]);
    assert.deepEqual(calls.map((c) => [c.url.searchParams.get('magID'), c.url.searchParams.get('magMin')]), [['ac', '20000'], ['ha', '8093.7128']]);
    const events = parsed(text);
    assert.deepEqual(events.map((e: { id: string }) => e.id), ['A', 'C']);
    assert.deepEqual(events[1].latest_geometry.magnitude, { value: 9000, unit: 'hectare' });
  });

  it('reports the peak of a storm track, not only its last point', async () => {
    const track = [40, 140, 60].map((kts, i) => ({ date: `2026-09-0${i + 1}`, type: 'Point', coordinates: [i, i], magnitudeValue: kts, magnitudeUnit: 'kts' }));
    const { text } = await call('nasa_eonet', { category: 'severeStorms' }, [[EONET, () => jsonResponse({ events: [{ id: 'S', title: 'S', geometry: track }] })]]);
    assert.deepEqual(parsed(text)[0].peak_magnitude, { value: 140, unit: 'kts', date: '2026-09-02' });
  });

  it('rejects combinations EONET would ignore or answer with nothing', async () => {
    for (const [args, pattern] of [
      [{ days: 5, start_date: '2026-07-01' }, /either days or/],
      [{ start_date: '2026-08-01', end_date: '2026-07-01' }, /must not be after/],
      [{ mag_min: 5 }, /need mag_id/],
      [{ mag_id: 'ac' }, /needs mag_min or mag_max/],
      [{ mag_id: 'zz', mag_min: 1 }, /mag_id/]
    ] as Array<[Record<string, unknown>, RegExp]>) {
      const { result, calls, text } = await call('nasa_eonet', args);
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.match(text, pattern);
      assert.equal(calls.length, 0);
    }
  });
});

describe('nasa_gibs sizing and layers', () => {
  const image = (bytes: number, type = 'image/jpeg'): Array<[string, Responder]> => [[GIBS, () => new Response(randomBytes(bytes), { headers: { 'content-type': type } })]];
  const TRUE_COLOUR = 'VIIRS_NOAA20_CorrectedReflectance_TrueColor';

  it('fits small areas to 1024 pixels as JPEG and stacks layers', async () => {
    const { calls, text } = await call('nasa_gibs', { layer: `${TRUE_COLOUR},VIIRS_NOAA20_Thermal_Anomalies_375m_All`, date: '2026-08-15', bbox: '20,-12,24,-10' }, image(80_000));
    const params = calls[0].url.searchParams;
    assert.deepEqual([params.get('WIDTH'), params.get('HEIGHT'), params.get('FORMAT')], ['1024', '512', 'image/jpeg']);
    assert.equal(params.get('LAYERS'), `${TRUE_COLOUR},VIIRS_NOAA20_Thermal_Anomalies_375m_All`);
    assert.doesNotMatch(text, /single colour/);
  });

  it('allows any resolution that keeps the image within 4096 pixels, and names the largest that fits', async () => {
    const fine = await call('nasa_gibs', { layer: 'X', date: '2026-08-15', bbox: '0,0,1,1', resolution: 400 }, image(80_000, 'image/png'));
    assert.deepEqual([fine.calls[0].url.searchParams.get('WIDTH'), fine.calls[0].url.searchParams.get('FORMAT')], ['400', 'image/png']);
    const tooBig = await call('nasa_gibs', { layer: 'X', date: '2026-08-15', bbox: '0,0,10,5', resolution: 1000 });
    assert.match(tooBig.text, /10000x5000 image.*resolution of at most 409\.6/);
  });

  /** An 8-bit palette PNG, all index 0 except the given pixels. */
  const png = (size: number, dots: Array<[x: number, y: number]> = []) => {
    const chunk = (type: string, body: Buffer) => Buffer.concat([Buffer.from([0, 0, body.length >> 8, body.length & 255]), Buffer.from(type), body, Buffer.alloc(4)]);
    const header = Buffer.alloc(13);
    header.writeUInt32BE(size, 0);
    header.writeUInt32BE(size, 4);
    header.set([8, 3], 8);
    const rows = Buffer.alloc((size + 1) * size);
    for (const [x, y] of dots) rows[y * (size + 1) + 1 + x] = 1;
    return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
  };

  it('calls an image blank only when it is one colour, even with a single fire on it', () => {
    assert.equal(isBlank(png(256), 'image/png'), true);
    assert.equal(isBlank(png(256, [[200, 130]]), 'image/png'), false);
    assert.equal(isBlank(Buffer.alloc(4892, 0x28), 'image/jpeg'), true);
    assert.equal(isBlank(randomBytes(4892), 'image/jpeg'), false);
    assert.equal(isBlank(Buffer.from('not an image'), 'image/png'), false);
  });

  it('explains a fire layer that does not reach back that far', async () => {
    const { text } = await call('nasa_gibs', { layer: 'VIIRS_NOAA20_Thermal_Anomalies_375m_All', date: '2018-11-08' }, [[GIBS, () => textResponse('<ServiceExceptionReport><ServiceException>msShapefileOpen(): The requested shapefile</ServiceException></ServiceExceptionReport>', { headers: { 'content-type': 'text/xml' } })]]);
    assert.match(text, /no data file for 2018-11-08.*MODIS_Combined_Thermal_Anomalies_All/);
  });

  it('says when an image is blank, or is too large to return', async () => {
    assert.match((await call('nasa_gibs', { layer: 'X', date: '2026-12-19', bbox: '0,0,1,1' }, [[GIBS, () => new Response(png(256), { headers: { 'content-type': 'image/png' } })]])).text, /single colour/);
    const large = await call('nasa_gibs', { layer: TRUE_COLOUR, date: '2026-12-19', bbox: '0,0,1,1', format: 'png' }, image(6 * 1024 * 1024, 'image/png'));
    assert.equal(large.result.isError, true);
    assert.match(large.text, /over the 5 MB limit. Use format jpg/);
  });
});

describe('nasa_firms empty results', () => {
  const empty = (range: string): Array<[string, Responder]> => [
    ['firms.modaps.eosdis.nasa.gov/api/data_availability', () => textResponse(`data_id,min_date,max_date\n${range}`)],
    ['firms.modaps.eosdis.nasa.gov/api/area', () => textResponse('latitude,longitude,acq_date\n')]
  ];

  it('separates "no data" from "no fires"', async () => {
    const stale = await call('nasa_firms', { bbox: '0,0,1,1', date: '2026-09-20', source: 'VIIRS_SNPP_NRT' }, empty('VIIRS_SNPP_NRT,2026-06-01,2026-09-02'));
    assert.match(stale.text, /only from 2026-06-01 to 2026-09-02, so this result means no data, not no fires/);
    assert.doesNotMatch(JSON.stringify(stale.result), new RegExp(TEST_FIRMS_KEY));
    const partial = await call('nasa_firms', { bbox: '0,0,1,1', date: '2026-09-20', days: 3 }, empty('VIIRS_NOAA20_NRT,2026-06-01,2026-09-21'));
    assert.match(partial.text, /part of the requested window is missing/);
    const covered = await call('nasa_firms', { bbox: '0,0,1,1', date: '2026-09-20' }, empty('VIIRS_NOAA20_NRT,2026-06-01,2026-09-29'));
    assert.deepEqual((covered.result.structuredContent as { warnings: string[] }).warnings, []);
    const today = await call('nasa_firms', { bbox: '0,0,1,1' }, empty('VIIRS_NOAA20_NRT,2026-06-01,2026-09-29'));
    assert.match(today.text, /covers only 2026-09-29 \(UTC\) so far/);
  });

  it('falls back to the latest day with data when today has none yet', async () => {
    const { calls, result, text } = await call('nasa_firms', { bbox: '0,0,1,1' }, [
      ['firms.modaps.eosdis.nasa.gov/api/data_availability', () => textResponse('data_id,min_date,max_date\nVIIRS_NOAA20_NRT,2026-06-01,2026-09-28')],
      [/\/1\/2026-09-28$/, () => textResponse('latitude,longitude,acq_date\n0.5,0.5,2026-09-28\n')],
      ['firms.modaps.eosdis.nasa.gov/api/area', () => textResponse('latitude,longitude,acq_date\n')]
    ]);
    assert.equal(calls.length, 3);
    const out = result.structuredContent as { total_detections: number; query: { date: string } };
    assert.deepEqual([out.total_detections, out.query.date], [1, '2026-09-28']);
    assert.match(text, /1 FIRMS .*nothing for today \(UTC\) yet[\s\S]*nothing for 2026-09-29 \(UTC\) yet/);
  });

  it('never recommends the source that was just used', async () => {
    const { text } = await call('nasa_firms', { bbox: '0,0,1,1', date: '2020-01-01' }, empty('VIIRS_NOAA20_NRT,2026-06-01,2026-09-29'));
    assert.match(text, /Try source VIIRS_NOAA20_SP from April 2018/);
    const same = await call('nasa_firms', { bbox: '0,0,1,1', date: '2012-01-01', source: 'VIIRS_NOAA20_SP' }, empty('VIIRS_NOAA20_SP,2018-04-01,2026-06-30'));
    assert.match(same.text, /Choose a date in that range/);
  });

  it('still answers when the availability lookup fails', async () => {
    const { result } = await call('nasa_firms', { bbox: '0,0,1,1' }, [
      ['firms.modaps.eosdis.nasa.gov/api/data_availability', () => textResponse('down', { status: 503 })],
      ['firms.modaps.eosdis.nasa.gov/api/area', () => textResponse('latitude,longitude,acq_date\n')]
    ]);
    assert.equal((result.structuredContent as { status: string }).status, 'no_results');
  });
});

describe('nasa_cmr_lookup', () => {
  const COLLECTION = 'C1-TEST';
  const collection = (associations: Record<string, string[]>): [string, Responder] => ['cmr.earthdata.nasa.gov/search/collections', () => jsonResponse({ items: [{ meta: { associations } }] })];

  it('follows dataset links and pages through the ID list', async () => {
    const { calls, text } = await call('nasa_cmr_lookup', { type: 'variables', collection_concept_id: COLLECTION, limit: 2, page: 2 }, [
      collection({ variables: ['V1-T', 'V2-T', 'V3-T', 'V4-T', 'V5-T'] }),
      ['cmr.earthdata.nasa.gov/search/variables', () => jsonResponse({ hits: 2, items: [{ meta: { 'concept-id': 'V3-T' }, umm: { Name: 'rain', Units: 'mm', FillValues: [{ Value: -9999 }] } }] })]
    ]);
    assert.equal(calls[1].method, 'POST');
    assert.deepEqual(form(calls[1]).getAll('concept_id[]'), ['V3-T', 'V4-T']);
    assert.match(text, /5 variables for C1-TEST; showing 1 \(page 2\)\. Pass page 3 for more/);
    assert.deepEqual(parsed(text)[0], { concept_id: 'V3-T', name: 'rain', units: 'mm', fill_values: [-9999] });
  });

  it('searches citation titles and DOIs, which the CMR keyword index does not cover', async () => {
    const route: Array<[string, Responder]> = [['cmr.earthdata.nasa.gov/search/citations', () => jsonResponse({ hits: 1, items: [{ meta: { 'concept-id': 'CIT1-T' }, umm: { Name: 'N', Identifier: '10.1/x', ResolutionAuthority: 'https://doi.org', CitationMetadata: { Title: 'T &amp; U', Year: 2024, Author: [{ Given: 'A', Family: 'B' }] } } }] })]];
    const byTitle = await call('nasa_cmr_lookup', { type: 'citations', keyword: 'IMERG  rain*' }, route);
    const sent = form(byTitle.calls[0]);
    assert.deepEqual([sent.getAll('title[]'), sent.get('options[title][and]'), sent.get('keyword')], [['*IMERG*', '*rain\\**'], 'true', null]);
    assert.deepEqual(parsed(byTitle.text)[0], { concept_id: 'CIT1-T', title: 'T & U', authors: ['A B'], year: 2024, identifier: '10.1/x', url: 'https://doi.org/10.1/x' });
    const byDoi = await call('nasa_cmr_lookup', { type: 'citations', doi: 'https://doi.org/10.1/x' }, route);
    assert.equal(form(byDoi.calls[0]).get('identifier'), '10.1/x');
  });

  it('explains missing links, unknown datasets and missing filters', async () => {
    assert.match((await call('nasa_cmr_lookup', { type: 'tools', collection_concept_id: COLLECTION }, [collection({})])).text, /CMR links no tools to C1-TEST/);
    assert.match((await call('nasa_cmr_lookup', { type: 'tools', collection_concept_id: COLLECTION }, [['cmr.earthdata.nasa.gov', () => jsonResponse({ items: [] })]])).text, /was not found in CMR/);
    assert.match((await call('nasa_cmr_lookup', { type: 'tools' })).text, /give collection_concept_id, keyword or doi/);
    assert.match((await call('nasa_cmr_lookup', { type: 'tools', doi: '10.1/x' })).text, /only to type citations/);
  });
});

describe('nasa_cmr_keywords', () => {
  it('ranks whole-word matches above accidental ones and removes repeats', async () => {
    const labels = ['MEDIAL MORAINE', 'FREEZING RAIN', 'RAIN', 'RAIN', 'RAINFALL', 'RAIN STORMS'];
    const { calls, text } = await call('nasa_cmr_keywords', { query: 'rain' }, [
      ['cmr.earthdata.nasa.gov/kms/', () => jsonResponse({ concepts: labels.map((prefLabel, i) => ({ prefLabel, definitions: i === 3 ? [{ text: 'Liquid   water.' }] : [] })) })]
    ]);
    assert.equal(calls[0].url.pathname, '/kms/concepts/concept_scheme/sciencekeywords/pattern/rain');
    assert.deepEqual(parsed(text).map((k: { keyword: string }) => k.keyword), ['RAIN', 'RAIN STORMS', 'FREEZING RAIN', 'RAINFALL', 'MEDIAL MORAINE']);
    assert.equal(parsed(text)[0].definition, 'Liquid water.');
    assert.equal(keywordRank('SNOW/ICE', 'ice'), 2);
  });
});

describe('GeoJSON areas', () => {
  const CCW = '0,0,2,0,2,1,0,1,0,0';
  const clockwise = [[0, 0], [0, 1], [2, 1], [2, 0], [0, 0]];
  const cmr = (args: Record<string, unknown>) =>
    call('nasa_cmr', args, [['cmr.earthdata.nasa.gov', () => jsonResponse({ feed: { entry: [{ id: 'C1-T', title: 't' }] } }, { headers: { 'cmr-hits': '9', 'cmr-search-after': '["a",1]' } })]]);

  it('accepts a Polygon as an object, a Feature or text, and fixes clockwise order', () => {
    const polygon = { type: 'Polygon', coordinates: [clockwise] };
    for (const input of [polygon, { type: 'Feature', properties: {}, geometry: polygon }, JSON.stringify(polygon), '0,0,0,1,2,1,2,0,0,0', CCW]) {
      assert.equal(areaSchema.parse(input), CCW, JSON.stringify(input));
    }
    assert.equal(areaSchema.parse({ type: 'Polygon', coordinates: [clockwise.slice(0, 4)] }), CCW, 'an open GeoJSON ring is closed');
  });

  it('never flips a ring it cannot judge: across the antimeridian, around a pole, or over 180 degrees wide', () => {
    for (const ring of ['170,-10,-170,-10,-170,10,170,10,170,-10', '170,-10,170,10,-170,10,-170,-10,170,-10', '0,60,90,60,180,60,-90,60,0,60', '0,-60,-90,-60,180,-60,90,-60,0,-60', '-170,-23,170,-23,170,23,-170,23,-170,-23', '-90,60,90,60,0,60,-90,60']) {
      assert.equal(areaSchema.parse(ring), ring);
    }
  });

  it('drops points that become equal when rounded', () => {
    assert.equal(areaSchema.parse({ type: 'Polygon', coordinates: [[[0, 0], [2, 0], [2.000001, 0.000001], [2, 1], [0, 0]]] }), '0,0,2,0,2,1,0,0');
  });

  it('gives a usable cursor for many small polygons', async () => {
    const parts = Array.from({ length: 60 }, (_, i) => [[[i, 0], [i + 1, 0], [i, 1], [i, 0]]]);
    const first = await cmr({ polygon: { type: 'MultiPolygon', coordinates: parts }, limit: 1 });
    const next = await cmr({ cursor: (first.result.structuredContent as { next_cursor: string }).next_cursor });
    assert.equal(next.calls[0].url.searchParams.getAll('polygon[]').length, 60);
  });

  it('searches several polygons with OR and keeps them in the cursor', async () => {
    const area = { type: 'MultiPolygon', coordinates: [[clockwise], [[[10, 10], [12, 10], [12, 11], [10, 10]]]] };
    const first = await cmr({ polygon: area, limit: 1 });
    const params = first.calls[0].url.searchParams;
    assert.deepEqual(params.getAll('polygon[]'), [CCW, '10,10,12,10,12,11,10,10']);
    assert.equal(params.get('options[polygon][or]'), 'true');
    const cursor = (first.result.structuredContent as { next_cursor: string }).next_cursor;
    const next = await cmr({ cursor });
    assert.deepEqual(next.calls[0].url.searchParams.getAll('polygon[]'), params.getAll('polygon[]'));
    assert.equal((await cmr({ cursor, polygon: area })).result.isError, undefined, 'repeating the same area with the cursor is allowed');
  });

  it('explains shapes it cannot use', async () => {
    const circle = Array.from({ length: 2001 }, (_, i) => [Math.cos((i * Math.PI) / 1000) * 10, Math.sin((i * Math.PI) / 1000) * 10]);
    for (const [polygon, pattern] of [
      [{ type: 'Point', coordinates: [0, 0] }, /polygon/],
      [{ type: 'Feature', geometry: { type: 'Point', coordinates: [0, 0] } }, /must be a Polygon or MultiPolygon/],
      [{ type: 'Polygon', coordinates: [[[0, 0], [1, 1]]] }, /at least 4/],
      [{ type: 'Polygon', coordinates: [[[0, 0], [0, 95], [1, 95], [0, 0]]] }, /lat in \[-90,90\]/],
      ['{"type":', /not valid GeoJSON/],
      [{ type: 'Polygon', coordinates: [circle] }, /has 2001 points.*Simplify it to about \d+ points/]
    ] as Array<[unknown, RegExp]>) {
      const { result, text, calls } = await cmr({ polygon });
      assert.equal(result.isError, true, JSON.stringify(polygon).slice(0, 80));
      assert.match(text, pattern);
      assert.equal(calls.length, 0);
    }
  });
});

describe('server instructions', () => {
  it('lead from finding a dataset to checking and getting it, and mention only usable Harmony tools', () => {
    const open = serverInstructions(testConfig());
    assert.match(open, /1\. Find[\s\S]*2\. Check[\s\S]*total_hits is 0[\s\S]*3\. Get[\s\S]*earthaccess/);
    assert.doesNotMatch(open, /nasa_harmony/);
    assert.match(serverInstructions(testConfig({ earthdataToken: TOKEN })), /nasa_harmony_submit/);
    for (const [name] of open.matchAll(/nasa_[a-z_]+/g)) assert.ok(resolveTool(name), name);
  });
});

describe('Harmony tools', () => {
  const HARMONY = 'harmony.earthdata.nasa.gov';
  const running = { jobID: JOB, status: 'running', progress: 0, numInputGranules: 1, links: [] };

  it('are listed only with EARTHDATA_TOKEN, and explain themselves without it', async () => {
    const names = (config: ServerConfig) => listTools(config).map((t) => t.name).filter((n) => n.startsWith('nasa_harmony'));
    assert.deepEqual(names(testConfig()), []);
    assert.equal(names(testConfig({ earthdataToken: TOKEN })).length, 4);
    const { result, calls, text } = await call('nasa_harmony_status', {});
    assert.equal(result.isError, true);
    assert.match(text, /EARTHDATA_TOKEN is not set/);
    assert.equal(calls.length, 0);
  });

  it('builds a subset request and sends the token only as a header', async () => {
    const { calls, result, text } = await call(
      'nasa_harmony_submit',
      { collection_concept_id: 'C1-TEST', bbox: '-10,20,5,30', start_date: '2026-01-01', end_date: '2026-01-02', variables: ['/Grid/rain', 'time'], format: 'image/tiff' },
      [[HARMONY, () => jsonResponse(running)]],
      { earthdataToken: TOKEN }
    );
    const { url, headers } = calls[0];
    assert.equal(url.pathname, '/C1-TEST/ogc-api-coverages/1.0.0/collections/parameter_vars/coverage/rangeset');
    assert.deepEqual(url.searchParams.getAll('subset'), ['lat(20:30)', 'lon(-10:5)', 'time("2026-01-01T00:00:00.000Z":"2026-01-02T23:59:59.999Z")']);
    assert.deepEqual([url.searchParams.get('variable'), url.searchParams.get('maxResults'), url.searchParams.get('forceAsync')], ['/Grid/rain,time', '10', 'true']);
    assert.equal(headers.get('authorization'), `Bearer ${TOKEN}`);
    assert.equal(headers.get('accept'), null, 'Harmony would take it as the output format');
    assert.doesNotMatch(url.toString() + JSON.stringify(result), new RegExp(TOKEN));
    assert.match(text, new RegExp(`job ${JOB} is running`));
  });

  it('uploads a shape as a file with the other options in the same form', async () => {
    const { calls } = await call(
      'nasa_harmony_submit',
      { collection_concept_id: 'C1-TEST', shape: { type: 'Polygon', coordinates: [[[0, 0], [0, 1], [2, 1], [0, 0]]] }, max_files: 1 },
      [[HARMONY, () => jsonResponse(running)]],
      { earthdataToken: TOKEN }
    );
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url.search, '');
    const body = calls[0].body as FormData;
    assert.equal(body.get('maxResults'), '1');
    const geojson = JSON.parse(await (body.get('shapefile') as File).text());
    assert.deepEqual(geojson.features[0].geometry, { type: 'MultiPolygon', coordinates: [[[[0, 0], [2, 1], [0, 1], [0, 0]]]] });
    assert.match((await call('nasa_harmony_submit', { collection_concept_id: 'C1-TEST', bbox: '0,0,1,1', shape: '0,0,1,0,1,1,0,0' }, [], { earthdataToken: TOKEN })).text, /either bbox or shape/);
  });

  it('lists result files, and refuses a job that would change nothing', async () => {
    const done = { ...running, status: 'successful', progress: 100, links: [{ rel: 'data', href: 'https://harmony.earthdata.nasa.gov/x.nc4' }, { rel: 'stac-catalog-json', href: 'https://x' }] };
    const status = await call('nasa_harmony_status', { job_id: JOB }, [[HARMONY, () => jsonResponse(done)]], { earthdataToken: TOKEN });
    assert.deepEqual(parsed(status.text).result_files.map((f: { url: string }) => f.url), ['https://harmony.earthdata.nasa.gov/x.nc4']);
    assert.match((await call('nasa_harmony_submit', { collection_concept_id: 'C1-TEST' }, [], { earthdataToken: TOKEN })).text, /say what to change/);
  });

  it('processes every listed granule unless told otherwise', async () => {
    const granule_ids = Array.from({ length: 25 }, (_, i) => `G${i}-T`);
    const { calls } = await call('nasa_harmony_submit', { collection_concept_id: 'C1-TEST', granule_ids }, [[HARMONY, () => jsonResponse(running)]], { earthdataToken: TOKEN });
    assert.equal(calls[0].url.searchParams.get('maxResults'), '25');
  });

  it('explains a file the archive refused, which needs a one-time approval', async () => {
    const failed = { ...running, status: 'failed', errors: [{ url: 'https://data.gesdisc.earthdata.nasa.gov/x.nc4', message: 'Subsetter failed with error: 403 error retrieving' }] };
    const { text } = await call('nasa_harmony_status', { job_id: JOB }, [[HARMONY, () => jsonResponse(failed)]], { earthdataToken: TOKEN });
    assert.match(text, /approved once by the account owner[\s\S]*data\.gesdisc/);
    const memory = { ...failed, errors: [{ url: 'https://data.gesdisc.earthdata.nasa.gov/3IMERG.20240403.nc4', message: 'out of memory' }] };
    assert.doesNotMatch((await call('nasa_harmony_status', { job_id: JOB }, [[HARMONY, () => jsonResponse(memory)]], { earthdataToken: TOKEN })).text, /approved once/);
  });

  it('turns a rejected token into setup advice', async () => {
    const { text } = await call('nasa_harmony_control', { job_id: JOB, action: 'cancel' }, [[HARMONY, () => jsonResponse({ description: 'Error: You are not authorized' }, { status: 401 })]], { earthdataToken: TOKEN });
    assert.match(text, /rejected EARTHDATA_TOKEN; it may have expired/);
    assert.equal(listTools().find((t) => t.name === 'nasa_harmony_control')?.annotations?.destructiveHint, true);
  });
});

describe('wildfire-report prompt', () => {
  it('starts with a valid EONET search and covers a missing FIRMS key', () => {
    const prompt = findPrompt('wildfire-report')!;
    const args = prompt.toToolArgs({ place: 'Oregon', start_date: '2026-07-01', end_date: '2026-07-31', min_acres: '20000' });
    assert.deepEqual(args, { category: 'wildfires', limit: 50, start_date: '2026-07-01', end_date: '2026-07-31', mag_id: 'ac', mag_min: 20000 });
    assert.ok(resolveTool('nasa_eonet')!.inputSchema.safeParse(args).success);
    assert.deepEqual(prompt.toToolArgs({}), { category: 'wildfires', limit: 50, mag_id: 'ac', mag_min: 20000 });
    assert.deepEqual(prompt.toToolArgs({ place: 'Oregon' }), { category: 'wildfires', limit: 50 });
    assert.match(prompt.message({ place: 'Oregon' }), /for Oregon[\s\S]*FIRMS_MAP_KEY is not set, skip/);
  });
});
