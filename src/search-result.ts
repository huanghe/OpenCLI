/** Search completion information carried alongside an adapter's result rows. */
export interface SearchResultMetadata {
  status: 'complete' | 'partial';
  stopReason: string;
  requested: number;
  returned: number;
}

const searchResultMetadata = Symbol.for('opencli.searchResultMetadata');

export function withSearchResultMetadata<T>(
  rows: T[],
  requested: number,
  stopReason: string,
  status: SearchResultMetadata['status'],
): T[] {
  const metadata: SearchResultMetadata = { status, stopReason, requested, returned: rows.length };
  Object.defineProperty(rows, searchResultMetadata, { value: metadata });
  return rows;
}

export function getSearchResultMetadata(data: unknown): SearchResultMetadata | undefined {
  return Array.isArray(data) ? (data as SearchRows)[searchResultMetadata] : undefined;
}

type SearchRows = unknown[] & { [searchResultMetadata]?: SearchResultMetadata };
