import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium tracking-wide uppercase',
  {
    variants: {
      variant: {
        neutral: 'border-[#344158] bg-[#1b2230] text-[#cbd5e1]',
        amber: 'border-[#f59e0b]/40 bg-[#f59e0b]/12 text-[#fcd34d]',
        teal: 'border-[#14b8a6]/40 bg-[#14b8a6]/12 text-[#5eead4]',
        rose: 'border-[#f43f5e]/40 bg-[#f43f5e]/12 text-[#fda4af]',
      },
    },
    defaultVariants: {
      variant: 'neutral',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
