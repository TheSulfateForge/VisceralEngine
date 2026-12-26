import { GeminiService } from '../geminiService';
import { WORLD_DECOMPOSITION_SCHEMA } from '../schemas/worldSchema';
import { GEMINI_SAFETY_SETTINGS } from '../constants';
import { attachNpcBodies, attachNpcVoices } from '../utils/worldSeedBodies';
import {
  batchSections, duplicateHeaders, emptyWorld, mergeWorlds, nameKey, normalizeWorld,
  reconcileBatch, splitBatch, splitSeed,
  type EntityKind, type ExtractedWorld, type SeedSection,
} from '../utils/worldSeedChunks';
import { mergeExpansion, relevantExisting, type ExistingWorld } from '../utils/worldSeedMerge';

/* ────────────────────────────────────────────────────────────────────────────
 * Constants
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * Output ceiling for ONE batch. A 25K-character batch comes back as roughly
 * 8K tokens; the rest is headroom for models that think inside this budget.
 */
const BATCH_MAX_OUTPUT_TOKENS = 32768;

/** Batches in flight at once. */
const BATCH_CONCURRENCY = 3;

/** Give up on a request that has returned nothing by now. */
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

const MAX_ATTEMPTS = 3;
const MAX_TAGS = 10;

/* ────────────────────────────────────────────────────────────────────────────
 * Types
 * ──────────────────────────────────────────────────────────────────────────── */

export interface MissingEntry {
  name: string;
  kind: EntityKind;
  reason: string;
}

/** What did NOT make it into the result. Both lists empty = complete. */
export interface ExtractionReport {
  missing: MissingEntry[];
  warnings: string[];
}

export interface WorldExtraction extends ExtractedWorld {
  report: ExtractionReport;
}

export interface ExtractionOptions {
  onProgress?: (done: number, total: number) => void;
}

type FailureKind = 'truncated' | 'malformed' | 'empty' | 'blocked' | 'transient' | 'fatal';

export class WorldExtractionError extends Error {
  constructor(public readonly kind: FailureKind, message: string) {
    super(message);
    this.name = 'WorldExtractionError';
  }
}

/** Sort any thrown error into what the batch runner should do about it. */
export const classifyExtractionError = (e: unknown): WorldExtractionError => {
  if (e instanceof WorldExtractionError) return e;
  const message = e instanceof Error ? e.message : String(e);
  const status = Number((e as { status?: unknown } | null)?.status) || 0;
  // Every batch would fail the same way: bad key, no credit, no provider.
  if ([401, 402, 403, 404].includes(status) || /api key/i.test(message)) {
    return new WorldExtractionError('fatal', message);
  }
  if (/failed to fetch|networkerror|load failed/i.test(message)) {
    return new WorldExtractionError('transient', `Connection to the AI provider was lost (${message}).`);
  }
  return new WorldExtractionError('transient', message);
};

/* ────────────────────────────────────────────────────────────────────────────
 * Prompts
 * ──────────────────────────────────────────────────────────────────────────── */

const SYSTEM_INSTRUCTION_DECOMPOSE =
  "You are a precise extraction engine. Faithfully decompose world descriptions into structured JSON. " +
  "PRESERVE SOURCE WORDING VERBATIM in every text field — descriptions, personalities, goals, lore content, " +
  "and rule text must copy the source as written. Never paraphrase, summarize, condense, or drop sentences. " +
  "If the source devotes four sentences to an NPC's appearance, your description field has four sentences. " +
  "Prefer granularity over compression — every distinct concept, faction, rule, NPC, location, and mechanic " +
  "in the source MUST appear as its own entry. Never summarize multiple topics into one entry. " +
  "When the source uses '=== Name ===' headers, treat each header as a separate top-level entity to extract. " +
  "Output only valid JSON.";

const SYSTEM_INSTRUCTION_EXPAND =
  "You are a precise world-building assistant. Merge new content into existing world data without " +
  "duplicating entries. Update existing entries when new detail is provided. PRESERVE SOURCE WORDING VERBATIM " +
  "in every text field — never paraphrase or condense. Output only valid JSON.";

