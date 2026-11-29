import { z } from 'zod';
import { Uuid } from './schemas';

// P11a (docs/p11-plan.md §1): global search across tasks and CRM records, within the caller's rights.

export const SEARCH_TYPES = ['task', 'contact', 'account', 'lead', 'opportunity', 'case'] as const;
export const SearchType = z.enum(SEARCH_TYPES);

export const SearchQuery = z
  .object({
    q: z.string().trim().min(2).max(200),
    /** Comma-separated subset of the types (default: all the caller may read). */
    types: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(20).default(8),
  })
  .strict();

/** Text in pieces; `match` marks what the query hit (the client renders it, no HTML travels). */
export const Highlight = z.array(z.object({ text: z.string(), match: z.boolean() }));

export const SearchResponse = z
  .object({
    q: z.string(),
    /** Types searched (readable and enabled). */
    types: z.array(SearchType),
    data: z.array(z.object({
      type: SearchType,
      id: Uuid,
      title: Highlight,
      snippet: Highlight.nullable(),
      segment: z.enum(['b2b', 'b2c', 'both']).nullable(),
      /** Found through an e-mail address or phone number rather than text. */
      via: z.enum(['text', 'fuzzy', 'contact_point']),
      score: z.number(),
    })),
  })
  .openapi('SearchResponse');
