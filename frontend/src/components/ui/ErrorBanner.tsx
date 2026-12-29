import { AlertCircle, RotateCw } from 'lucide-react';
import { Button } from './Button';

export interface ErrorBannerProps {
  message: string;
  onRetry?: () => void;
  className?: string;
}

export function ErrorBanner({ message, onRetry, className = '' }: ErrorBannerProps) {
  return (
    <div
      role="alert"
      className={`flex items-start justify-between gap-3 rounded-lg border border-danger-border bg-danger-subtle px-3 py-2 text-xs text-danger ${className}`}
    >
      <div className="flex min-w-0 items-start gap-2">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words leading-5">{message}</span>
      </div>
      {onRetry ? (
        <Button
          variant="secondary"
          size="sm"
          onClick={onRetry}
          leftIcon={<RotateCw className="h-3 w-3" aria-hidden="true" />}
        >
          重试
        </Button>
      ) : null}
    </div>
  );
}
