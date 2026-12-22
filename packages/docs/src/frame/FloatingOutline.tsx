/**
 * Craft/Feishu-style minimal margin outline indicator for @chengzhiyi/pi-docs.
 * Shows quiet horizontal tick bars on the left paper edge when the Left Drawer is closed,
 * and smoothly reveals clickable heading titles on hover with zero permanent layout footprint.
 */
import type { DocOutlineItem } from '../contract/types.ts';

interface FloatingOutlineProps {
  items: DocOutlineItem[];
  activeIndex: number;
  label: string;
  onSelectHeading: (item: DocOutlineItem, occurrenceIndex: number) => void;
}

export function FloatingOutline({ items, activeIndex, label, onSelectHeading }: FloatingOutlineProps) {
  if (items.length < 2) return null;

  const seenTitleCount = new Map<string, number>();
  const indexedItems = items.map((item, idx) => {
    const key = item.title.trim();
    const occurrence = seenTitleCount.get(key) ?? 0;
    seenTitleCount.set(key, occurrence + 1);
    return { item, idx, occurrence };
  });

  return (
    <aside className="pi-float-outline" aria-label={label} data-testid="floating-outline">
      <div className="pi-float-ticks">
        {indexedItems.map(({ item, idx }) => (
          <span
            key={item.id}
            className={
              idx === activeIndex
                ? `pi-float-tick pi-float-tick-l${item.level} pi-float-tick-active`
                : `pi-float-tick pi-float-tick-l${item.level}`
            }
          />
        ))}
      </div>
      <nav className="pi-float-card" aria-label={label}>
        <div className="pi-float-card-head">{label}</div>
        {indexedItems.map(({ item, idx, occurrence }) => (
          <button
            key={item.id}
            type="button"
            className={
              idx === activeIndex
                ? `pi-toc-item pi-toc-l${item.level} pi-toc-active`
                : `pi-toc-item pi-toc-l${item.level}`
            }
            onClick={() => onSelectHeading(item, occurrence)}
          >
            {item.title}
          </button>
        ))}
      </nav>
    </aside>
  );
}
