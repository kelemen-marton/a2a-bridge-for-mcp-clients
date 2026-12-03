/**
 * Skills and structured skill input.
 *
 * A2A has no core field for picking a skill (a2aproject/A2A#1989). The
 * proposed standard is the data-only Media Type Schemas extension
 * (a2aproject/A2A#2396): the agent card publishes a schema per structured
 * media type and, per skill, a canonical input mode. A `data` part with that
 * media type is a skill hint. Agents without it get the hint as text.
 */
import { isV1, type AgentCard, type Endpoint } from './card.ts';

export const MEDIA_TYPE_SCHEMAS = 'https://a2a-protocol.org/extensions/media-type-schemas/v1';

/** A published schema for one media type: inline (`schema`) or by reference (`url`). */
export interface MediaTypeSchema {
  mediaType: string;
  schema?: unknown;
  url?: string;
  digest?: string;
  dialect?: string;
  description?: string;
}

export interface SkillInfo {
  id: string;
  name?: string;
  description?: string;
  tags: string[];
  inputModes: string[];
  outputModes: string[];
  /** Media type for invoking the skill with structured input, and its schema. */
  input?: MediaTypeSchema;
  /** Media type the skill answers structured requests with, and its schema. */
  output?: MediaTypeSchema;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);

interface ParsedMediaType {
  type: string;
  params: Map<string, string>;
}

function parseMediaType(raw: string): ParsedMediaType | undefined {
  const [essence, ...rest] = raw.split(';');
  const type = essence!.trim().toLowerCase();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type)) return undefined;
  const params = new Map<string, string>();
  for (const param of rest) {
    const eq = param.indexOf('=');
    if (eq > 0) params.set(param.slice(0, eq).trim().toLowerCase(), param.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1'));
  }
  return { type, params };
}

/**
 * Extension §4.2: equal type and subtype (case-insensitive), and every
 * parameter of the declared type present with the same value.
 */
export function mediaTypeMatches(declared: string, actual: string): boolean {
  const d = parseMediaType(declared);
  const a = parseMediaType(actual);
  if (!d || !a || d.type !== a.type) return false;
  return [...d.params].every(([key, value]) => a.params.get(key) === value);
}

const isWildcard = (mediaType: string): boolean => mediaType.includes('*');

