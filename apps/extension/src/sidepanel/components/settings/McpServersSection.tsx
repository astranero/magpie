import React, { useEffect, useRef, useState } from 'react';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import {
  McpServerConfig,
  McpConnection,
  getMcpServers,
  saveMcpServers,
  isAllowedMcpUrl,
} from '../../../lib/mcp-client';
import { Section } from '../Section';
import { extractErrorMessage } from './storage-helpers';

export function probeOneServer(
  srv: McpServerConfig,
  onHealth: (id: string, ok: boolean) => void,
  parentSignal?: AbortSignal,
): void {
  if (!srv.healthUrl || !srv.enabled || !isAllowedMcpUrl(srv.healthUrl)) return;
  if (parentSignal?.aborted) return;

  const reqController = new AbortController();
  const timeoutId = setTimeout(() => reqController.abort(), 3000);
  const onParentAbort = () => {
    clearTimeout(timeoutId);
    reqController.abort();
  };
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });

  fetch(srv.healthUrl, { method: 'GET', signal: reqController.signal })
    .then(
      (r) => {
        if (!parentSignal?.aborted) onHealth(srv.id, r.ok);
      },
      () => {
        if (!parentSignal?.aborted) onHealth(srv.id, false);
      },
    )
    .finally(() => {
      clearTimeout(timeoutId);
      parentSignal?.removeEventListener('abort', onParentAbort);
    });
}

function probeAllServers(
  servers: McpServerConfig[],
  signal: AbortSignal,
  onHealth: (id: string, ok: boolean) => void,
): void {
  for (const srv of servers) {
    probeOneServer(srv, onHealth, signal);
  }
}

function useMcpHealth(mcpServers: McpServerConfig[]) {
  const [mcpHealth, setMcpHealth] = useState<Record<string, boolean | undefined>>({});

  const updateHealth = (id: string, ok: boolean) => {
    setMcpHealth((prev) => ({ ...prev, [id]: ok }));
  };

  useEffect(() => {
    const controller = new AbortController();
    const recordHealth = (id: string, ok: boolean) => {
      if (!controller.signal.aborted) setMcpHealth((prev) => ({ ...prev, [id]: ok }));
    };
    const probe = () => probeAllServers(mcpServers, controller.signal, recordHealth);
    probe();
    const interval = setInterval(probe, 10000);
    return () => {
      controller.abort();
      clearInterval(interval);
    };
  }, [mcpServers]);

  return { mcpHealth, updateHealth };
}

const McpHealthBadge: React.FC<{ health: boolean | undefined }> = ({ health }) => {
  if (health === undefined) {
    return (
      <div className="text-[10px] font-mono flex items-center gap-1.5 mt-1.5 mb-1">
        <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground animate-pulse motion-reduce:animate-none" />
        <span className="text-muted-foreground">Checking…</span>
      </div>
    );
  }
  if (health) {
    return (
      <div className="text-[10px] font-mono flex items-center gap-1.5 mt-1.5 mb-1">
        <span className="relative flex h-1.5 w-1.5">
          <span className="animate-ping motion-reduce:animate-none absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
          <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-emerald-500"></span>
        </span>
        <span className="text-emerald-700 dark:text-emerald-400 font-semibold">Running</span>
      </div>
    );
  }
  return (
    <div className="text-[10px] font-mono flex items-center gap-1.5 mt-1.5 mb-1">
      <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse motion-reduce:animate-none" />
      <span className="text-amber-700 dark:text-amber-400 font-semibold">Not detected:</span>
    </div>
  );
};

const McpSetupHintLine: React.FC<{
  line: string;
  isCopied: boolean;
  onCopy: (line: string) => void;
}> = ({ line, isCopied, onCopy }) => {
  const stateClasses = isCopied
    ? 'opacity-100 text-emerald-700 dark:text-emerald-400 font-bold'
    : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 text-muted-foreground hover:text-primary';

  return (
    <div className="flex items-center gap-1 group">
      <code className="flex-1 text-[10px] font-mono text-foreground select-all">{line}</code>
      <button
        type="button"
        aria-label={isCopied ? 'Copied command' : 'Copy command'}
        className={`shrink-0 rounded text-[9px] transition-opacity duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${stateClasses}`}
        title={isCopied ? 'Copied!' : 'Copy'}
        onClick={() => onCopy(line)}
      >
        {isCopied ? '✓' : '📋'}
      </button>
    </div>
  );
};

const McpSetupHint: React.FC<{ setupHint: string }> = ({ setupHint }) => {
  const [copiedCommand, setCopiedCommand] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const markCopied = (line: string) => {
    if (!mountedRef.current) return;
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    setCopiedCommand(line);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedCommand(null);
    }, 2000);
  };

  const handleCopy = (line: string) => {
    navigator.clipboard?.writeText(line).then(() => markCopied(line)).catch(() => {});
  };

  return (
    <div className="rounded bg-muted/50 border border-border p-1.5 space-y-1">
      {setupHint.split('\n').map((line, i) => (
        <McpSetupHintLine
          key={i}
          line={line}
          isCopied={copiedCommand === line}
          onCopy={handleCopy}
        />
      ))}
    </div>
  );
};

