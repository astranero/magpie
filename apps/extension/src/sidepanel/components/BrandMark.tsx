import React from 'react';

// ─────────────────────────────────────────────
// Vesper brand mark — four-point evening star
// ─────────────────────────────────────────────
// Crisp geometric astroid star enclosed by a precision hairline ring.
// Follows currentColor / CSS variables cleanly across Obsidian Dark and Light.

interface MarkProps {
  size?: number;
  className?: string;
}

export const VesperMark: React.FC<MarkProps> = ({ size = 18, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    className={className}
    aria-hidden="true"
    focusable="false"
  >
    <circle
      cx="12"
      cy="12"
      r="9.25"
      className="stroke-current opacity-20"
      strokeWidth="1.25"
    />
    <path
      d="M12 2.5 C12.5 8.5 15.5 11.5 21.5 12 C15.5 12.5 12.5 15.5 12 21.5 C11.5 15.5 8.5 12.5 2.5 12 C8.5 11.5 11.5 8.5 12 2.5 Z"
      className="fill-current"
    />
    <circle cx="12" cy="12" r="1.4" fill="hsl(var(--background))" />
  </svg>
);

/**
 * Refined architectural emblem for empty states — understated precision
 * star inside a hairline aperture.
 */
export const VesperEmptyMark: React.FC<MarkProps> = ({ size = 48, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 48 48"
    fill="none"
    className={className}
    aria-hidden="true"
    focusable="false"
  >
    <rect
      x="2"
      y="2"
      width="44"
      height="44"
      rx="12"
      className="fill-card stroke-border"
      strokeWidth="1.25"
    />
    <circle
      cx="24"
      cy="24"
      r="14.5"
      className="stroke-primary/25"
      strokeWidth="1"
    />
    <path
      d="M24 9.5 C24.9 18.8 29.2 23.1 38.5 24 C29.2 24.9 24.9 29.2 24 38.5 C23.1 29.2 18.8 24.9 9.5 24 C18.8 23.1 23.1 18.8 24 9.5 Z"
      className="fill-primary"
    />
    <circle cx="24" cy="24" r="2.2" className="fill-card" />
  </svg>
);

// Backward-compatible aliases while callers transition
export const MagpieMark = VesperMark;
export const MagpieEmptyIllustration = VesperEmptyMark;