function buildDecomposePrompt(description: string): string {
  return `You are a world-building extraction engine. Your job is to faithfully decompose a world description into structured data for a retrieval-augmented generation (RAG) database.

WORLD DESCRIPTION:
${description}

VERBATIM PRESERVATION (highest priority):
- Every text field (descriptions, personalities, goals, lore content, rule descriptions) MUST preserve the source wording verbatim or as close to verbatim as possible.
- Do NOT paraphrase, summarize, or condense. Do NOT drop sentences. Do NOT collapse multiple sentences into one.
- If the source has four sentences on an NPC's appearance, your "description" field has those four sentences.
- If the source lists three goals as separate bullet/sentence items, your "goals" array has three entries — copy each verbatim.
- Personality fields with multiple traits ("Calm. Patient. Slow to surprise. Believes hospitality is the cheapest defense...") must include EVERY trait — do not drop the trailing beliefs/quirks.
- Faction fields (territory, resources, dispositions, key members) must include EVERY entry the source lists, with parenthetical qualifiers preserved.
- Location connections: if the source lists multiple travel modes for the same destination, emit one connection per mode.

HEADER CONVENTION:
- The source uses "=== Name ===" as a header for each entity. Every header MUST become an entry. Do not skip any.
- Classify each "=== Name ===" section by the metadata fields in its body:
    • "Role:" / "Personality:" / "Goals:" → NPC
    • Inside an NPC: a "Body:" block (Height / Weight / Build / Breasts / Penis / Vaginal Depth / Tightness / Virgin lines) and a "Race: ... | Gender: ..." line are physical data — keep them OUT of "personality"; append them verbatim to the END of that NPC's "description". Never turn them into lore or rules.
    • Inside an NPC's Personality, "Voice:" is a sub-section like "Actual Core:" and "The Kinks:" — keep it INSIDE "personality", verbatim, in the position the source gives it.
    • "Territory:" / "Influence:" / "Dispositions:" / "Leader:" → Faction
    • "Connections:" / "Population" / "Controlling Faction:" → Location
    • Explicit "Rule:" or mechanical "must / cannot / always" wording with no other typed fields → Rule
    • Otherwise (or "Category:" line present) → Lore

EXTRACTION RULES:
- Extract ALL explicitly stated information. Do not omit, merge, or compress details that are distinct in the source.
- Each lore entry must cover exactly ONE distinct concept. Never combine multiple topics (e.g., six magic types) into a single entry — each gets its own entry.
- Each lore keyword must be unique and specific enough to distinguish it from every other entry (e.g., "Fire Magic" not "Magic Types", "Hucow Biology" not "Races").
- Lore content must include EVERY sentence the source devotes to that topic — never reduce to a one-line summary.
- Extract ALL factions/powers/nations described. Do not cap at an arbitrary number.
- Extract ALL mechanical rules described (magic systems, restrictions, laws, policies, dungeon mechanics, tracking/communication limits, biological traits) — each as its own entry, with the full rule text.
- Extract ALL races/species with their unique traits, abilities, and limitations as separate lore entries.
- Lore categories are freeform — if the source supplies "Category: X", use X exactly. Otherwise pick the best fit.
- Location tags, travel modes, and faction resource types are freeform — use whatever terms appear in the source.
- Only invent details to fill structural gaps (e.g., travel times not stated, default NPC personality when none provided) — never invent lore, factions, rules, or NPC traits that contradict or dilute the source.

QUANTITY GUIDANCE (scale with input detail):
- Locations: Extract every named location and every "===" header that classifies as a location.
- Factions: Extract every named faction, power, nation, political entity, or "===" header with Territory/Influence/Dispositions.
- Lore: Create one entry per distinct concept. A detailed world may produce 30-80+ entries. Err heavily on the side of more granular entries.
- NPCs: Extract every "===" header with Role/Personality/Goals fields. Do NOT cap at faction membership — every named character with a profile is an NPC entry. If the source has 13 NPC profiles, your output has 13 NPCs.
- Rules: Extract every stated mechanical rule, restriction, or law as its own entry, with the full rule text preserved.
- Tags: 3-10 tags describing genre, tone, and setting.

Return ONLY the JSON object, no other text.`;
}

