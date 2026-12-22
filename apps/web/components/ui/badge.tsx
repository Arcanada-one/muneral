import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'mn-badge inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-primary text-primary-foreground hover:bg-[var(--arcanada-action-primary-hover)]',
        secondary:
          'border-transparent bg-secondary text-secondary-foreground hover:bg-secondary/80',
        destructive:
          'border-transparent bg-destructive text-destructive-foreground hover:bg-destructive/80',
        outline: 'text-foreground',
        success:
          'border-transparent bg-[var(--arcanada-status-success-bg)] text-[var(--arcanada-status-success-fg)]',
        warning:
          'border-transparent bg-[var(--arcanada-status-warning-bg)] text-[var(--arcanada-status-warning-fg)]',
        info:
          'border-transparent bg-[var(--arcanada-status-info-bg)] text-[var(--arcanada-status-info-fg)]',
        inactive:
          'border-transparent bg-[var(--arcanada-status-inactive-bg)] text-[var(--arcanada-status-inactive-fg)]',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return <div className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
