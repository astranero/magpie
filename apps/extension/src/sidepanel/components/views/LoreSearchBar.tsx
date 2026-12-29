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
  results?: SearchHit[];
}

function queryLibraryContent(
  query: string,
  onDone: (hits: SearchHit[] | null) => void,
): void {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    onDone(null);
    return;
  }
  chrome.runtime.sendMessage({ action: 'SEARCH_LIBRARY', query }, (res: SearchLibraryResponse) => {
    if (chrome.runtime.lastError) {
      onDone(null); // previously missing -> "Searching..." stuck forever
      return;
    }
    onDone(Array.isArray(res?.results) ? res.results : []);
  });
}

export function useLibrarySearch(searchQuery: string): {
  searchHits: SearchHit[] | null;
  searching: boolean;
} {
  const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const searchTimer = useRef<number | null>(null);

  useEffect(() => {
    if (searchTimer.current) window.clearTimeout(searchTimer.current);
    const q = searchQuery.trim();
    if (q.length < 3) {
      setSearchHits(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    searchTimer.current = window.setTimeout(() => {
      queryLibraryContent(q, hits => {
        setSearching(false);
        if (hits !== null) setSearchHits(hits);
      });
    }, 350);
    return () => {
      if (searchTimer.current) window.clearTimeout(searchTimer.current);
    };
  }, [searchQuery]);

  return { searchHits, searching };
}

const SearchHitsList: React.FC<{
  searching: boolean;
  searchHits: SearchHit[] | null;
  onDocumentClick: (id: string, anchorId?: string) => void;
}> = ({ searching, searchHits, onDocumentClick }) => {
  const countSuffix = searchHits ? `(${searchHits.length})` : '';
  const heading = searching ? 'Searching contents…' : `Content matches ${countSuffix}`;
  const isEmpty = !searching && searchHits !== null && searchHits.length === 0;
  return (
    <div className="mt-2 space-y-1">
      <div className="text-[11px] font-medium text-muted-foreground">{heading}</div>
      {isEmpty && (
        <div className="text-[10px] font-mono text-muted-foreground">
          Nothing relevant in document contents — titles above still filter.
        </div>
      )}
      {!searching && (searchHits || []).map(hit => (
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
  onDocumentClick: (id: string, anchorId?: string) => void;
}> = ({ searchQuery, setSearchQuery, placeholder, searching, searchHits, onDocumentClick }) => (
  <div className="px-4 py-2 border-b border-border bg-card shrink-0">
    <div className="relative flex items-center">
      <Search size={13} className="absolute left-2.5 text-muted-foreground pointer-events-none" aria-hidden="true" />
      <input
        type="text"
        value={searchQuery}
        onChange={e => setSearchQuery(e.target.value)}
        placeholder={placeholder}
        className="w-full h-8 rounded-md border border-border bg-background pl-8 pr-7 text-xs font-mono placeholder:text-muted-foreground focus:outline-none focus:border-primary"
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
        onDocumentClick={onDocumentClick}
      />
    )}
  </div>
);
