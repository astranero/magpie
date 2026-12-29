import React, { useId } from 'react';

interface ToggleSwitchRowProps {
  label: React.ReactNode;
  description: React.ReactNode;
  checked: boolean;
  title: string;
  align?: 'center' | 'start';
  onToggle: () => void;
}

export const ToggleSwitchRow: React.FC<ToggleSwitchRowProps> = ({
  label,
  description,
  checked,
  title,
  align = 'center',
  onToggle,
}) => {
  const id = useId();
  const labelId = `${id}-label`;
  const descId = `${id}-desc`;
  const alignClass = align === 'start' ? 'items-start' : 'items-center';
  const trackClass = checked ? 'bg-primary' : 'bg-border';
  const thumbClass = checked ? 'translate-x-[18px]' : 'translate-x-0.5';

  return (
    <div className={`flex ${alignClass} justify-between gap-3`}>
      <div className="min-w-0">
        <span id={labelId} className="text-xs font-medium">
          {label}
        </span>
        <p
          id={descId}
          className="text-[10px] text-muted-foreground font-mono mt-0.5 leading-normal"
        >
          {description}
        </p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={descId}
        onClick={onToggle}
        className={`shrink-0 relative inline-flex h-5 w-9 items-center rounded-full transition-colors duration-200 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${trackClass}`}
        title={title}
      >
        <span
          aria-hidden="true"
          className={`pointer-events-none block h-4 w-4 rounded-full bg-background shadow-sm transition-transform duration-200 motion-reduce:transition-none ${thumbClass}`}
        />
      </button>
    </div>
  );
};
