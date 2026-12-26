import { z } from 'zod';
import { defineTool, READ_ONLY_REMOTE } from '../../tools/types';
import { ToolInputError, UpstreamError } from '../../util/errors';
import { httpRequest, summarizeErrorBody } from '../../util/http';
import { boundingBoxSchema, formatNumber, isoDate } from '../../util/validation';
import { buildUrl, json, MAX_IMAGE_BYTES, sourceInfo, text } from '../common';

const SERVICE = 'NASA GIBS WMS';
const WMS_URL = 'https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi';
/** Clients and models reject or shrink larger images. */
const MAX_SIDE_PIXELS = 4096;
/** Longest side when no resolution is given: sharp enough to read, small enough for every client. */
const AUTO_SIDE_PIXELS = 1024;
/** GIBS advertises LayerLimit 5 in its WMS capabilities. */
const MAX_LAYERS = 5;
/** Photographic layers: a PNG of one is about ten times the size of a JPEG. */
const PHOTO_LAYER = /CorrectedReflectance|BlueMarble/;

export const gibsInputSchema = z.strictObject({
  layer: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+(,[A-Za-z0-9_.-]+)*$/, 'must be GIBS layer identifiers separated by commas')
    .refine((value) => value.split(',').length <= MAX_LAYERS, { message: `at most ${MAX_LAYERS} layers can be combined` })
    .describe(
      'GIBS layer identifier, or up to 5 separated by commas and drawn bottom to top. True colour: VIIRS_NOAA20_CorrectedReflectance_TrueColor (2018 on), MODIS_Terra_CorrectedReflectance_TrueColor (2000 on). ' +
        'Add ",VIIRS_NOAA20_Thermal_Anomalies_375m_All" to mark active fires in red.'
    ),
  date: isoDate('Imagery date (YYYY-MM-DD).'),
  format: z.enum(['png', 'jpg', 'jpeg']).describe('Image format. Defaults to jpg when a true-colour layer is included, otherwise png.').optional(),
  resolution: z
    .number()
    .gt(0)
    .describe(
      `Output resolution in pixels per degree. Omit to make the longest side ${AUTO_SIDE_PIXELS} pixels. MODIS and VIIRS imagery has about 400 pixels per degree of real detail. Each side is limited to ${MAX_SIDE_PIXELS} pixels.`
    )
    .optional(),
  bbox: boundingBoxSchema
    .default([-180, -90, 180, 90])
    .describe('Area as west,south,east,north in decimal degrees (EPSG:4326). Defaults to the whole globe.')
});

/** A single-colour image compresses to almost nothing: the layer has no data for that place and day. */
export function looksBlank(bytes: number, pixels: number, mimeType: string): boolean {
  if (pixels < 10_000) return false;
  return bytes / pixels < (mimeType === 'image/jpeg' ? 0.012 : 0.005);
}

export const gibsTool = defineTool({
  name: 'nasa_gibs',
  title: 'NASA GIBS satellite imagery',
  description:
    'Render one or more Global Imagery Browse Services (GIBS) layers for a date and bounding box as an image (WMS GetMap, EPSG:4326). ' +
    'Layers can be stacked, for example active fire detections over true-colour imagery. No API key needed.',
  inputSchema: gibsInputSchema,
  annotations: READ_ONLY_REMOTE,
  async handler({ args, ctx }) {
    const [west, south, east, north] = args.bbox;
    if (west > east) {
      throw new ToolInputError('bbox crosses the antimeridian (west > east); request each side separately.');
    }
    const longest = Math.max(east - west, north - south);
    if (east === west || north === south) throw new ToolInputError('bbox has no area; give it some width and height.');
    const resolution = args.resolution ?? AUTO_SIDE_PIXELS / longest;
    const side = (degrees: number) => Math.round(degrees * resolution);
    // An automatic size never fails on a thin strip; an explicit one must be usable as given.
    const width = args.resolution === undefined ? Math.max(1, side(east - west)) : side(east - west);
    const height = args.resolution === undefined ? Math.max(1, side(north - south)) : side(north - south);
    if (width < 1 || height < 1 || width > MAX_SIDE_PIXELS || height > MAX_SIDE_PIXELS) {
      throw new ToolInputError(
        `bbox and resolution produce a ${width}x${height} image; each side must be between 1 and ${MAX_SIDE_PIXELS} pixels. ` +
          `For this bbox use a resolution of at most ${Math.floor((MAX_SIDE_PIXELS / longest) * 100) / 100}, or a smaller bbox.`
      );
    }
    const mime = (args.format ?? (PHOTO_LAYER.test(args.layer) ? 'jpg' : 'png')) === 'png' ? 'image/png' : 'image/jpeg';
    // WMS 1.3.0 with EPSG:4326 uses latitude-first axis order.
    const url = buildUrl(WMS_URL, {
      SERVICE: 'WMS',
      VERSION: '1.3.0',
      REQUEST: 'GetMap',
      FORMAT: mime,
      LAYERS: args.layer,
      CRS: 'EPSG:4326',
      BBOX: [south, west, north, east].map(formatNumber).join(','),
      WIDTH: width,
      HEIGHT: height,
      TIME: args.date
    });
    let response;
    try {
      response = await httpRequest(ctx.fetch, { service: SERVICE, url, maxBytes: MAX_IMAGE_BYTES });
    } catch (error) {
      if (error instanceof UpstreamError && error.kind === 'too_large') {
        throw new UpstreamError(SERVICE, 'too_large', `The ${width}x${height} image is over the ${MAX_IMAGE_BYTES / 1024 / 1024} MB limit. Use format jpg or a lower resolution.`);
      }
      throw error;
    }
    const contentType = response.contentType.split(';')[0].trim().toLowerCase();
    if (!contentType.startsWith('image/')) {
      // GIBS reports WMS errors as XML ServiceExceptionReports with HTTP 200.
      const message = /<ServiceException(?:\s[^>]*)?>([\s\S]*?)<\/ServiceException>/i
        .exec(response.text())?.[1]
        ?.replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      throw new UpstreamError(SERVICE, 'invalid_response', `${SERVICE} did not return an image: ${message ?? summarizeErrorBody(response.text(), contentType)}`);
    }
    const source = sourceInfo(ctx, SERVICE, response.url);
    const blank = looksBlank(response.body.length, width * height, contentType);
    const metadata = { layer: args.layer, date: args.date, bbox: args.bbox, width, height, mimeType: contentType, looks_blank: blank, source };
    const note = blank
      ? ' The image looks blank: this layer probably has no data (or nothing detected) for this place and date. Try another date, or another satellite such as VIIRS_NOAA20 or MODIS_Terra.'
      : '';
    return {
      content: [
        text(`GIBS ${args.layer} on ${args.date}, bbox ${args.bbox.join(',')}, ${width}x${height} ${contentType}.${note}`),
        { type: 'image', data: response.body.toString('base64'), mimeType: contentType }
      ],
      resource: { name: `GIBS ${args.layer} ${args.date}`, mimeType: 'application/json', text: json(metadata), source }
    };
  }
});
