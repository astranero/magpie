// Brand constants for Vesper (with legacy Magpie identifiers for safe migration)

export const BRAND = {
  // App identity
  name: 'Vesper',
  slug: 'vesper',
  tagline: 'Your research companion',
  description:
    'Vesper turns your browser into a local-first research workspace — capture pages and PDFs, search everything locally, and get cited answers.',

  // Knowledge store surface name
  loreName: 'Sources',
  loreSlug: 'sources',

  // Fully-qualified defaults
  driveFolderDefault: 'Vesper',
  legacyDriveFolderDefault: 'Magpie',
  toolbarTitle: 'Vesper',
  htmlTitle: 'Vesper',
  offscreenTitle: 'Vesper Offscreen Parser',

  // Storage namespace (used as prefix for all storage keys)
  storagePrefix: 'vesper',
  legacyStoragePrefix: 'magpie',
  dbNameMain: 'VesperDB',
  legacyDbNameMain: 'MagpieDB',
  dbNameResearchCache: 'VesperResearchCacheDB',
  legacyDbNameResearchCache: 'MagpieResearchCacheDB',
  documentTag: 'vesper',

  // Internal image URI scheme (vesper-img:// written; magpie-img:// also read for existing docs)
  imageScheme: 'vesper-img://',
  legacyImageScheme: 'magpie-img://',

  // MCP client identifier
  mcpClientName: 'vesper',
  mcpClientVersion: '2.0.0',

  // MIME boundary
  mimeBoundaryTag: '----VESPER_BOUNDARY',

  // LLM self-reference (used in system prompts)
  llmSelfName: 'Vesper',
} as const;

// Helper: build a namespaced storage key
export const brandKey = (name: string): string => `${BRAND.storagePrefix}-${name}`;

// Helper: build a legacy storage key for backward-compatible migration reads
export const legacyBrandKey = (name: string): string => `${BRAND.legacyStoragePrefix}-${name}`;
