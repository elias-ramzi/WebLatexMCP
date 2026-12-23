import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import type { AppContext } from '../context.js';
import type { ArxivHit } from '../services/arxiv.js';
import { errorResult } from '../lib/errors.js';

const inputSchema = {
  query: z
    .string()
    .min(1)
    .describe(
      'Paper title words / author surnames (e.g. "Attention Is All You Need Vaswani"), or an ' +
        'arXiv id / URL (e.g. "1706.03762", "arXiv:1706.03762v7", "https://arxiv.org/abs/1706.03762").',
    ),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(30)
    .optional()
    .describe('Max preprints to return (default 5). Ignored for an exact arXiv id lookup.'),
};

export const arxivHitSchema = z.object({
  arxivId: z.string(),
  version: z.number().optional(),
  title: z.string(),
  authors: z.array(z.string()),
  year: z.number().optional(),
  published: z.string().optional(),
  updated: z.string().optional(),
  primaryCategory: z.string().optional(),
  journalRef: z.string().optional(),
  comment: z.string().optional(),
  doi: z.string().optional(),
  url: z.string(),
});

const outputSchema = {
  query: z.string(),
  count: z.number(),
  results: z.array(arxivHitSchema),
};

function renderArxivHit(hit: ArxivHit): string {
  const idLabel = hit.version !== undefined ? `${hit.arxivId}v${hit.version}` : hit.arxivId;
  const authors = hit.authors.length > 0 ? hit.authors.join(', ') : 'unknown authors';
  const meta = [
    hit.published ?? (hit.year !== undefined ? String(hit.year) : undefined),
    hit.primaryCategory,
  ]
    .filter(Boolean)
    .join(' · ');
  const lines = [
    `• ${hit.title}`,
    `  ${authors}`,
    `  arXiv:${idLabel}${meta ? ` (${meta})` : ''} — ${hit.url}`,
  ];
  if (hit.journalRef) lines.push(`  journal_ref: ${hit.journalRef}`);
  if (hit.comment) lines.push(`  comment: ${hit.comment}`);
  if (hit.doi) lines.push(`  doi: ${hit.doi}`);
  return lines.join('\n');
}

export function registerSearchArxiv(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    'search_arxiv',
    {
      title: 'Search arXiv for preprint author lists',
      description:
        'Look a paper UP directly on arXiv (export.arxiv.org) by title/keywords or arXiv id to ' +
        'retrieve its complete author list, submission date, comments, and any journal_ref or DOI ' +
        'the authors recorded. Use this as a separate author-verification stream alongside ' +
        'search_references (Crossref / OpenAlex), which is better for checking published ' +
        'conference/journal venues and DOIs. Read-only: it does NOT search the project, does NOT ' +
        'return BibTeX, and does NOT return a record key for add_citation (use search_references + ' +
        'add_citation to append canonical BibTeX). arXiv asks clients to rate-limit — call one ' +
        'paper at a time, leaving a pause between calls.',
      inputSchema,
      outputSchema,
    },
    async ({ query, maxResults }) => {
      try {
        const results = await ctx.arxiv.search(query, { maxResults });
        const header = results.length
          ? `${results.length} arXiv result(s) for "${query}":`
          : `No arXiv results for "${query}".`;
        const body = results.length ? `\n\n${results.map(renderArxivHit).join('\n\n')}` : '';
        return {
          content: [{ type: 'text', text: `${header}${body}` }],
          structuredContent: {
            query,
            count: results.length,
            results,
          },
        };
      } catch (err) {
        return errorResult(err, ctx.credentials.allSecrets());
      }
    },
  );
}
