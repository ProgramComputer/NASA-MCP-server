import { z } from 'zod';
import { defineTool, READ_ONLY_REMOTE, type ToolContext } from '../../../tools/types';
import { ToolInputError } from '../../../util/errors';
import { decodeEntities } from '../../../util/html';
import { httpRequest } from '../../../util/http';
import { SERVER_VERSION } from '../../../version';
import { boundedText, buildUrl, json, jsonLines, sourceInfo, text } from '../../common';

const SERVICE = 'NASA CMR';
const KMS_SERVICE = 'NASA Keyword Management Service';
const MAX_TEXT = 500;

export const LOOKUP_TYPES = ['variables', 'services', 'tools', 'citations'] as const;
type LookupType = (typeof LOOKUP_TYPES)[number];

export const KEYWORD_SCHEMES = ['sciencekeywords', 'platforms', 'instruments', 'projects', 'providers', 'locations'] as const;

export const cmrLookupInputSchema = z
  .strictObject({
    type: z
      .enum(LOOKUP_TYPES)
      .describe('variables: measurements in a dataset (units, scale, fill values). services: subsetting and access services. tools: web portals and software. citations: papers that used a dataset.'),
    collection_concept_id: z
      .string()
      .trim()
      .regex(/^C\d+-[A-Za-z0-9_]+$/, 'must be a CMR collection concept ID such as C2723754864-GES_DISC')
      .describe('Only records linked to this dataset (concept_id from nasa_cmr).')
      .optional(),
    keyword: z.string().trim().min(2).max(200).describe('Free-text search. For citations, every word must appear in the title.').optional(),
    doi: z.string().trim().min(3).max(200).describe('Citations only: DOI of the paper, e.g. 10.1175/JHM-D-15-0190.1.').optional(),
    limit: z.int().min(1).max(50).default(10).describe('Records per page (1-50).'),
    page: z.int().min(1).max(1000).default(1).describe('Page number, starting at 1.')
  })
  .superRefine((args, ctx) => {
    if (!args.collection_concept_id && !args.keyword && !args.doi) {
      ctx.addIssue({ code: 'custom', message: 'give collection_concept_id, keyword or doi' });
    }
    if (args.doi && args.type !== 'citations') ctx.addIssue({ code: 'custom', message: 'doi applies only to type citations' });
  });

const clip = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const plain = decodeEntities(value).replace(/\s+/g, ' ').trim();
  return plain.length > MAX_TEXT ? `${plain.slice(0, MAX_TEXT)}…` : plain;
};

/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed UMM metadata */
const NORMALIZERS: Record<LookupType, (umm: any) => Record<string, unknown>> = {
  variables: (umm) => ({
    name: umm.Name,
    long_name: umm.LongName,
    standard_name: umm.StandardName,
    definition: clip(umm.Definition),
    units: umm.Units,
    data_type: umm.DataType,
    scale: umm.Scale,
    offset: umm.Offset,
    fill_values: umm.FillValues?.map((item: any) => item.Value),
    valid_ranges: umm.ValidRanges?.map((item: any) => ({ min: item.Min, max: item.Max })),
    dimensions: umm.Dimensions?.map((item: any) => `${item.Name} (${item.Size})`)
  }),
  services: (umm) => ({
    name: umm.Name,
    long_name: umm.LongName,
    type: umm.Type === 'NOT PROVIDED' ? undefined : umm.Type,
    description: clip(umm.Description),
    url: umm.URL?.URLValue,
    subsetting: umm.ServiceOptions?.Subset ? Object.keys(umm.ServiceOptions.Subset) : undefined
  }),
  tools: (umm) => ({
    name: umm.Name,
    long_name: umm.LongName,
    type: umm.Type,
    description: clip(umm.Description),
    url: umm.URL?.URLValue,
    url_template: umm.PotentialAction?.Target?.UrlTemplate,
    url_parameters: umm.PotentialAction?.QueryInput?.map((item: any) => ({ name: item.ValueName, required: Boolean(item.ValueRequired), meaning: item.Description ?? item.ValueType }))
  }),
  citations: (umm) => {
    const meta = umm.CitationMetadata ?? {};
    const authors: string[] = (meta.Author ?? []).map((author: any) => [author.Given, author.Family].filter(Boolean).join(' '));
    return {
      title: clip(meta.Title ?? umm.Name),
      authors: authors.length > 5 ? [...authors.slice(0, 5), `and ${authors.length - 5} more`] : authors,
      year: meta.Year,
      published_in: meta.Container || undefined,
      identifier: umm.Identifier,
      url: umm.ResolutionAuthority && umm.Identifier ? `${String(umm.ResolutionAuthority).replace(/\/$/, '')}/${umm.Identifier}` : undefined,
      abstract: clip(umm.Abstract)
    };
  }
};

