import React, { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  McpServerConfig,
  McpConnection,
  getMcpServers,
  saveMcpServers,
  isAllowedMcpUrl,
} from '../../../lib/mcp-client';
import { Section } from '../Section';
import { extractErrorMessage } from './storage-helpers';

function probeOneServer(
  srv: McpServerConfig,
  onHealth: (id: string, ok: boolean) => void,
): void {
  if (!srv.healthUrl || !srv.enabled || !isAllowedMcpUrl(srv.healthUrl)) return;
  fetch(srv.healthUrl, { method: 'GET', signal: AbortSignal.timeout(3000) })
    .then((r) => onHealth(srv.id, r.ok))
    .catch(() => onHealth(srv.id, false));
}

function useMcpHealth(mcpServers: McpServerConfig[]) {
  const [mcpHealth, setMcpHealth] = useState<Record<string, boolean | undefined>>({});

  const updateHealth = (id: string, ok: boolean) => {
    setMcpHealth((prev) => ({ ...prev, [id]: ok }));
  };

  useEffect(() => {
    const probe = () => {
      for (const srv of mcpServers) {
        probeOneServer(srv, (id, ok) => setMcpHealth((prev) => ({ ...prev, [id]: ok })));
      }
    };
    probe();
    const interval = setInterval(probe, 10000);
    return () => clearInterval(interval);
  }, [mcpServers]);

  return { mcpHealth, updateHealth };
}

const McpHealthBadge: React.FC<{ health: boolean | undefined }> = ({ health }) => {
  if (health === undefined) {
    return (
      <div className="text-[10px] font-mono flex items-center gap-1.5 mt-1.5 mb-1">
        <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground animate-pulse" />
        <span className="text-muted-foreground">Checking…</span>
      </div>
    );
  }
  if (health) {
    return (
      <div className="text-[10px] font-mono flex items-center gap-1.5 mt-1.5 mb-1">
        <span className="relative flex h-1.5 w-1.5">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
          <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-emerald-500"></span>
        </span>
        <span className="text-emerald-500 font-semibold">Running</span>
      </div>
    );
  }
  return (
    <div className="text-[10px] font-mono flex items-center gap-1.5 mt-1.5 mb-1">
      <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
      <span className="text-amber-500 font-semibold">Not detected:</span>
    </div>
  );
};

const McpSetupHint: React.FC<{ setupHint: string }> = ({ setupHint }) => {
  const [copiedCommand, setCopiedCommand] = useState<string | null>(null);

  const handleCopy = (line: string) => {
    navigator.clipboard
      .writeText(line)
      .then(() => {
        setCopiedCommand(line);
        setTimeout(() => setCopiedCommand(null), 2000);
      })
      .catch(() => {});
  };

  return (
    <div className="rounded bg-muted/50 border border-border p-1.5 space-y-1">
      {setupHint.split('\n').map((line, i) => {
        const isCopied = copiedCommand === line;
        return (
          <div key={i} className="flex items-center gap-1 group">
            <code className="flex-1 text-[10px] font-mono text-foreground select-all">{line}</code>
            <button
              type="button"
              className={`shrink-0 text-[9px] transition-opacity duration-150 ${
                isCopied
                  ? 'opacity-100 text-green-500 font-bold'
                  : 'opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-primary'
              }`}
              title={isCopied ? 'Copied!' : 'Copy'}
              onClick={() => handleCopy(line)}
            >
              {isCopied ? '✓' : '📋'}
            </button>
          </div>
        );
      })}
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
        title={server.enabled ? 'Enabled' : 'Disabled'}
        onClick={onToggle}
        className={`shrink-0 w-10 h-5 border rounded-full transition-colors relative ${trackClass}`}
      >
        <span
          className={`absolute top-0.5 w-3 h-3 rounded-full bg-background transition-all ${thumbClass}`}
        />
      </button>
      <button
        type="button"
        className="shrink-0 text-[10px] font-medium text-muted-foreground hover:text-primary"
        onClick={onTest}
      >
        Test
      </button>
      <button
        type="button"
        className="shrink-0 text-[10px] font-medium text-muted-foreground hover:text-destructive"
        onClick={onRemove}
      >
        Remove
      </button>
    </div>
  );
};

