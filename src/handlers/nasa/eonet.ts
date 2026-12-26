import { z } from 'zod';
import { defineTool, READ_ONLY_REMOTE } from '../../tools/types';
import { httpRequest } from '../../util/http';
import { boundingBoxSchema, formatNumber, isoDate, shiftDate, todayUtc, type BoundingBox } from '../../util/validation';
import { boundedText, buildUrl, json, jsonLines, sourceInfo, text, type QueryValue } from '../common';

const SERVICE = 'NASA EONET API';
const EVENTS_URL = 'https://eonet.gsfc.nasa.gov/api/v3/events';
const DEFAULT_DAYS = 60;
/** Without magMax, EONET drops every event of about 10,000 or more, so a minimum alone hides the largest ones. */
const NO_MAXIMUM = 1_000_000_000;
const HECTARES_PER_ACRE = 0.40468564224;

/** Magnitude IDs from https://eonet.gsfc.nasa.gov/api/v3/magnitudes; EONET answers HTTP 500 for any other. */
export const MAGNITUDE_IDS = ['ac', 'ha', 'mag_kts', 'mb', 'mi', 'ml', 'mms', 'mwb', 'mwc', 'mwr', 'sq_NM'] as const;
type MagnitudeId = (typeof MAGNITUDE_IDS)[number];

export const eonetInputSchema = z
  .strictObject({
    category: z
      .string()
      .regex(/^[A-Za-z]+(,[A-Za-z]+)*$/, 'must be one or more EONET category IDs, e.g. wildfires,volcanoes')
      .describe('EONET category ID(s), comma-separated: drought, dustHaze, earthquakes, floods, landslides, manmade, seaLakeIce, severeStorms, snow, tempExtremes, volcanoes, waterColor, wildfires.')
      .optional(),
    days: z.int().min(1).max(3650).describe(`Only events active within this many prior days. Defaults to ${DEFAULT_DAYS} when no dates are given; cannot be combined with start_date or end_date.`).optional(),
    start_date: isoDate('Only events active on or after this date (YYYY-MM-DD). Alone, it means from then until today.').optional(),
    end_date: isoDate(`Only events active on or before this date (YYYY-MM-DD). Alone, it means the ${DEFAULT_DAYS} days up to it.`).optional(),
    bbox: boundingBoxSchema.describe('Only events inside west,south,east,north in decimal degrees. west > east crosses the antimeridian.').optional(),
    mag_id: z
      .enum(MAGNITUDE_IDS)
      .describe('Unit for mag_min/mag_max: ac (acres) or ha (hectares) for fires, mag_kts (wind speed in knots) for storms, sq_NM for sea ice, the others for earthquakes. ac and ha both match fires reported in either unit.')
      .optional(),
    mag_min: z.number().describe('Minimum magnitude, in the unit of mag_id.').optional(),
    mag_max: z.number().describe('Maximum magnitude, in the unit of mag_id.').optional(),
    source: z
      .string()
      .regex(/^[A-Za-z0-9_]+(,[A-Za-z0-9_]+)*$/, 'must be comma-separated EONET source IDs')
      .describe('EONET source ID(s), comma-separated, e.g. InciWeb,EO.')
      .optional(),
    status: z.enum(['open', 'closed', 'all']).default('all').describe('Event status filter.'),
    limit: z.int().min(1).max(500).default(50).describe('Maximum number of events (1-500), most recent first.')
  })
  .superRefine((args, ctx) => {
    if (args.days !== undefined && (args.start_date || args.end_date)) {
      ctx.addIssue({ code: 'custom', message: 'use either days or start_date/end_date, not both' });
    }
    if (args.start_date && args.end_date && args.start_date > args.end_date) {
      ctx.addIssue({ code: 'custom', message: 'start_date must not be after end_date' });
    }
    const hasRange = args.mag_min !== undefined || args.mag_max !== undefined;
    // EONET silently ignores a range without an ID.
    if (hasRange && !args.mag_id) ctx.addIssue({ code: 'custom', message: 'mag_min and mag_max need mag_id, e.g. ac for acres' });
    if (args.mag_id && !hasRange) ctx.addIssue({ code: 'custom', message: 'mag_id needs mag_min or mag_max' });
    if (args.mag_min !== undefined && args.mag_max !== undefined && args.mag_min > args.mag_max) {
      ctx.addIssue({ code: 'custom', message: 'mag_min must not be greater than mag_max' });
    }
  });

type EonetArgs = z.output<typeof eonetInputSchema>;

/** EONET's box order is west,north,east,south, and it misreads boxes that cross the antimeridian. */
function boxQueries(bbox: BoundingBox | undefined): Array<Record<string, QueryValue>> {
  if (!bbox) return [{}];
  const [west, south, east, north] = bbox;
  const boxes = west > east ? [[west, 180], [-180, east]] : [[west, east]];
  return boxes.map(([w, e]) => ({ bbox: [w, north, e, south].map(formatNumber).join(',') }));
}

