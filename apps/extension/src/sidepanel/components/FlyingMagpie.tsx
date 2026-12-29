import React from 'react';

// ─────────────────────────────────────────────
// Vesper thinking indicator — luminous starlight pulse
// ─────────────────────────────────────────────
// Minimal compositor-only (transform + opacity) starlight animation that stays
// silky-smooth even under saturated streams or indexing, and rests cleanly
// under `prefers-reduced-motion: reduce`.

export const VesperPulse: React.FC<{ size?: number; className?: string }> = ({ size = 18, className }) => (
  <span
    className={`vesper-thinker inline-flex items-center justify-center shrink-0 ${className || ''}`}
    style={{ width: size, height: size }}
    aria-hidden="true"
  >
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none">
      <circle
        cx="12"
        cy="12"
        r="9"
        className="vesper-pulse-ring"
        strokeWidth="1.25"
      />
      <path
        className="vesper-pulse-star"
        d="M12 3 C12.5 8.6 15.4 11.5 21 12 C15.4 12.5 12.5 15.4 12 21 C11.5 15.4 8.6 12.5 3 12 C8.6 11.5 11.5 8.6 12 3 Z"
      />
      <circle className="vesper-pulse-core" cx="12" cy="12" r="1.4" />
    </svg>
  </span>
);

export const FlyingMagpie = VesperPulse;
