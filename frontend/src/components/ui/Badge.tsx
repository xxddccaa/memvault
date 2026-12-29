import type { HTMLAttributes, ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'accent' | 'warning' | 'danger' | 'success';

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  mono?: boolean;
  shrink?: boolean;
  children: ReactNode;
}

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: 'bg-muted text-fg-secondary border-border',
  accent: 'bg-accent-subtle text-accent border-accent-border',
  warning: 'bg-warning-subtle text-warning border-warning-border',
  danger: 'bg-danger-subtle text-danger border-danger-border',
  success: 'bg-success-subtle text-success border-success-border',
};

export function Badge({
  tone = 'neutral',
  mono = false,
  shrink = false,
  className = '',
  children,
  ...rest
}: BadgeProps) {
  return (
    <span
      className={`inline-flex ${shrink ? 'min-w-0 shrink' : 'shrink-0'} items-center gap-1 rounded-sm border px-2 py-0.5 text-[11px] leading-4 font-medium whitespace-nowrap ${mono ? 'font-mono tabular-nums' : ''} ${TONE_CLASSES[tone]} ${className}`}
      {...rest}
    >
      {children}
    </span>
  );
}