const cmrHeaders = { 'Client-Id': `nasa-mcp-server/${SERVER_VERSION}` };

async function linkedConceptIds(ctx: ToolContext, collection: string, type: LookupType): Promise<string[]> {
  const url = buildUrl(`${ctx.config.cmrBaseUrl}/collections.umm_json`, { concept_id: collection });
  const response = await httpRequest(ctx.fetch, { service: SERVICE, url, headers: cmrHeaders });
  const item = response.json<any>()?.items?.[0];
  if (!item) throw new ToolInputError(`collection_concept_id ${collection} was not found in CMR.`);
  return item.meta?.associations?.[type] ?? [];
}

export const cmrLookupTool = defineTool({
  name: 'nasa_cmr_lookup',
  title: 'NASA CMR variables, services, tools and citations',
  description:
    "Look up what goes with an Earthdata dataset: its variables, access services, web tools, and the papers that used it. Start from a dataset's concept_id (from nasa_cmr), or search by keyword or DOI. No API key needed.",
  inputSchema: cmrLookupInputSchema,
  annotations: READ_ONLY_REMOTE,
  async handler({ args, ctx }) {
    const { type, collection_concept_id: collection, keyword, doi, limit, page } = args;
    const form = new URLSearchParams({ page_size: String(limit) });
    let linkedTotal: number | undefined;
    if (collection) {
      const ids = await linkedConceptIds(ctx, collection, type);
      // Without another filter the page can be cut from the ID list; otherwise CMR has to filter the whole list.
      const paged = !keyword && !doi;
      const wanted = paged ? ids.slice((page - 1) * limit, page * limit) : ids;
      if (paged) linkedTotal = ids.length;
      if (wanted.length === 0) {
        return { content: [text(ids.length === 0 ? `CMR links no ${type} to ${collection}.` : `No more ${type} for ${collection}: it has ${ids.length} in total.`)] };
      }
      for (const id of wanted) form.append('concept_id[]', id);
      form.set('page_num', paged ? '1' : String(page));
    } else {
      form.set('page_num', String(page));
    }
    if (doi) form.set('identifier', doi.replace(/^(https?:\/\/(dx\.)?doi\.org\/|doi:)/i, ''));
    if (keyword && type === 'citations') {
      // CMR's keyword index does not cover citations. Its pattern syntax treats * and ? as wildcards.
      for (const word of keyword.split(/\s+/)) form.append('title[]', `*${word.replace(/[*?\\]/g, '\\$&')}*`);
      form.set('options[title][pattern]', 'true');
      form.set('options[title][and]', 'true');
    } else if (keyword) {
      form.set('keyword', keyword);
    }

    // POST: a dataset can have hundreds of linked records, too many IDs for a URL.
    const url = `${ctx.config.cmrBaseUrl}/${type}.umm_json`;
    const response = await httpRequest(ctx.fetch, {
      service: SERVICE,
      url,
      method: 'POST',
      headers: { ...cmrHeaders, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString()
    });
    const data = response.json<any>();
    const items: any[] = Array.isArray(data?.items) ? data.items : [];
    const results = items.map((item) => ({ concept_id: item.meta?.['concept-id'], ...NORMALIZERS[type](item.umm ?? {}) }));
    const total = linkedTotal ?? (typeof data?.hits === 'number' ? data.hits : results.length);
    const source = sourceInfo(ctx, SERVICE, response.url);
    const more = page * limit < total ? ` Pass page ${page + 1} for more.` : '';
    const scope = collection ? ` for ${collection}` : '';
    return {
      content: [
        text(results.length ? `${total} ${type}${scope}; showing ${results.length} (page ${page}).${more}` : `No ${type}${scope} matched.`),
        ...(results.length ? [boundedText(jsonLines(results), SERVICE, 'Lower limit.')] : [])
      ],
      resource: { name: `CMR ${type}${scope}`, mimeType: 'application/json', text: json({ source, data }), source }
    };
  }
});

export const cmrKeywordsInputSchema = z.strictObject({
  query: z.string().trim().min(2).max(100).describe('Everyday or partial term, e.g. rain, sea ice, MODIS.'),
  scheme: z.enum(KEYWORD_SCHEMES).default('sciencekeywords').describe('Vocabulary to search.'),
  limit: z.int().min(1).max(50).default(10).describe('Maximum number of keywords (1-50).')
});

/** KMS matches anywhere in a word ("rain" finds MORAINE), so whole-word matches go first. */
export function keywordRank(label: string, query: string): number {
  const [name, term] = [label.toLowerCase(), query.toLowerCase()];
  if (name === term) return 0;
  const index = ` ${name.replace(/[^a-z0-9]+/g, ' ')} `.indexOf(` ${term.replace(/[^a-z0-9]+/g, ' ')} `);
  if (index === 0) return 1;
  if (index > 0) return 2;
  return name.startsWith(term) ? 3 : 4;
}

export const cmrKeywordsTool = defineTool({
  name: 'nasa_cmr_keywords',
  title: 'NASA Earthdata keywords',
  description:
    'Find the official NASA (GCMD) terms for a topic, satellite, instrument or project, with definitions. Use the result as keyword, platform, instrument or project in nasa_cmr. No API key needed.',
  inputSchema: cmrKeywordsInputSchema,
  annotations: READ_ONLY_REMOTE,
  async handler({ args, ctx }) {
    // KMS sits next to the search API on every CMR host.
    const root = ctx.config.cmrBaseUrl.replace(/\/search$/, '');
    const url = buildUrl(`${root}/kms/concepts/concept_scheme/${args.scheme}/pattern/${encodeURIComponent(args.query)}`, { format: 'json', page_size: 2000 });
    const response = await httpRequest(ctx.fetch, { service: KMS_SERVICE, url, headers: cmrHeaders });
    const data = response.json<any>();
    const concepts: any[] = Array.isArray(data?.concepts) ? data.concepts : [];
    const byLabel = new Map<string, { keyword: string; definition?: string }>();
    for (const concept of concepts) {
      const label = String(concept.prefLabel ?? '');
      const definition = clip(concept.definitions?.[0]?.text);
      // The same term can sit in several branches; one entry is enough to search with.
      if (label && !byLabel.get(label)?.definition) byLabel.set(label, { keyword: label, ...(definition ? { definition } : {}) });
    }
    const ranked = [...byLabel.values()].sort(
      (a, b) => keywordRank(a.keyword, args.query) - keywordRank(b.keyword, args.query) || a.keyword.length - b.keyword.length || a.keyword.localeCompare(b.keyword)
    );
    const results = ranked.slice(0, args.limit);
    const source = sourceInfo(ctx, KMS_SERVICE, response.url);
    return {
      content: [
        text(results.length ? `${ranked.length} ${args.scheme} terms contain "${args.query}"; showing ${results.length}, closest first.` : `No ${args.scheme} terms contain "${args.query}". Try a shorter or different word.`),
        ...(results.length ? [text(jsonLines(results))] : [])
      ],
      resource: { name: `Earthdata keywords: ${args.query}`, mimeType: 'application/json', text: json({ source, data: ranked }), source }
    };
  }
});
/* eslint-enable @typescript-eslint/no-explicit-any */
