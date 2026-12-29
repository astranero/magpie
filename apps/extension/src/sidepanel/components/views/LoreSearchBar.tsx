import React, { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';

export interface SearchHit {
  id: string;
  title: string;
  snippet: string;
  anchorId: string;
  capturedAt: string;
}

interface SearchLibraryResponse {
  success?: boolean;
  results?: SearchHit[];
  error?: string;
}

function queryLibraryContent(
  query: string,
  onDone: (hits: SearchHit[] | null) => void,
): void {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    onDone(null);
    return;
  }
  try {
    chrome.runtime.sendMessage({ action: 'SEARCH_LIBRARY', query }, (res: SearchLibraryResponse) => {
      if (chrome.runtime.lastError || !res || res.success === false) {
        onDone(null);
        return;
      }
      onDone(Array.isArray(res.results) ? res.results : []);
    });
  } catch {
    onDone(null);
  }
}

export function useLibrarySearch(searchQuery: string): {
  searchHits: SearchHit[] | null;
  searching: boolean;
  searchError: boolean;
} {
  const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const searchTimer = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (searchTimer.current) window.clearTimeout(searchTimer.current);
    const q = searchQuery.trim();
    if (q.length < 3) {
      setSearchHits(null);
      setSearchError(false);
      setSearching(false);
      return () => {
        cancelled = true;
      };
    }
    setSearchHits(null);
    setSearchError(false);
    setSearching(true);
    searchTimer.current = window.setTimeout(() => {
      queryLibraryContent(q, hits => {
        if (cancelled) return;
        setSearching(false);
        if (hits === null) {
          setSearchHits([]);
          setSearchError(true);
        } else {
          setSearchHits(hits);
          setSearchError(false);
        }
      });
    }, 350);
    return () => {
      cancelled = true;
      if (searchTimer.current) window.clearTimeout(searchTimer.current);
    };
  }, [searchQuery]);

  return { searchHits, searching, searchError };
}

function formatSearchHeading(isLoading: boolean, searchError: boolean, hitCount: number): string {
  if (searchError) return 'Content search unavailable';
  if (isLoading) return 'Searching contents…';
  return `Content matches (${hitCount})`;
}

const SearchHitsList: React.FC<{
  searching: boolean;
  searchHits: SearchHit[] | null;
  searchError?: boolean;
  onDocumentClick: (id: string, anchorId?: string) => void;
}> = ({ searching, searchHits, searchError = false, onDocumentClick }) => {
  const isLoading = searching || (!searchError && searchHits === null);
  const hits = searchHits || [];
  const heading = formatSearchHeading(isLoading, searchError, hits.length);
  const isEmpty = !isLoading && !searchError && hits.length === 0;
  return (
    <div className="mt-2 space-y-1">
      <div className="text-[11px] font-medium text-muted-foreground">{heading}</div>
      {searchError && (
        <div className="text-[10px] font-mono text-muted-foreground" role="status">
          Could not search document contents — titles above still filter.
        </div>
      )}
      {isEmpty && (
        <div className="text-[10px] font-mono text-muted-foreground">
          Nothing relevant in document contents — titles above still filter.
        </div>
      )}
      {!isLoading && !searchError && hits.map(hit => (
        <button
          key={hit.id}
          type="button"
          onClick={() => onDocumentClick(hit.id, hit.anchorId)}
          className="w-full text-left rounded-md border border-border bg-background hover:border-primary/50 transition-colors p-2"
          title="Open at the matching passage"
        >
          <div className="text-xs font-mono font-bold truncate">{hit.title}</div>
          <div className="text-[10px] text-muted-foreground leading-snug line-clamp-2">…{hit.snippet}…</div>
        </button>
      ))}
    </div>
  );
};

export const LoreSearchBar: React.FC<{
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  placeholder: string;
  searching: boolean;
  searchHits: SearchHit[] | null;
  searchError?: boolean;
  onDocumentClick: (id: string, anchorId?: string) => void;
}> = ({ searchQuery, setSearchQuery, placeholder, searching, searchHits, searchError, onDocumentClick }) => (
  <div className="px-3 py-1.5 border-b border-border/60 bg-transparent shrink-0">
    <div className="relative flex items-center">
      <Search size={13} className="absolute left-2.5 text-muted-foreground/80 pointer-events-none" aria-hidden="true" />
      <input
        type="text"
        value={searchQuery}
        onChange={e => setSearchQuery(e.target.value)}
        placeholder={placeholder}
        className="w-full h-8 rounded-lg border border-border/75 bg-card/80 pl-8 pr-7 text-xs placeholder:text-muted-foreground/75 focus:outline-none focus:border-primary/60 focus:ring-2 focus:ring-primary/15 transition-all"
        aria-label="Search library"
      />
      {searchQuery && (
        <button
          type="button"
          onClick={() => setSearchQuery('')}
          className="absolute right-2 text-muted-foreground hover:text-foreground"
          aria-label="Clear search"
        >
          <X size={13} />
        </button>
      )}
    </div>
    {searchQuery.trim().length >= 3 && (
      <SearchHitsList
        searching={searching}
        searchHits={searchHits}
        searchError={searchError}
        onDocumentClick={onDocumentClick}
      />
    )}
  </div>
);
