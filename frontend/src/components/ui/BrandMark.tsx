export type BrandMarkVariant = 'tile' | 'glyph';

export interface BrandMarkProps {
  className?: string;
  variant?: BrandMarkVariant;
}

const VAULT_FRAME_PATH =
  'M15 25H10A3 3 0 0 1 7 22V10A3 3 0 0 1 10 7H22A3 3 0 0 1 25 10V14';
const VAULT_ANCHOR_POINTS = '22.5,18.9 26.1,22.5 22.5,26.1 18.9,22.5';

export function BrandMark({ className = 'h-5 w-5', variant = 'tile' }: BrandMarkProps) {
  const isTile = variant === 'tile';

  return (
    <svg
      viewBox={isTile ? '0 0 32 32' : '4 4 24 24'}
      fill="none"
      data-variant={variant}
      aria-hidden="true"
      className={
        isTile
          ? `shrink-0 rounded-[22%] bg-accent text-accent-fg ${className}`
          : `shrink-0 ${className}`
      }
    >
      <path
        d={VAULT_FRAME_PATH}
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M11 13H21"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      <path
        d="M11 19H15.5"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      <polygon points={VAULT_ANCHOR_POINTS} fill="currentColor" />
    </svg>
  );
}
