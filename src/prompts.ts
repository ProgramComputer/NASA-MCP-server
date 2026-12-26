/**
 * MCP prompts. Each maps its string arguments to arguments for one tool; the
 * legacy "prompts/execute" method runs that tool through the validated path.
 */
export interface PromptArgument {
  name: string;
  description: string;
  required: boolean;
}

export interface PromptDefinition {
  name: string;
  /** Older spellings accepted by prompts/get and prompts/execute. */
  aliases: string[];
  description: string;
  arguments: PromptArgument[];
  tool: string;
  toToolArgs(args: Record<string, string>): Record<string, unknown>;
  message(args: Record<string, string>): string;
}

function numberOrText(value: string | undefined): number | string | undefined {
  if (value === undefined || value === '') return undefined;
  return /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : value;
}

function pick(args: Record<string, string>, mapping: Record<string, (value: string | undefined) => unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, convert] of Object.entries(mapping)) {
    const value = convert(args[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

const asText = (value: string | undefined) => (value === undefined || value === '' ? undefined : value);

function describeCall(tool: string, toolArgs: Record<string, unknown>): string {
  return `Use the ${tool} tool with arguments ${JSON.stringify(toolArgs)}.`;
}

const apodArgs = (args: Record<string, string>) => pick(args, { date: asText, start_date: asText, end_date: asText });

const wildfireArgs = (args: Record<string, string>) => ({
  category: 'wildfires',
  limit: 50,
  ...pick(args, { bbox: asText, start_date: asText, end_date: asText }),
  // Events come newest first, so without any filter the largest fires would be cut off by the limit.
  ...(args.min_acres || !(args.place || args.bbox) ? { mag_id: 'ac', mag_min: numberOrText(args.min_acres || '20000') } : {})
});

export const PROMPTS: PromptDefinition[] = [
  {
    name: 'wildfire-report',
    aliases: [],
    description: 'Find a wildfire and report on it with satellite imagery, fire detections, weather and related datasets',
    arguments: [
      { name: 'place', description: 'Where to look, e.g. "Oregon" or a fire name; defaults to the largest fire of the last 60 days', required: false },
      { name: 'bbox', description: 'Area as west,south,east,north, if you know it', required: false },
      { name: 'start_date', description: 'Start of the period (YYYY-MM-DD)', required: false },
      { name: 'end_date', description: 'End of the period (YYYY-MM-DD)', required: false },
      { name: 'min_acres', description: 'Smallest fire to consider, in acres', required: false }
    ],
    tool: 'nasa_eonet',
    toToolArgs: wildfireArgs,
    message: (args) =>
      [
        `Write a short wildfire report${args.place ? ` for ${args.place}` : ''}.`,
        `1. ${describeCall('nasa_eonet', wildfireArgs(args))}${args.place && !args.bbox ? ` Add a bbox that covers ${args.place}.` : ''} Pick the fire that fits best; if nothing narrows it down, take the largest.`,
        '2. Use nasa_gibs for a box about 1 degree wide around it, with layer VIIRS_NOAA20_CorrectedReflectance_TrueColor,VIIRS_NOAA20_Thermal_Anomalies_375m_All (red marks active fires; before 2020 use MODIS_Combined_Thermal_Anomalies_All as the second layer). EONET often gives the day a fire started, so look at that date and one to three days later and keep the clearest view.',
        '3. Use nasa_firms with the same box and date for fire counts and intensity (frp, in megawatts). For dates more than about three months ago use source VIIRS_NOAA20_SP. If FIRMS_MAP_KEY is not set, skip this step, say so, and rely on the red dots.',
        '4. Use nasa_power at the fire for the week around the date: T2M_MAX, RH2M, WS10M_MAX and PRECTOTCORR, community AG. Values of -999 are missing data.',
        '5. Use nasa_cmr for up to 5 datasets about active fires or burned area that cover the place and dates.',
        'Then summarize: where and how big (EONET often keeps an early size, so call it that), what the satellite saw, whether the weather was hot, dry or windy, and which datasets to use next. Say which steps had no data. This is not an emergency source: point to local authorities for safety decisions.'
      ].join('\n')
  },
  {
    name: 'nasa/get-astronomy-picture',
    aliases: [],
    description: "Fetch NASA's Astronomy Picture of the Day with optional date selection",
    arguments: [
      { name: 'date', description: 'Date of the picture (YYYY-MM-DD); defaults to the latest', required: false },
      { name: 'start_date', description: 'Start of a date range (YYYY-MM-DD)', required: false },
      { name: 'end_date', description: 'End of a date range (YYYY-MM-DD)', required: false }
    ],
    tool: 'nasa_apod',
    toToolArgs: apodArgs,
    message: (args) => describeCall('nasa_apod', apodArgs(args))
  },
  {
    name: 'nasa/browse-near-earth-objects',
    aliases: [],
    description: 'Find near-Earth asteroids within a date range (up to 7 days)',
    arguments: [
      { name: 'start_date', description: 'Start date (YYYY-MM-DD)', required: true },
      { name: 'end_date', description: 'End date (YYYY-MM-DD)', required: true }
    ],
    tool: 'nasa_neo',
    toToolArgs: (args) => pick(args, { start_date: asText, end_date: asText }),
    message: (args) => describeCall('nasa_neo', pick(args, { start_date: asText, end_date: asText }))
  },
  {
    name: 'nasa/view-epic-imagery',
    aliases: [],
    description: 'Browse Earth Polychromatic Imaging Camera views of Earth',
    arguments: [
      { name: 'collection', description: "Image collection ('natural' or 'enhanced')", required: false },
      { name: 'date', description: 'Date of images (YYYY-MM-DD)', required: false }
    ],
    tool: 'nasa_epic',
    toToolArgs: (args) => pick(args, { collection: asText, date: asText }),
    message: (args) => describeCall('nasa_epic', pick(args, { collection: asText, date: asText }))
  },
  {
    name: 'jpl_query-small-body-database',
    aliases: ['jpl/query-small-body-database'],
    description: 'Look up an asteroid or comet in the JPL Small-Body Database',
    arguments: [
      { name: 'object_name', description: "Name or designation (e.g. 'Ceres')", required: false },
      { name: 'spk_id', description: 'SPK-ID of the object', required: false }
    ],
    tool: 'jpl_sbdb',
    toToolArgs: (args) => pick({ sstr: args.object_name, spk: args.spk_id } as Record<string, string>, { sstr: asText, spk: numberOrText }),
    message: (args) => describeCall('jpl_sbdb', pick({ sstr: args.object_name, spk: args.spk_id } as Record<string, string>, { sstr: asText, spk: numberOrText }))
  },
  {
    name: 'jpl_find-close-approaches',
    aliases: ['jpl/find-close-approaches'],
    description: 'Find close approaches of asteroids and comets to Earth or other planets',
    arguments: [
      { name: 'dist_max', description: 'Maximum distance, e.g. 0.05 (au) or 10LD', required: false },
      { name: 'date_min', description: 'Start date (YYYY-MM-DD)', required: false },
      { name: 'date_max', description: 'End date (YYYY-MM-DD)', required: false },
      { name: 'body', description: 'Body (default Earth)', required: false }
    ],
    tool: 'jpl_cad',
    toToolArgs: (args) => pick(args, { dist_max: asText, date_min: asText, date_max: asText, body: asText }),
    message: (args) => describeCall('jpl_cad', pick(args, { dist_max: asText, date_min: asText, date_max: asText, body: asText }))
  },
  {
    name: 'jpl_get-fireball-data',
    aliases: ['jpl/get-fireball-data'],
    description: 'Retrieve fireball events detected by US Government sensors',
    arguments: [
      { name: 'date_min', description: 'Start date (YYYY-MM-DD)', required: false },
      { name: 'date_max', description: 'End date (YYYY-MM-DD)', required: false },
      { name: 'energy_min', description: 'Minimum radiated energy (1e10 J)', required: false }
    ],
    tool: 'jpl_fireball',
    toToolArgs: (args) => pick(args, { date_min: asText, date_max: asText, energy_min: numberOrText }),
    message: (args) => describeCall('jpl_fireball', pick(args, { date_min: asText, date_max: asText, energy_min: numberOrText }))
  },
  {
    name: 'apod-daily',
    aliases: [],
    description: "Get NASA's Astronomy Picture of the Day with a natural language prompt",
    arguments: [
      { name: 'date', description: 'Date of the picture (YYYY-MM-DD); defaults to the latest', required: false },
      { name: 'start_date', description: 'Start of a date range (YYYY-MM-DD)', required: false },
      { name: 'end_date', description: 'End of a date range (YYYY-MM-DD)', required: false }
    ],
    tool: 'nasa_apod',
    toToolArgs: apodArgs,
    message: (args) =>
      `Show me the NASA Astronomy Picture of the Day${args.date ? ` for ${args.date}` : ''}` +
      `${args.start_date ? ` from ${args.start_date} to ${args.end_date || 'today'}` : ''}.`
  }
];

export function findPrompt(name: string): PromptDefinition | undefined {
  return PROMPTS.find((prompt) => prompt.name === name || prompt.aliases.includes(name));
}

export function missingPromptArguments(prompt: PromptDefinition, args: Record<string, string>): string[] {
  return prompt.arguments.filter((arg) => arg.required && !args[arg.name]).map((arg) => arg.name);
}
