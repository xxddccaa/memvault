export interface SkeletonProps {
  className?: string;
}

export function Skeleton({ className = '' }: SkeletonProps) {
  return <div className={`mv-skeleton rounded-sm ${className}`} aria-hidden="true" />;
}

export function MemoryListSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="flex flex-col" role="status" aria-label="正在加载记忆列表">
      {Array.from({ length: rows }).map((_, idx) => (
        <div key={idx} className="border-b border-border px-4 py-3">
          <div className="mb-2 flex items-center gap-2">
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-4 w-10" />
            <Skeleton className="ml-auto h-3 w-12" />
          </div>
          <Skeleton className="mb-2 h-4 w-4/5" />
          <div className="flex items-center gap-2">
            <Skeleton className="h-3 w-12" />
            <Skeleton className="h-3 w-14" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function MemoryDetailSkeleton() {
  return (
    <div className="flex flex-col gap-4 p-6" role="status" aria-label="正在加载记忆详情">
      <div className="flex items-center gap-2">
        <Skeleton className="h-5 w-20" />
        <Skeleton className="h-5 w-14" />
      </div>
      <Skeleton className="h-7 w-2/3" />
      <div className="border-t border-border pt-4">
        <Skeleton className="mb-2 h-4 w-full" />
        <Skeleton className="mb-2 h-4 w-11/12" />
        <Skeleton className="mb-2 h-4 w-5/6" />
        <Skeleton className="h-24 w-full rounded-md" />
      </div>
    </div>
  );
}

export function TableSkeleton({ rows = 5, cols = 6 }: { rows?: number; cols?: number }) {
  return (
    <div className="flex flex-col gap-2 p-4" role="status" aria-label="正在加载数据">
      {Array.from({ length: rows }).map((_, r) => (
        <div
          key={r}
          className="grid gap-3 border-b border-border py-2"
          style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
        >
          {Array.from({ length: cols }).map((__, c) => (
            <Skeleton key={c} className="h-4 w-full" />
          ))}
        </div>
      ))}
    </div>
  );
}
