import { z } from 'zod';
import { defineTool, READ_ONLY_REMOTE, type ToolContext } from '../../tools/types';
import { ConfigurationError, ToolInputError, UpstreamError } from '../../util/errors';
import { areaSchema, areaToGeoJson } from '../../util/geometry';
import { httpRequest, type HttpResponse } from '../../util/http';
import { boundingBoxSchema, formatNumber, isoDate } from '../../util/validation';
import { buildUrl, json, sourceInfo, text, type QueryValue } from '../common';

const SERVICE = 'NASA Harmony';
export const HARMONY_BASE_URL = 'https://harmony.earthdata.nasa.gov';
const TOKEN_HELP = 'Create a free token at https://urs.earthdata.nasa.gov (Generate Token; it lasts 60 days) and set EARTHDATA_TOKEN.';

const collectionId = z
  .string()
  .trim()
  .regex(/^C\d+-[A-Za-z0-9_]+$/, 'must be a CMR collection concept ID such as C2723754864-GES_DISC')
  .describe('Dataset concept_id from nasa_cmr.');
const jobId = z.string().trim().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, 'must be a Harmony job ID (a UUID)');

/** Calls Harmony as the token's owner. Harmony redirects anonymous callers to an HTML login page. */
async function harmonyRequest(ctx: ToolContext, path: string, params: Record<string, QueryValue | string[]> = {}, shape?: object): Promise<HttpResponse> {
  const token = ctx.config.earthdataToken;
  if (!token) throw new ConfigurationError(`EARTHDATA_TOKEN is not set. Harmony needs an Earthdata Login. ${TOKEN_HELP}`);
  const url = buildUrl(`${HARMONY_BASE_URL}${path}`);
  // Harmony takes a shape only as an uploaded file, with the other parameters in the same form.
  const form = shape ? new FormData() : undefined;
  for (const [key, value] of Object.entries(params)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined && item !== null) (form ?? url.searchParams).append(key, String(item));
    }
  }
  // Harmony's documentation calls this field "shape", but its server only accepts "shapefile".
  if (form) form.append('shapefile', new Blob([JSON.stringify(shape)], { type: 'application/geo+json' }), 'shape.geojson');
  try {
    // No Accept header: Harmony takes it as the output format for the data files.
    const response = await httpRequest(ctx.fetch, { service: SERVICE, url, headers: { Authorization: `Bearer ${token}` }, timeoutMs: 60_000, ...(form ? { method: 'POST' as const, body: form } : {}) });
    if (new URL(response.url).hostname === 'urs.earthdata.nasa.gov') {
      throw new UpstreamError(SERVICE, 'http', 'redirected to login', 401);
    }
    return response;
  } catch (error) {
    if (error instanceof UpstreamError && error.status === 401) {
      throw new ConfigurationError(`Harmony rejected EARTHDATA_TOKEN; it may have expired. ${TOKEN_HELP}`);
    }
    throw error;
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed upstream JSON */
function summarizeJob(job: any, maxLinks: number) {
  const links: any[] = (job.links ?? []).filter((link: any) => link.rel === 'data');
  return {
    job_id: job.jobID,
    status: job.status,
    progress: job.progress,
    message: job.message,
    created: job.createdAt,
    updated: job.updatedAt,
    results_expire: job.dataExpiration,
    input_granules: job.numInputGranules,
    // link.bbox is left out: Harmony repeats the source file's area there, even for cropped files.
    ...(links.length ? { result_files: links.slice(0, maxLinks).map((link) => ({ url: link.href, title: link.title, type: link.type, temporal: link.temporal })) } : {}),
    ...(job.errors?.length ? { errors: job.errors.slice(0, 10) } : {})
  };
}

function jobText(job: any): string {
  const state = `Harmony job ${job.jobID} is ${job.status} (${job.progress ?? 0}%).`;
  if (job.status === 'successful' || job.status === 'complete_with_errors') return `${state} Downloading the files needs the same Earthdata Login.`;
  if (job.status === 'paused') return `${state} Harmony pauses large jobs after a few files so you can check them; resume it with nasa_harmony_control.`;
  if (job.status === 'running' || job.status === 'accepted' || job.status === 'previewing') return `${state} Check again with nasa_harmony_status.`;
  if (job.status === 'failed' && [job.message, ...(job.errors ?? []).map((error: any) => error.message)].some((message) => /\b403 error\b/.test(String(message)))) {
    return `${state} NASA's archive refused the file. Each data center has to be approved once by the account owner: open the failed file's url below in a browser, sign in to Earthdata and accept, then submit again.`;
  }
  return state;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export const harmonyOptionsTool = defineTool({
  name: 'nasa_harmony_options',
  title: 'NASA Harmony processing options',
  description: 'What NASA Harmony can do with a dataset before you download it: crop by area, time or variable, change projection, average, and which output formats it offers.',
  requires: 'earthdataToken',
  inputSchema: z.strictObject({ collection_concept_id: collectionId }),
  annotations: READ_ONLY_REMOTE,
  async handler({ args, ctx }) {
    const response = await harmonyRequest(ctx, '/capabilities', { collectionId: args.collection_concept_id });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed upstream JSON
    const data = response.json<any>();
    const source = sourceInfo(ctx, SERVICE, response.url);
    const result = {
      collection_concept_id: data.conceptId,
      short_name: data.shortName,
      ...data.summary,
      services: (data.services ?? []).map((service: { name: string }) => service.name),
      variables: (data.variables ?? []).map((variable: { name: string }) => variable.name)
    };
    return {
      content: [text(result.services.length ? `Harmony options for ${data.shortName ?? args.collection_concept_id}:` : `Harmony has no processing services for ${args.collection_concept_id}.`), text(json(result))],
      resource: { name: `Harmony options ${args.collection_concept_id}`, mimeType: 'application/json', text: json({ source, data }), source }
    };
  }
});

export const harmonySubmitInputSchema = z
  .strictObject({
    collection_concept_id: collectionId,
    bbox: boundingBoxSchema.describe('Crop to west,south,east,north in decimal degrees. west > east crosses the antimeridian.').optional(),
    shape: areaSchema.describe('Crop to a GeoJSON Polygon or MultiPolygon, or "lon1,lat1,...,lon1,lat1" text, if nasa_harmony_options shows shape subsetting. Holes are ignored.').optional(),
    start_date: isoDate('First day of data (YYYY-MM-DD).').optional(),
    end_date: isoDate('Last day of data, inclusive (YYYY-MM-DD).').optional(),
    variables: z.array(z.string().trim().min(1).max(200)).min(1).max(50).describe('Variable names to keep, from nasa_cmr_lookup or nasa_harmony_options. Omit for all.').optional(),
    granule_ids: z.array(z.string().trim().regex(/^G\d+-[A-Za-z0-9_]+$/, 'must be a granule concept ID')).min(1).max(100).describe('Process only these files (granule concept IDs from nasa_cmr).').optional(),
    format: z.string().trim().regex(/^[\w.+-]+\/[\w.+-]+(;[\w=.+-]+)?$/, 'must be a MIME type such as application/netcdf').describe('Output MIME type from nasa_harmony_options, e.g. application/netcdf or image/tiff.').optional(),
    output_crs: z.string().trim().min(1).max(200).describe('Output projection, e.g. EPSG:4326.').optional(),
    concatenate: z.boolean().describe('Join the results into one file, if the dataset supports it.').optional(),
    max_files: z.int().min(1).max(2000).describe('Maximum number of input files to process. Defaults to 10, or to all of granule_ids. Raise it only after checking how many files match.').optional()
  })
  .superRefine((args, ctx) => {
    if (args.start_date && args.end_date && args.start_date > args.end_date) ctx.addIssue({ code: 'custom', message: 'start_date must not be after end_date' });
    if (args.bbox && args.shape) ctx.addIssue({ code: 'custom', message: 'use either bbox or shape, not both' });
    if (!args.bbox && !args.shape && !args.start_date && !args.end_date && !args.variables && !args.granule_ids && !args.format && !args.output_crs && !args.concatenate) {
      ctx.addIssue({ code: 'custom', message: 'say what to change: bbox, shape, dates, variables, granule_ids, format, output_crs or concatenate' });
    }
  });

export const harmonySubmitTool = defineTool({
  name: 'nasa_harmony_submit',
  title: 'Start a NASA Harmony job',
  description:
    'Ask NASA Harmony to crop, convert or reproject a dataset and make files to download. Starts a job on your Earthdata account and returns its job_id; follow it with nasa_harmony_status. Check nasa_harmony_options first.',
  requires: 'earthdataToken',
  inputSchema: harmonySubmitInputSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler({ args, ctx }) {
    const subset: string[] = [];
    if (args.bbox) {
      const [west, south, east, north] = args.bbox.map(formatNumber);
      subset.push(`lat(${south}:${north})`, `lon(${west}:${east})`);
    }
    if (args.start_date || args.end_date) {
      const start = args.start_date ? `"${args.start_date}T00:00:00.000Z"` : '*';
      const end = args.end_date ? `"${args.end_date}T23:59:59.999Z"` : '*';
      subset.push(`time(${start}:${end})`);
    }
    // parameter_vars keeps names with slashes, such as /Grid/precipitation, out of the URL path.
    const path = `/${args.collection_concept_id}/ogc-api-coverages/1.0.0/collections/${args.variables ? 'parameter_vars' : 'all'}/coverage/rangeset`;
    const response = await harmonyRequest(ctx, path, {
      subset,
      variable: args.variables?.join(','),
      granuleId: args.granule_ids?.join(','),
      format: args.format,
      outputCrs: args.output_crs,
      concatenate: args.concatenate,
      maxResults: args.max_files ?? args.granule_ids?.length ?? 10,
      forceAsync: true
    }, args.shape ? { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: areaToGeoJson(args.shape) }] } : undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed upstream JSON
    const job = response.json<any>();
    if (!job?.jobID) throw new UpstreamError(SERVICE, 'invalid_response', `${SERVICE} did not return a job: ${String(job?.description ?? job?.message ?? 'unexpected response').slice(0, 300)}`);
    return { content: [text(jobText(job)), text(json(summarizeJob(job, 20)))] };
  }
});

export const harmonyStatusTool = defineTool({
  name: 'nasa_harmony_status',
  title: 'Check NASA Harmony jobs',
  description: 'Progress and result files of a Harmony job, or your most recent jobs when job_id is omitted.',
  requires: 'earthdataToken',
  inputSchema: z.strictObject({
    job_id: jobId.describe('Job ID from nasa_harmony_submit. Omit to list recent jobs.').optional(),
    limit: z.int().min(1).max(200).default(20).describe('Result files (or jobs) per page.'),
    page: z.int().min(1).default(1).describe('Page number, starting at 1.')
  }),
  annotations: READ_ONLY_REMOTE,
  async handler({ args, ctx }) {
    const response = await harmonyRequest(ctx, args.job_id ? `/jobs/${args.job_id}` : '/jobs', { page: args.page, limit: args.limit, linktype: 'https' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed upstream JSON
    const data = response.json<any>();
    if (args.job_id) return { content: [text(jobText(data)), text(json(summarizeJob(data, args.limit)))] };
    const jobs = (data.jobs ?? []).map((job: unknown) => summarizeJob(job, 0));
    return { content: [text(`${data.count ?? jobs.length} Harmony jobs on this account; showing ${jobs.length} (page ${args.page}).`), ...(jobs.length ? [text(json(jobs))] : [])] };
  }
});

export const harmonyControlTool = defineTool({
  name: 'nasa_harmony_control',
  title: 'Pause, resume or cancel a NASA Harmony job',
  description: 'Pause, resume or cancel one of your Harmony jobs. A canceled job cannot be resumed. Use only when the user asks for it.',
  requires: 'earthdataToken',
  inputSchema: z.strictObject({ job_id: jobId.describe('Job ID from nasa_harmony_submit or nasa_harmony_status.'), action: z.enum(['pause', 'resume', 'cancel']) }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  async handler({ args, ctx }) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed upstream JSON
      const job = (await harmonyRequest(ctx, `/jobs/${args.job_id}/${args.action}`)).json<any>();
      return { content: [text(jobText(job)), text(json(summarizeJob(job, 0)))] };
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 409) throw new ToolInputError(`the job cannot be changed that way now. ${error.message}`);
      throw error;
    }
  }
});
