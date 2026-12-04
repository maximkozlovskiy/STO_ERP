import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '@/lib/utils';

/* ── Card ── */
function Card({ className, children, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('rounded-lg border border-border bg-surface', 'shadow-xs', className)}
      {...props}
    >
      {children}
    </div>
  );
}

function CardHeader({ className, children, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('flex flex-col gap-1 px-5 pt-5 pb-4 border-b border-border', className)}
      {...props}
    >
      {children}
    </div>
  );
}

function CardTitle({ className, children, ...props }: HTMLAttributes<HTMLHeadingElement>) {
  return (
    <h3
      className={cn(
        'text-[15px] font-semibold text-foreground leading-tight tracking-[-0.01em]',
        className,
      )}
      {...props}
    >
      {children}
    </h3>
  );
}

function CardDescription({ className, children, ...props }: HTMLAttributes<HTMLParagraphElement>) {
  return (
    <p className={cn('text-[13px] text-muted-foreground', className)} {...props}>
      {children}
    </p>
  );
}

function CardContent({ className, children, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn('px-5 py-4', className)} {...props}>
      {children}
    </div>
  );
}

function CardFooter({ className, children, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'flex items-center px-5 py-3 border-t border-border bg-secondary rounded-b-lg',
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

/* ── KPI Card ── */
interface KpiCardProps {
  label: string;
  value: string | number;
  icon: ReactNode;
  colorClass?: string; // e.g. 'kpi-card-blue'
  /** `up` не задано — нейтральний підпис без стрілки (наприклад, «0 завершено сьогодні»). */
  trend?: { value: string; up?: boolean };
  /** Рядки під значенням (суми за валютами, BR-DASH-002) — кожен окремо, без стрілки. */
  lines?: readonly string[];
  className?: string;
}

function KpiCard({
  label,
  value,
  icon,
  colorClass = 'kpi-card-blue',
  trend,
  lines,
  className,
}: KpiCardProps) {
  return (
    <div
      className={cn(
        'rounded-lg border px-3.5 py-2.5 flex items-start justify-between gap-3 h-full',
        colorClass,
        'bg-(--kpi-bg) border-(--kpi-border)',
        className,
      )}
    >
      <div className="flex flex-col gap-0.5 min-w-0">
        <span className="text-[11px] font-medium text-foreground-muted uppercase tracking-wider">
          {label}
        </span>
        {/* Сума не переносить «₴» на новий рядок; на вузькій картці (390 px) — менший кегль. */}
        <span className="text-[20px] sm:text-[24px] font-bold text-foreground leading-none tracking-tight whitespace-nowrap">
          {value}
        </span>
        {trend && (
          <span
            data-testid="kpi-trend"
            className={cn(
              'text-[12px] font-medium',
              trend.up === undefined
                ? 'text-muted-foreground'
                : trend.up
                  ? 'text-success'
                  : 'text-destructive',
            )}
          >
            {trend.up === undefined ? '' : trend.up ? '↑ ' : '↓ '}
            {trend.value}
          </span>
        )}
        {lines && lines.length > 0 && (
          <span
            data-testid="kpi-lines"
            className="flex flex-col text-[12px] font-medium text-destructive tabular-nums whitespace-nowrap"
          >
            {lines.map(line => (
              <span key={line}>{line}</span>
            ))}
          </span>
        )}
      </div>
      <span className="shrink-0 rounded-md p-1.5 text-(--kpi-icon) bg-white/20 [&>svg]:h-4 [&>svg]:w-4">
        {icon}
      </span>
    </div>
  );
}

export { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter, KpiCard };
