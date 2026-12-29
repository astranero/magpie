import React from 'react';
import { crumb } from '../../lib/crash-log';

interface ErrorBoundaryProps {
  children: React.ReactNode;
  /** Compact fallback for small scopes (one chat message) vs the full-panel one. */
  compact?: boolean;
  /** Label shown in the fallback so the user knows what broke. */
  label?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
  copied?: boolean;
}

/**
 * A render error anywhere in React unmounts the whole tree — the user sees a
 * white panel with zero explanation. Boundaries convert that into a visible,
 * recoverable card: the app-level one keeps the panel alive, the per-message
 * one quarantines a single bad message (malformed markdown/KaTeX/etc.) so the
 * rest of the chat keeps rendering.
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, copied: false };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    const label = this.props.label || 'unknown';
    console.error('[ErrorBoundary:%s]', label, error, info.componentStack);
    // React SWALLOWS render errors — they never reach window.onerror, so
    // installCrashHandlers() never sees them and a "random" panel crash left no
    // evidence unless devtools happened to be open. Persist a breadcrumb so the
    // crash shows up in Settings → Copy crash log with the frame that threw.
    try {
      const frame = (info.componentStack || '')
        .split('\n')
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(' < ');
      crumb('sidepanel', 'render-error', {
        boundary: label,
        error: `${error.name}: ${error.message}`,
        at: frame,
      });
    } catch { /* breadcrumbing must never itself throw */ }
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    if (this.props.compact) {
      return (
        <div className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          This {this.props.label || 'message'} failed to render ({error.message}).
          <button
            type="button"
            className="ml-2 underline underline-offset-2"
            onClick={() => this.setState({ error: null })}
          >
            Retry
          </button>
        </div>
      );
    }

    return (
      <div className="h-screen w-full flex flex-col items-center justify-center gap-3 bg-background text-foreground p-6 text-center">
        <div className="font-display text-lg">Something broke while rendering.</div>
        <div className="text-xs text-muted-foreground max-w-[300px] break-words">
          {error.message}
        </div>
        <div className="flex flex-wrap justify-center gap-2">
          <button
            type="button"
            className="rounded-lg bg-primary text-primary-foreground text-xs font-semibold px-3 py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => this.setState({ error: null, copied: false })}
          >
            Try again
          </button>
          <button
            type="button"
            className="rounded-lg border border-border text-xs font-medium px-3 py-1.5 text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => window.location.reload()}
          >
            Reload panel
          </button>
          <button
            type="button"
            className="rounded-lg border border-border text-xs font-medium px-3 py-1.5 text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => {
              const details = `${error.name}: ${error.message}\n${error.stack || ''}`;
              navigator.clipboard?.writeText(details).then(() => {
                this.setState({ copied: true });
                setTimeout(() => this.setState({ copied: false }), 2000);
              }).catch(() => {});
            }}
          >
            {this.state.copied ? 'Copied details' : 'Copy error'}
          </button>
        </div>
        <div className="text-[11px] text-muted-foreground">
          Your documents and chats are safe — this is only a display error.
        </div>
      </div>
    );
  }
}