const KIND_LABEL: Record<EntityKind, string> = {
  npc: 'NPC → npcs', faction: 'Faction → factions', location: 'Location → locations',
  rule: 'Rule → rules', lore: 'Lore → lore',
};

/** Tells the model exactly which records a labelled batch must produce. */
function buildSectionList(batch: SeedSection[]): string {
  const labelled = batch.filter(s => s.labelled);
  if (labelled.length === 0) return '';
  return `

SECTIONS IN THIS TEXT (this list overrides the quantity guidance above):
${labelled.map((s, i) => `${i + 1}. ${s.name} [${KIND_LABEL[s.kind]}]`).join('\n')}
Return one entry for EACH section listed, in the array shown, with its name copied exactly as listed.
Do NOT create entries for people, places, factions or topics that are only mentioned inside these sections — they have their own sections elsewhere.`;
}

function buildTagNote(wantTags: boolean): string {
  return wantTags ? '' : '\n\nThis is one part of a longer document. Return an EMPTY "tags" array.';
}

function buildBatchPrompt(batch: SeedSection[], wantTags: boolean): string {
  return buildDecomposePrompt(batch.map(s => s.text).join('\n\n')) + buildSectionList(batch) + buildTagNote(wantTags);
}

function buildExpandPrompt(
  batch: SeedSection[],
  context: { json: string; namesOnly: string[] },
  wantTags: boolean,
): string {
  return `You are a world-building extraction engine. New text is being ADDED to an existing world.

NEW TEXT:
${batch.map(s => s.text).join('\n\n')}
${context.json ? `
EXISTING ENTRIES THIS TEXT MAY CHANGE:
${context.json}
` : ''}${context.namesOnly.length > 0 ? `
ALSO ALREADY IN THE WORLD (text not shown; if the new text adds to one of these, return an entry with ONLY the new detail): ${context.namesOnly.join('; ')}
` : ''}
WHAT TO RETURN:
- ONLY entries the new text adds or changes. Never return an existing entry the new text does not change. Everything else is kept automatically.
- For a NEW entry: a complete record, source wording preserved verbatim. Do NOT paraphrase, summarize or drop sentences.
- For a CHANGED entry shown above: the complete updated record under the SAME name — all of its existing text, with the new wording spliced in and anything the new text contradicts corrected.
- Classify "=== Name ===" sections by their fields (Role/Personality/Goals → NPC; Territory/Influence/Dispositions → Faction; Connections/Population → Location; "Rule:" or mechanical "must/cannot" text → Rule; otherwise Lore).
- Inside an NPC, "Voice:" stays inside "personality". A "Body:" block and a "Race: ... | Gender: ..." line go at the END of "description", never into lore or rules.
- Each lore entry covers exactly ONE concept with a unique keyword.
- Lore categories, location tags, travel modes and faction resources are freeform.
- Return empty arrays for categories with nothing to add.${buildSectionList(batch)}${buildTagNote(wantTags)}

Return ONLY the JSON object, no other text.`;
}

/**
 * Follow-up for UNLABELLED prose, where there are no headers to check against
 * and a low entry count is the only sign that something was compressed away.
 */
function proseShortfall(text: string, world: ExtractedWorld): string[] {
  const words = text.split(/\s+/).length;
  const minLore = Math.max(10, Math.floor(words / 150));
  const minRules = Math.max(3, Math.floor(words / 500));
  const issues: string[] = [];
  if (world.lore.length < minLore) {
    issues.push(`INSUFFICIENT LORE — You produced ${world.lore.length} lore entries but the source warrants at least ${minLore}. Re-read it and split compressed entries: each magic type, race, dungeon mechanic, legal system, biological trait and social structure is its own entry.`);
  }
  if (world.rules.length < minRules) {
    issues.push(`INSUFFICIENT RULES — You produced ${world.rules.length} rules but the source warrants at least ${minRules}. Extract every mechanical rule, restriction, policy and law as a separate entry.`);
  }
  return issues;
}