function magnitudeQueries({ mag_id: id, mag_min: min, mag_max: max }: EonetArgs): Array<Record<string, QueryValue>> {
  if (!id) return [{}];
  const query = (magID: MagnitudeId, factor: number) => {
    const scale = (value: number) => formatNumber(Math.round(value * factor * 10_000) / 10_000);
    return { magID, magMin: min === undefined ? undefined : scale(min), magMax: max === undefined ? NO_MAXIMUM : scale(max) };
  };
  // Each fire is reported in only one of the two units, so both have to be asked for.
  if (id === 'ac') return [query('ac', 1), query('ha', HECTARES_PER_ACRE)];
  if (id === 'ha') return [query('ha', 1), query('ac', 1 / HECTARES_PER_ACRE)];
  return [query(id, 1)];
}

/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed upstream JSON */
const latestOf = (event: any): any => (Array.isArray(event?.geometry) ? event.geometry[event.geometry.length - 1] : undefined);

const magnitudeOf = (geometry: any) =>
  typeof geometry?.magnitudeValue === 'number' ? { value: geometry.magnitudeValue, unit: geometry.magnitudeUnit ?? null } : null;

function summarizeEvent(event: any) {
  const geometry: any[] = Array.isArray(event.geometry) ? event.geometry : [];
  const latest = latestOf(event);
  const peak = geometry
    .filter((item) => magnitudeOf(item))
    .reduce((best: any, item) => (best === undefined || item.magnitudeValue > best.magnitudeValue ? item : best), undefined);
  return {
    id: event.id,
    title: event.title,
    closed: event.closed ?? null,
    categories: (event.categories ?? []).map((c: any) => c.id ?? c.title),
    sources: (event.sources ?? []).map((s: any) => ({ id: s.id, url: s.url })),
    geometry_count: geometry.length,
    latest_geometry: latest ? { date: latest.date, type: latest.type, coordinates: latest.coordinates, magnitude: magnitudeOf(latest) } : null,
    // A storm matches on its strongest point, which is usually not its latest.
    ...(geometry.length > 1 && peak ? { peak_magnitude: { ...magnitudeOf(peak), date: peak.date } } : {}),
    link: event.link ?? null
  };
}

export const eonetTool = defineTool({
  name: 'nasa_eonet',
  title: 'NASA EONET natural events',
  description:
    'Natural events (wildfires, storms, volcanoes, ice, ...) from the Earth Observatory Natural Event Tracker, filtered by date, area, size and category. ' +
    'Each event has its position and size, which can feed nasa_firms, nasa_gibs, nasa_power and nasa_cmr. Filters are never broadened automatically.',
  inputSchema: eonetInputSchema,
  annotations: READ_ONLY_REMOTE,
  async handler({ args, ctx }) {
    // EONET silently ignores a start or an end without the other.
    const end = args.end_date ?? (args.start_date ? todayUtc(ctx.now()) : undefined);
    const start = args.start_date ?? (end ? shiftDate(end, -DEFAULT_DAYS) : undefined);
    const shared = {
      category: args.category,
      days: start ? undefined : (args.days ?? DEFAULT_DAYS),
      start,
      end,
      source: args.source,
      status: args.status,
      limit: args.limit
    };
    const queries = boxQueries(args.bbox).flatMap((box) => magnitudeQueries(args).map((magnitude) => ({ ...shared, ...box, ...magnitude })));
    const responses = await Promise.all(queries.map((query) => httpRequest(ctx.fetch, { service: SERVICE, url: buildUrl(EVENTS_URL, query) })));
    const source = sourceInfo(ctx, SERVICE, responses[0].url);

    const byId = new Map<string, any>();
    for (const response of responses) {
      const events = response.json<any>()?.events;
      for (const event of Array.isArray(events) ? events : []) byId.set(event.id, event);
    }
    let events = [...byId.values()];
    if (responses.length > 1) {
      events = events.sort((a, b) => String(latestOf(b)?.date ?? '').localeCompare(String(latestOf(a)?.date ?? ''))).slice(0, args.limit);
    }
    const results = events.map(summarizeEvent);
    const summary = results.length === 0 ? 'No EONET events matched the filters.' : `Found ${results.length} EONET events${results.length === args.limit ? ` (limit ${args.limit} reached)` : ''}.`;
    return {
      content: [text(summary), ...(results.length ? [boundedText(jsonLines(results), SERVICE, 'Lower limit or days.')] : [])],
      resource: { name: `EONET events${args.category ? ` (${args.category})` : ''}`, mimeType: 'application/json', text: json({ source, data: { events } }), source }
    };
  }
});
/* eslint-enable @typescript-eslint/no-explicit-any */