const McpServerHeader: React.FC<{
  server: McpServerConfig;
  onToggle: () => void;
  onTest: () => void;
  onRemove: () => void;
}> = ({ server, onToggle, onTest, onRemove }) => {
  const trackClass = server.enabled ? 'bg-primary border-primary' : 'bg-muted border-border';
  const thumbClass = server.enabled ? 'right-0.5' : 'left-0.5';

  return (
    <div className="flex items-center gap-2">
      <div className="flex-1 min-w-0">
        <div className="text-xs font-bold font-mono truncate">{server.name}</div>
        <div className="text-[10px] text-muted-foreground font-mono truncate">{server.url}</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={server.enabled}
        aria-label={`Toggle ${server.name}`}
        title={server.enabled ? 'Enabled' : 'Disabled'}
        onClick={onToggle}
        className={`shrink-0 w-10 h-5 border rounded-full transition-colors relative focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 ${trackClass}`}
      >
        <span
          className={`absolute top-0.5 w-3 h-3 rounded-full bg-background transition-all ${thumbClass}`}
        />
      </button>
      <button
        type="button"
        className="shrink-0 rounded text-[10px] font-medium text-muted-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onTest}
      >
        Test
      </button>
      <button
        type="button"
        className="shrink-0 rounded text-[10px] font-medium text-muted-foreground hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onRemove}
      >
        Remove
      </button>
    </div>
  );
};

const McpTokenInput: React.FC<{
  serverName: string;
  savedToken: string | undefined;
  onSaveToken: (token: string | undefined) => void;
}> = ({ serverName, savedToken, onSaveToken }) => {
  const [tokenDraft, setTokenDraft] = useState<string | undefined>(undefined);

  const handleBlur = () => {
    if (tokenDraft === undefined) return;
    onSaveToken(tokenDraft.trim() || undefined);
    setTokenDraft(undefined);
  };

  return (
    <div className="space-y-1 pt-1.5">
      <input
        type="password"
        aria-label={`Bearer token for ${serverName}`}
        placeholder="Bearer token (optional)"
        value={tokenDraft !== undefined ? tokenDraft : savedToken || ''}
        onChange={(e) => setTokenDraft(e.target.value)}
        onBlur={handleBlur}
        className="w-full rounded border border-border bg-background px-2 py-1 text-[10px] font-mono placeholder:text-muted-foreground focus-visible:outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring"
      />
    </div>
  );
};

const McpServerCard: React.FC<{
  server: McpServerConfig;
  health: boolean | undefined;
  status: string | undefined;
  onToggle: () => void;
  onTest: () => void;
  onRemove: () => void;
  onSaveToken: (token: string | undefined) => void;
}> = ({ server, health, status, onToggle, onTest, onRemove, onSaveToken }) => {
  const showHealth = Boolean(server.healthUrl && server.enabled);
  const showSetupHint = Boolean(server.setupHint && (!server.healthUrl || health === false));

  return (
    <div className="rounded-md border border-border bg-background p-2 space-y-1.5">
      <McpServerHeader server={server} onToggle={onToggle} onTest={onTest} onRemove={onRemove} />
      {showHealth && <McpHealthBadge health={health} />}
      {showSetupHint && server.setupHint && <McpSetupHint setupHint={server.setupHint} />}
      <McpTokenInput
        serverName={server.name}
        savedToken={server.authToken}
        onSaveToken={onSaveToken}
      />
      {status && (
        <div className="text-[10px] font-mono text-muted-foreground break-all">{status}</div>
      )}
    </div>
  );
};

function createMcpServerConfig(rawName: string, rawUrl: string, rawToken: string): McpServerConfig | null {
  const url = rawUrl.trim();
  // Same policy the runtime enforces (https, or http only to loopback).
  if (!isAllowedMcpUrl(url)) return null;
  return {
    id: crypto.randomUUID?.() ?? String(Date.now()),
    name: rawName.trim() || new URL(url).host,
    url,
    enabled: true,
    authToken: rawToken.trim() || undefined,
  };
}