function buildSupplementPrompt(text: string, current: ExtractedWorld, issues: string[]): string {
  return `You are a world-building extraction engine performing a SUPPLEMENTAL PASS to capture missed content.

WORLD DESCRIPTION:
${text}

ALREADY EXTRACTED (do NOT duplicate — only add NEW entries):
- NPCs: ${current.npcs.map(n => n.name).join(', ')}
- Factions: ${current.factions.map(f => f.name).join(', ')}
- Locations: ${current.locations.map(l => l.name).join(', ')}
- Lore keywords: ${current.lore.map(l => l.keyword).join(', ')}
- Rules: ${current.rules.map(r => r.name).join(', ')}

ISSUES TO FIX:
${issues.map((s, i) => `${i + 1}. ${s}`).join('\n')}

VERBATIM REQUIREMENT: Every text field in the new entries MUST preserve the source wording verbatim. Do NOT paraphrase or summarize. Do NOT invent content to reach a count.

Return a JSON object with ONLY the new/missing entries. Include empty arrays for categories that need no additions.
Return ONLY the JSON object, no other text.`;
}

/* ────────────────────────────────────────────────────────────────────────────
 * Service
 * ──────────────────────────────────────────────────────────────────────────── */

type PromptBuilder = (batch: SeedSection[], wantTags: boolean) => string;

interface BatchOutcome {
  world: ExtractedWorld;
  missing: MissingEntry[];
  warnings: string[];
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

const proseLabel = (s: SeedSection): string => `Text starting “${s.text.slice(0, 60).replace(/\s+/g, ' ')}…”`;

const allMissing = (batch: SeedSection[], reason: string): MissingEntry[] =>
  batch.map(s => ({ name: s.labelled ? s.name : proseLabel(s), kind: s.kind, reason }));

const joinOutcomes = (parts: BatchOutcome[]): BatchOutcome => ({
  world: mergeWorlds(parts.map(p => p.world)),
  missing: parts.flatMap(p => p.missing),
  warnings: parts.flatMap(p => p.warnings),
});

const countEntries = (w: ExtractedWorld): number =>
  w.locations.length + w.factions.length + w.lore.length + w.npcs.length + w.rules.length;

export class WorldService {
  constructor(private client: GeminiService) {}

