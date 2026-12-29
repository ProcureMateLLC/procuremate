'use client';

import * as React from 'react';
import * as TabsPrimitive from '@radix-ui/react-tabs';

import { cn } from '@/lib/utils/cn';

/*
 * Tabs (shadcn/Radix).
 *
 * The defaults here deliberately carry NO chrome of their own — they inherit the
 * `.pm-seg` / `.pm-seg-item` segmented-control look from design.css so tabbed
 * surfaces keep the existing visual identity. What Radix adds over the plain
 * <button> rows this replaces is behaviour a screen-reader or keyboard user
 * actually needs: a real tablist/tab/tabpanel relationship, roving tabindex
 * (arrow keys move between tabs, Home/End jump to the ends), and `aria-controls`
 * wiring each tab to its panel.
 *
 * Pass `className` to opt into different chrome; the tokens below only cover the
 * focus ring so keyboard focus is never invisible.
 */

const Tabs = TabsPrimitive.Root;

const TabsList = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.List ref={ref} className={cn('pm-seg', className)} {...props} />
));
TabsList.displayName = TabsPrimitive.List.displayName;

const TabsTrigger = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Trigger
    ref={ref}
    className={cn(
      // Active styling comes from `.pm-seg-item[data-state='active']` in
      // design.css, which Radix sets on the selected trigger.
      'pm-seg-item focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-aqua/50',
      className,
    )}
    {...props}
  />
));
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName;

const TabsContent = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content
    ref={ref}
    className={cn('focus-visible:outline-none', className)}
    {...props}
  />
));
TabsContent.displayName = TabsPrimitive.Content.displayName;

export { Tabs, TabsList, TabsTrigger, TabsContent };