function schemaEntry(raw: unknown): MediaTypeSchema | undefined {
  if (!isObject(raw)) return undefined;
  const mediaType = str(raw['mediaType']);
  if (!mediaType || isWildcard(mediaType) || !parseMediaType(mediaType)) return undefined;
  const hasSchema = 'schema' in raw && (isObject(raw['schema']) || typeof raw['schema'] === 'boolean');
  const url = str(raw['url']);
  // Exactly one of `schema` or an absolute https `url` (§3.1 rule 1).
  if (hasSchema === (url !== undefined)) return undefined;
  if (url && !/^https:\/\//i.test(url)) return undefined;
  return {
    mediaType,
    ...(hasSchema ? { schema: raw['schema'] } : { url: url! }),
    ...(str(raw['digest']) ? { digest: str(raw['digest'])! } : {}),
    ...(str(raw['dialect']) ? { dialect: str(raw['dialect'])! } : {}),
    ...(str(raw['description']) ? { description: str(raw['description'])! } : {}),
  };
}

/**
 * The card's skills, with structured input/output modes from the Media Type
 * Schemas extension where it declares them. Entries that break the
 * extension's rules are ignored rather than trusted.
 */
export function skillCatalog(card: AgentCard): SkillInfo[] {
  const ext = (card.capabilities?.extensions ?? []).find((e) => e.uri === MEDIA_TYPE_SCHEMAS);
  const params = isObject(ext?.params) ? ext.params : {};

  const schemas: MediaTypeSchema[] = [];
  for (const raw of Array.isArray(params['schemas']) ? params['schemas'] : []) {
    const entry = schemaEntry(raw);
    // No two entries may match the same media type (rule 2); the first one wins.
    if (entry && !schemas.some((s) => mediaTypeMatches(s.mediaType, entry.mediaType))) schemas.push(entry);
  }
  const schemaFor = (mediaType: string | undefined): MediaTypeSchema | undefined =>
    mediaType ? schemas.find((s) => mediaTypeMatches(s.mediaType, mediaType)) : undefined;

  const entries = new Map<string, Json>();
  for (const raw of Array.isArray(params['skills']) ? params['skills'] : []) {
    const id = isObject(raw) ? str(raw['skillId']) : undefined;
    if (id && !entries.has(id)) entries.set(id, raw as Json);
  }

  const usedInputModes = new Set<string>();
  return (card.skills ?? []).flatMap((skill) => {
    const id = str(skill.id);
    // Ids are shown in metadata and lists: no control characters, bounded length.
    if (!id || id.length > 200 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(id)) return [];
    const info: SkillInfo = {
      id,
      ...(str(skill.name) ? { name: skill.name! } : {}),
      ...(str(skill.description) ? { description: skill.description! } : {}),
      tags: strings(skill.tags),
      inputModes: strings(skill.inputModes),
      outputModes: strings(skill.outputModes),
    };
    const entry = entries.get(id);
    const inputMode = str(entry?.['canonicalInputMode']);
    const outputMode = str(entry?.['canonicalOutputMode']);
    // Rule 6: the canonical input mode is one of the skill's input modes, has a schema, and is unique.
    const input = schemaFor(inputMode);
    if (inputMode && input && info.inputModes.some((m) => mediaTypeMatches(m, inputMode)) && !usedInputModes.has(input.mediaType)) {
      usedInputModes.add(input.mediaType);
      info.input = { ...input, mediaType: inputMode };
      // Rule 7: the same for the optional canonical output mode.
      const output = schemaFor(outputMode);
      if (outputMode && output && info.outputModes.some((m) => mediaTypeMatches(m, outputMode))) {
        info.output = { ...output, mediaType: outputMode };
      }
    }
    return [info];
  });
}

export interface SkillRequest {
  skill: string;
  /** Structured input for the skill; sent typed when the agent publishes a canonical input mode. */
  input?: Record<string, unknown>;
}

export interface SkillPlan {
  /** `typed`: a data part in the skill's canonical input mode; `instruction`: a text hint. */
  mode: 'typed' | 'instruction';
  skill: string;
  text: string;
  data?: { mediaType: string; value: unknown };
  /** Extensions to activate for this request. */
  extensions: string[];
  acceptedOutputModes: string[];
  notes: string[];
}

function instructionText(skill: SkillInfo | undefined, id: string, text: string, input: unknown, mediaType?: string): string {
  const name = skill?.name && skill.name !== id ? `"${skill.name}" skill (id ${id})` : `"${id}" skill`;
  const block = input === undefined ? '' : `\n\nInput${mediaType ? ` (${mediaType})` : ''}:\n\`\`\`json\n${JSON.stringify(input, null, 2)}\n\`\`\``;
  return `Use your ${name}.\n\n${text}${block}`;
}

/**
 * Plans how to ask for a skill: a typed data part when the agent publishes a
 * canonical input mode and speaks v1.x, otherwise a text instruction.
 * `card` is empty for profiles with an explicit endpoint; then any skill id is
 * passed through as text.
 */
export function planSkill(
  { skill, input }: SkillRequest,
  { card, endpoint, text }: { card: AgentCard; endpoint: Endpoint; text: string },
): SkillPlan {
  const catalog = skillCatalog(card);
  const notes: string[] = [];
  let info: SkillInfo | undefined;
  if (catalog.length) {
    const wanted = skill.toLowerCase();
    info = catalog.find((s) => s.id === skill) ?? catalog.find((s) => s.id.toLowerCase() === wanted || s.name?.toLowerCase() === wanted);
    if (!info) throw new Error(`The agent has no skill "${skill}". Its skills: ${catalog.map((s) => s.id).join(', ')}`);
  } else {
    notes.push('the agent card lists no skills, so the skill is only named in the text');
  }
  const id = info?.id ?? skill;

  if (info?.input && input !== undefined) {
    if (endpoint.transport === 'mcp-tools') {
      notes.push('typed input cannot be sent over MCP tools, so it is sent as text');
    } else if (isV1(endpoint.version)) {
      return {
        mode: 'typed',
        skill: id,
        text,
        data: { mediaType: info.input.mediaType, value: input },
        // A canonical mode implies the card declares the extension. Activation
        // asks the agent to report input that does not conform (§4.1).
        extensions: [MEDIA_TYPE_SCHEMAS],
        acceptedOutputModes: info.output ? [info.output.mediaType] : [],
        notes,
      };
    } else {
      notes.push(`typed input needs A2A v1.0 or later, but the agent speaks v${endpoint.version}`);
    }
  } else if (info?.input) {
    notes.push(`skill "${id}" accepts structured input (${info.input.mediaType}); pass input to send it typed`);
  }
  return {
    mode: 'instruction',
    skill: id,
    text: instructionText(info, id, text, input, info?.input?.mediaType),
    extensions: [],
    acceptedOutputModes: [],
    notes,
  };
}

/** Inline schemas larger than this are referred to rather than shown. */
export const MAX_SCHEMA_CHARS = 8_000;

function describeSchema(label: string, schema: MediaTypeSchema): string[] {
  const lines = [`  ${label}: ${schema.mediaType}${schema.description ? ` — ${schema.description}` : ''}`];
  if (schema.url) lines.push(`    schema: ${schema.url}${schema.digest ? ` (digest ${schema.digest})` : ''}`);
  else {
    const json = JSON.stringify(schema.schema);
    lines.push(json.length <= MAX_SCHEMA_CHARS ? `    schema: ${json}` : `    schema: inline, ${json.length} characters (too large to show)`);
  }
  return lines;
}

/** A plain-text listing of the skills, for the get_agent_skills tool. */
export function describeSkills(catalog: SkillInfo[]): string {
  if (!catalog.length) return '(the agent card lists no skills)';
  return catalog
    .map((s) => {
      const head = `- ${s.id}${s.name && s.name !== s.id ? ` (${s.name})` : ''}${s.description ? `: ${s.description}` : ''}`;
      const lines = [head];
      if (s.tags.length) lines.push(`  tags: ${s.tags.join(', ')}`);
      if (s.input) lines.push(...describeSchema('structured input', s.input));
      if (s.output) lines.push(...describeSchema('structured output', s.output));
      return lines.join('\n');
    })
    .join('\n');
}