  /** One structured-output request. Throws WorldExtractionError. */
  private async callStructured(prompt: string, systemInstruction: string, temperature: number): Promise<ExtractedWorld> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const response = await Promise.race([
      this.client.ai.models.generateContent({
        model: this.client.modelName,
        contents: prompt,
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseSchema: WORLD_DECOMPOSITION_SCHEMA,
          safetySettings: GEMINI_SAFETY_SETTINGS,
          temperature,
          topP: 0.90,
          topK: 30,
          maxOutputTokens: BATCH_MAX_OUTPUT_TOKENS,
        }
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new WorldExtractionError('transient', 'The AI provider did not answer within 5 minutes.')),
          REQUEST_TIMEOUT_MS,
        );
      }),
    ]).finally(() => clearTimeout(timer));

    const finish = String(response?.candidates?.[0]?.finishReason ?? '');
    const text = response?.text?.trim() ?? '';
    if (finish === 'MAX_TOKENS') {
      throw new WorldExtractionError('truncated', 'The reply was cut off at the output limit.');
    }
    if (/SAFETY|PROHIBITED|BLOCKLIST|RECITATION/.test(finish) || response?.promptFeedback?.blockReason) {
      throw new WorldExtractionError('blocked', 'The AI provider blocked this content.');
    }
    if (!text) throw new WorldExtractionError('empty', 'The model returned an empty reply.');
    try {
      return normalizeWorld(JSON.parse(text.startsWith('```') ? this.client.cleanJsonOutput(text) : text));
    } catch (e) {
      throw new WorldExtractionError('malformed', `The model returned broken JSON (${e instanceof Error ? e.message : e}).`);
    }
  }

  /** callStructured with retries for the failures a retry can fix. */
  private async callWithRetry(prompt: string, systemInstruction: string, temperature: number): Promise<ExtractedWorld> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.callStructured(prompt, systemInstruction, temperature);
      } catch (e) {
        const err = classifyExtractionError(e);
        const attempts = err.kind === 'transient' ? MAX_ATTEMPTS
          : err.kind === 'malformed' || err.kind === 'empty' ? 2
          : 1; // truncated, blocked, fatal: the same request fails the same way
        console.warn(`[WorldService] Request failed (${err.kind}, attempt ${attempt}/${attempts}): ${err.message}`);
        if (attempt >= attempts) throw err;
        if (err.kind === 'transient') await sleep(attempt * 3000);
      }
    }
  }

  /**
   * Extract one batch. A batch the model can't finish is halved and retried;
   * sections that don't come back get one request of their own. Whatever still
   * fails is returned in `missing`. Only a fatal error throws.
   */
  private async runBatch(
    batch: SeedSection[], wantTags: boolean, allKeys: ReadonlySet<string>,
    build: PromptBuilder, system: string, temperature: number, supplementProse: boolean, isFollowUp = false,
  ): Promise<BatchOutcome> {
    const again = (part: SeedSection[], tags: boolean, followUp: boolean) =>
      this.runBatch(part, tags, allKeys, build, system, temperature, supplementProse, followUp);

    let reply: ExtractedWorld;
    try {
      reply = await this.callWithRetry(build(batch, wantTags), system, temperature);
    } catch (e) {
      const err = classifyExtractionError(e);
      if (err.kind === 'fatal') throw err;
      // An outage fails small batches too, so only content problems are split.
      const halves = err.kind === 'transient' ? null : splitBatch(batch);
      if (!halves) return { world: emptyWorld(), missing: allMissing(batch, err.message), warnings: [] };
      const first = await again(halves[0], wantTags, isFollowUp);
      const second = await again(halves[1], false, isFollowUp);
      return joinOutcomes([first, second]);
    }

    if (!batch[0].labelled) {
      const text = batch.map(s => s.text).join('\n\n');
      const issues = supplementProse ? proseShortfall(text, reply) : [];
      if (issues.length === 0) return { world: reply, missing: [], warnings: [] };
      try {
        const extra = await this.callWithRetry(buildSupplementPrompt(text, reply, issues), system, temperature);
        return { world: mergeWorlds([reply, extra]), missing: [], warnings: [] };
      } catch (e) {
        const err = classifyExtractionError(e);
        if (err.kind === 'fatal') throw err;
        return {
          world: reply, missing: [],
          warnings: [`${proseLabel(batch[0])}: few entries were found and the follow-up check failed, so details may be missing. ${err.message}`],
        };
      }
    }

    const { world, missing } = reconcileBatch(batch, reply, allKeys);
    if (missing.length === 0) return { world, missing: [], warnings: [] };
    if (isFollowUp) {
      return { world, missing: allMissing(missing, 'The model left it out twice.'), warnings: [] };
    }
    console.log('[WorldService] Asking again for skipped sections:', missing.map(s => s.name));
    return joinOutcomes([
      { world, missing: [], warnings: [] },
      await again(missing, false, true),
    ]);
  }

  /** Run every batch of a document, a few at a time, and join them in order. */
  private async runAll(
    sections: SeedSection[], build: PromptBuilder, system: string, temperature: number,
    supplementProse: boolean, options: ExtractionOptions,
  ): Promise<BatchOutcome> {
    const batches = batchSections(sections);
    if (batches.length === 0) throw new WorldExtractionError('empty', 'There is no text to extract.');
    const allKeys = new Set(sections.filter(s => s.labelled).map(s => nameKey(s.name)));
    const outcomes: BatchOutcome[] = new Array(batches.length);
    let next = 0;
    let done = 0;
    let stopped = false;
    console.log(`[WorldService] ${sections.length} sections in ${batches.length} batches`);
    options.onProgress?.(0, batches.length);

    const worker = async () => {
      while (!stopped && next < batches.length) {
        const i = next++;
        try {
          outcomes[i] = await this.runBatch(batches[i], i === 0, allKeys, build, system, temperature, supplementProse);
        } catch (e) {
          stopped = true;
          throw e;
        }
        done++;
        if (!stopped) options.onProgress?.(done, batches.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, batches.length) }, worker));

    const joined = joinOutcomes(outcomes);
    if (countEntries(joined.world) === 0 && joined.missing.length > 0) {
      throw new WorldExtractionError('transient', joined.missing[0].reason);
    }
    joined.world.tags = joined.world.tags.slice(0, MAX_TAGS);
    const dupes = duplicateHeaders(sections);
    if (dupes.length > 0) {
      joined.warnings.push(`These headers appear more than once, and only the first copy was kept: ${dupes.join(', ')}.`);
    }
    if (joined.missing.length > 0 || joined.warnings.length > 0) {
      console.warn('[WorldService] Incomplete extraction:', { missing: joined.missing, warnings: joined.warnings });
    }
    return joined;
  }

  /* ──────────────────────────────────────────────────────────────────────────
   * Public API
   * ────────────────────────────────────────────────────────────────────────── */

  async decomposeWorld(description: string, options: ExtractionOptions = {}): Promise<WorldExtraction> {
    try {
      const { world, missing, warnings } = await this.runAll(
        splitSeed(description), buildBatchPrompt, SYSTEM_INSTRUCTION_DECOMPOSE, 0.4, true, options,
      );

      // v1.48: NPC Body blocks are read from the SOURCE by code, not trusted
      // to the extractor — see utils/worldSeedBodies.
      const { npcs: npcsWithBodies, attached } = attachNpcBodies(world.npcs, description);
      if (attached.length > 0) console.log(`[WorldService] Body blocks attached: ${attached.join(', ')}`);
      // v1.63: Voice sections likewise come from the SOURCE, so an extractor
      // that reworded or dropped one cannot change how an NPC talks.
      const { npcs, restored } = attachNpcVoices(npcsWithBodies, description);
      if (restored.length > 0) console.log(`[WorldService] Voice sections restored from source: ${restored.join(', ')}`);

      console.log('[WorldService] Final result:', {
        locations: world.locations.length,
        factions: world.factions.length,
        lore: world.lore.length,
        npcs: npcs.length,
        rules: world.rules.length,
        tags: world.tags.length,
        missing: missing.length,
      });
      return { ...world, npcs, report: { missing, warnings } };
    } catch (e) {
      console.error('[WorldService] decomposeWorld failed:', e);
      throw e;
    }
  }

  /**
   * Add text to a saved world. The model sees the new text plus only the saved
   * entries that text touches, returns only what changed, and code merges it.
   * expandWorld uses slightly higher temperature (0.5) since merging requires
   * more judgment.
   */
  async expandWorld(
    existingData: ExistingWorld, additionalDescription: string, options: ExtractionOptions = {},
  ): Promise<WorldExtraction> {
    try {
      const sections = splitSeed(additionalDescription);
      const shown = new Set<string>();
      const build: PromptBuilder = (batch, wantTags) => {
        const context = relevantExisting(batch, existingData);
        context.shown.forEach(id => shown.add(id));
        return buildExpandPrompt(batch, context, wantTags);
      };
      const outcome = await this.runAll(sections, build, SYSTEM_INSTRUCTION_EXPAND, 0.5, false, options);
      const { world, warnings } = mergeExpansion(existingData, outcome.world, sections, shown);

      // v1.48: new NPCs get their Body blocks from the added text; existing
      // NPCs keep the bodies (and appearance) they already had.
      const { npcs: withBodies } = attachNpcBodies(world.npcs, additionalDescription, existingData.npcs);
      // v1.63: and their Voice sections, from the added text or what they had.
      const { npcs } = attachNpcVoices(withBodies, additionalDescription, existingData.npcs);
      return {
        ...world, npcs,
        report: { missing: outcome.missing, warnings: [...outcome.warnings, ...warnings] },
      };
    } catch (e) {
      console.error('[WorldService] expandWorld failed:', e);
      throw e;
    }
  }
}