const AddMcpServerForm: React.FC<{ onAdd: (server: McpServerConfig) => void }> = ({ onAdd }) => {
  const [mcpName, setMcpName] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpToken, setMcpToken] = useState('');
  const [formError, setFormError] = useState('');

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const server = createMcpServerConfig(mcpName, mcpUrl, mcpToken);
    if (!server) {
      setFormError('URL must be https, or http only to localhost/127.0.0.1');
      return;
    }
    onAdd(server);
    setMcpName('');
    setMcpUrl('');
    setMcpToken('');
    setFormError('');
  };

  return (
    <form className="space-y-3" onSubmit={handleSubmit}>
      <div className="flex gap-2">
        <Input
          aria-label="MCP server name"
          value={mcpName}
          onChange={(e) => setMcpName(e.target.value)}
          placeholder="Name"
          className="rounded-lg w-1/3 text-xs"
        />
        <Input
          aria-label="MCP server URL"
          value={mcpUrl}
          onChange={(e) => setMcpUrl(e.target.value)}
          placeholder="http://localhost:3920/mcp"
          className="rounded-lg flex-1 text-xs"
        />
      </div>
      <Input
        type="password"
        aria-label="MCP server API key or bearer token"
        value={mcpToken}
        onChange={(e) => setMcpToken(e.target.value)}
        placeholder="API key / bearer token (optional)"
        className="rounded-lg text-xs"
      />
      {formError && <p className="text-[10px] text-destructive font-mono">{formError}</p>}
      <Button type="submit" variant="secondary" size="sm" className="rounded-lg font-medium text-xs">
        Add server
      </Button>
    </form>
  );
};

function formatToolsStatus(tools: Array<{ name: string }>): string {
  if (tools.length === 0) return '🟡 Connected, no tools';
  return `🟢 ${tools.length} tool(s): ${tools.slice(0, 4).map((t) => t.name).join(', ')}`;
}

function usePersistedMcpServers() {
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [persistError, setPersistError] = useState('');
  const lastPersistedRef = useRef<McpServerConfig[]>([]);
  const persistSeqRef = useRef(0);
  const lastSucceededSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    let alive = true;
    mountedRef.current = true;
    getMcpServers().then((loaded) => {
      if (!alive || persistSeqRef.current !== 0) return;
      lastPersistedRef.current = loaded;
      setMcpServers(loaded);
    });
    return () => {
      alive = false;
      mountedRef.current = false;
    };
  }, []);

  const persistMcp = async (list: McpServerConfig[]) => {
    const seq = ++persistSeqRef.current;
    setPersistError('');
    setMcpServers(list);
    try {
      await saveMcpServers(list);
      if (!mountedRef.current || seq < lastSucceededSeqRef.current) return;
      lastSucceededSeqRef.current = seq;
      lastPersistedRef.current = list;
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== persistSeqRef.current) return;
      setMcpServers(lastPersistedRef.current);
      setPersistError(`Failed to save MCP servers: ${extractErrorMessage(err, String(err))}`);
    }
  };

  return { mcpServers, persistError, persistMcp, mountedRef };
}

function toggleServerInList(list: McpServerConfig[], id: string): McpServerConfig[] {
  return list.map((x) => (x.id === id ? { ...x, enabled: !x.enabled } : x));
}

function setServerTokenInList(
  list: McpServerConfig[],
  id: string,
  authToken: string | undefined,
): McpServerConfig[] {
  return list.map((x) => (x.id === id ? { ...x, authToken } : x));
}

async function runServerConnectionTest(server: McpServerConfig): Promise<{ status: string; ok: boolean }> {
  try {
    const tools = await new McpConnection(server).listTools();
    return { status: formatToolsStatus(tools), ok: true };
  } catch (e: unknown) {
    return { status: `🔴 ${extractErrorMessage(e, String(e))}`, ok: false };
  }
}

export const McpServersSection: React.FC = () => {
  const { mcpServers, persistError, persistMcp, mountedRef } = usePersistedMcpServers();
  const [mcpStatus, setMcpStatus] = useState<Record<string, string>>({});
  const { mcpHealth, updateHealth } = useMcpHealth(mcpServers);

  const testMcpServer = async (server: McpServerConfig) => {
    setMcpStatus((prev) => ({ ...prev, [server.id]: 'Testing…' }));
    const result = await runServerConnectionTest(server);
    if (!mountedRef.current) return;
    setMcpStatus((prev) => ({ ...prev, [server.id]: result.status }));
    if (server.healthUrl) updateHealth(server.id, result.ok);
  };

  return (
    <Section
      id="mcp"
      title="MCP Servers"
      subtitle="Model Context Protocol HTTP servers."
      defaultOpen={false}
    >
      {mcpServers.map((server) => (
        <McpServerCard
          key={server.id}
          server={server}
          health={mcpHealth[server.id]}
          status={mcpStatus[server.id]}
          onToggle={() => void persistMcp(toggleServerInList(mcpServers, server.id))}
          onTest={() => void testMcpServer(server)}
          onRemove={() => void persistMcp(mcpServers.filter((x) => x.id !== server.id))}
          onSaveToken={(token) => void persistMcp(setServerTokenInList(mcpServers, server.id, token))}
        />
      ))}
      <AddMcpServerForm onAdd={(server) => void persistMcp([...mcpServers, server])} />
      {persistError && (
        <p role="alert" className="text-[10px] text-destructive font-mono">
          {persistError}
        </p>
      )}
      <p className="text-[10px] text-muted-foreground font-mono leading-normal">
        Supports HTTP endpoints only. Keys stay local.
      </p>
    </Section>
  );
};
