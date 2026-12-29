import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-subtle';
export type ButtonSize = 'sm' | 'md' | 'icon';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  leftIcon?: ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'bg-accent text-accent-fg border border-transparent hover:bg-accent-hover paper-control disabled:opacity-50',
  secondary:
    'bg-surface text-fg border border-border-control hover:bg-surface-hover paper-control disabled:opacity-50',
  ghost:
    'bg-transparent text-fg-secondary border border-transparent hover:bg-surface-hover hover:text-fg disabled:opacity-45',
  danger:
    'bg-danger text-danger-fg border border-transparent hover:bg-danger-hover paper-control disabled:opacity-50',
  'danger-subtle':
    'bg-danger-subtle text-danger border border-danger-border hover:bg-danger hover:text-danger-fg disabled:opacity-50',
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: 'h-7 px-2 text-xs gap-1 rounded-sm',
  md: 'h-8 px-3 text-xs gap-2 rounded-md',
  icon: 'h-8 w-8 p-0 rounded-md',
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'secondary',
    size = 'md',
    loading = false,
    leftIcon,
    disabled,
    className = '',
    children,
    type = 'button',
    ...rest
  },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      className={`mv-btn mv-touch-target inline-flex shrink-0 items-center justify-center font-medium whitespace-nowrap select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`}
      {...rest}
    >
      {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : leftIcon}
      {children}
    </button>
  );
});