const McpTokenInput: React.FC<{
  savedToken: string | undefined;
  onSaveToken: (token: string | undefined) => void;
}> = ({ savedToken, onSaveToken }) => {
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
        placeholder="Bearer token (optional)"
        value={tokenDraft !== undefined ? tokenDraft : savedToken || ''}
        onChange={(e) => setTokenDraft(e.target.value)}
        onBlur={handleBlur}
        className="w-full rounded border border-border bg-background px-2 py-1 text-[10px] font-mono placeholder:text-muted-foreground focus:outline-none focus:border-primary"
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
      <McpTokenInput savedToken={server.authToken} onSaveToken={onSaveToken} />
      {status && (
        <div className="text-[10px] font-mono text-muted-foreground break-all">{status}</div>
      )}
    </div>
  );
};

const AddMcpServerForm: React.FC<{ onAdd: (server: McpServerConfig) => void }> = ({ onAdd }) => {
  const [mcpName, setMcpName] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpToken, setMcpToken] = useState('');
  const [formError, setFormError] = useState('');

  const handleAdd = () => {
    const url = mcpUrl.trim();
    // Same policy the runtime enforces (https, or http only to loopback).
    if (!isAllowedMcpUrl(url)) {
      setFormError('URL must be https, or http only to localhost/127.0.0.1');
      return;
    }
    onAdd({
      id: crypto.randomUUID?.() ?? String(Date.now()),
      name: mcpName.trim() || new URL(url).host,
      url,
      enabled: true,
      authToken: mcpToken.trim() || undefined,
    });
    setMcpName('');
    setMcpUrl('');
    setMcpToken('');
    setFormError('');
  };

  return (
    <>
      <div className="flex gap-2">
        <Input
          value={mcpName}
          onChange={(e) => setMcpName(e.target.value)}
          placeholder="Name"
          className="rounded-lg w-1/3 text-xs"
        />
        <Input
          value={mcpUrl}
          onChange={(e) => setMcpUrl(e.target.value)}
          placeholder="http://localhost:3920/mcp"
          className="rounded-lg flex-1 text-xs"
        />
      </div>
      <Input
        type="password"
        value={mcpToken}
        onChange={(e) => setMcpToken(e.target.value)}
        placeholder="API key / bearer token (optional)"
        className="rounded-lg text-xs"
      />
      {formError && <p className="text-[10px] text-destructive font-mono">{formError}</p>}
      <Button variant="secondary" size="sm" onClick={handleAdd} className="rounded-lg font-medium text-xs">
        Add server
      </Button>
    </>
  );
};

function formatToolsStatus(tools: Array<{ name: string }>): string {
  if (tools.length === 0) return '🟡 Connected, no tools';
  return `🟢 ${tools.length} tool(s): ${tools.slice(0, 4).map((t) => t.name).join(', ')}`;
}

export const McpServersSection: React.FC = () => {
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [mcpStatus, setMcpStatus] = useState<Record<string, string>>({});
  const { mcpHealth, updateHealth } = useMcpHealth(mcpServers);

  useEffect(() => {
    getMcpServers().then(setMcpServers);
  }, []);

  const persistMcp = (list: McpServerConfig[]) => {
    setMcpServers(list);
    saveMcpServers(list).catch(() => {});
  };

  const testMcpServer = async (server: McpServerConfig) => {
    setMcpStatus((prev) => ({ ...prev, [server.id]: 'Testing…' }));
    try {
      const tools = await new McpConnection(server).listTools();
      setMcpStatus((prev) => ({ ...prev, [server.id]: formatToolsStatus(tools) }));
      if (server.healthUrl) updateHealth(server.id, true);
    } catch (e: unknown) {
      setMcpStatus((prev) => ({ ...prev, [server.id]: `🔴 ${extractErrorMessage(e, String(e))}` }));
      if (server.healthUrl) updateHealth(server.id, false);
    }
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
          onToggle={() =>
            persistMcp(mcpServers.map((x) => (x.id === server.id ? { ...x, enabled: !x.enabled } : x)))
          }
          onTest={() => testMcpServer(server)}
          onRemove={() => persistMcp(mcpServers.filter((x) => x.id !== server.id))}
          onSaveToken={(authToken) =>
            persistMcp(mcpServers.map((x) => (x.id === server.id ? { ...x, authToken } : x)))
          }
        />
      ))}
      <AddMcpServerForm onAdd={(server) => persistMcp([...mcpServers, server])} />
      <p className="text-[10px] text-muted-foreground font-mono leading-normal">
        Supports HTTP endpoints only. Keys stay local.
      </p>
    </Section>
  );
};
