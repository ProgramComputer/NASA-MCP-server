import { z } from 'zod';
import { formatNumber, isValidLonLat, parseCoordinatePairs } from './validation';

type Point = [lon: number, lat: number];

/** Keeps a search and its continuation cursor within CMR's URL limit. About 280 points. */
export const MAX_AREA_CHARS = 5000;

/**
 * Twice the signed area on a flat map; positive means counter-clockwise.
 * Longitudes are unwrapped so shapes across the antimeridian keep their order.
 */
function signedArea(ring: Point[]): number {
  let area = 0;
  let x = ring[0][0];
  for (let i = 1; i < ring.length; i++) {
    let step = ring[i][0] - ring[i - 1][0];
    if (step > 180) step -= 360;
    if (step < -180) step += 360;
    area += x * ring[i][1] - (x + step) * ring[i - 1][1];
    x += step;
  }
  return area;
}

function counterClockwise(ring: Point[]): Point[] {
  return signedArea(ring) < 0 ? [...ring].reverse() : ring;
}

const toText = (ring: Point[]) => ring.map((point) => point.map(formatNumber).join(',')).join(',');

const isPoint = (value: unknown): value is number[] => Array.isArray(value) && value.length >= 2 && typeof value[0] === 'number' && typeof value[1] === 'number';

/** Outer rings of a GeoJSON Polygon or MultiPolygon, or a message saying what is wrong with it. */
function geoJsonRings(input: Record<string, unknown>): Point[][] | string {
  const geometry = (input.type === 'Feature' ? input.geometry : input) as { type?: unknown; coordinates?: unknown } | null | undefined;
  const { type, coordinates } = geometry ?? {};
  if ((type !== 'Polygon' && type !== 'MultiPolygon') || !Array.isArray(coordinates)) return 'GeoJSON must be a Polygon or MultiPolygon (or a Feature holding one)';
  const outer: unknown[] = type === 'Polygon' ? [coordinates[0]] : coordinates.map((polygon) => (Array.isArray(polygon) ? polygon[0] : undefined));
  const rings: Point[][] = [];
  for (const ring of outer) {
    if (!Array.isArray(ring) || !ring.every(isPoint)) return 'GeoJSON coordinates must be rings of [longitude, latitude] points';
    // Five decimals is about one metre, and keeps long outlines short enough to send.
    const points = ring.map(([lon, lat]): Point => [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5]);
    const [first, last] = [points[0], points[points.length - 1]];
    if (first && last && (first[0] !== last[0] || first[1] !== last[1])) points.push(first);
    rings.push(points);
  }
  return rings.length ? rings : 'GeoJSON has no polygons';
}

/**
 * An area as "lon,lat,..." text (one ring, or a list of rings) or GeoJSON.
 * The result is one string for one ring and a list otherwise, always
 * counter-clockwise because CMR rejects clockwise rings.
 */
export const areaSchema = z
  .union([
    z.string().max(200_000),
    z.array(z.string()).min(1).max(50),
    z.looseObject({ type: z.enum(['Polygon', 'MultiPolygon', 'Feature']) }).describe('GeoJSON geometry')
  ])
  .transform((value, ctx): string | string[] => {
    const fail = (message: string) => {
      ctx.addIssue({ code: 'custom', message });
      return z.NEVER;
    };
    let input: unknown = value;
    if (typeof value === 'string' && value.trim().startsWith('{')) {
      try {
        input = JSON.parse(value);
      } catch {
        return fail('is not valid GeoJSON');
      }
    }
    let rings: Point[][];
    if (typeof input === 'string' || Array.isArray(input)) {
      rings = [];
      for (const item of Array.isArray(input) ? (input as string[]) : [input]) {
        const pairs = parseCoordinatePairs(item);
        if (!pairs) return fail('polygon must be comma-separated lon,lat pairs or GeoJSON');
        const [first, last] = [pairs[0], pairs[pairs.length - 1]];
        if (pairs.length >= 4 && (first[0] !== last[0] || first[1] !== last[1])) return fail('polygon must be closed (last point equal to the first)');
        rings.push(pairs);
      }
    } else {
      const result = geoJsonRings(input as Record<string, unknown>);
      if (typeof result === 'string') return fail(result);
      rings = result;
    }
    for (const ring of rings) {
      if (ring.length < 4) return fail('polygon needs at least 4 lon,lat points');
      if (!ring.every(isValidLonLat)) return fail('polygon coordinates must be lon in [-180,180], lat in [-90,90] (order lon,lat)');
    }
    const texts = rings.map((ring) => toText(counterClockwise(ring)));
    const length = texts.reduce((sum, item) => sum + item.length, 0);
    if (length > MAX_AREA_CHARS) {
      const points = rings.reduce((sum, ring) => sum + ring.length, 0);
      return fail(`has ${points} points, too many for NASA's search. Simplify it to about ${Math.max(4, Math.floor((points * MAX_AREA_CHARS) / length))} points, or use a bounding box`);
    }
    return texts.length === 1 ? texts[0] : texts;
  });

/** GeoJSON for an area produced by {@link areaSchema}. */
export function areaToGeoJson(area: string | string[]): { type: 'MultiPolygon'; coordinates: Point[][][] } {
  return { type: 'MultiPolygon', coordinates: [area].flat().map((ring) => [parseCoordinatePairs(ring) ?? []]) };
}
