import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type MutableRefObject } from "react";

const useLayout = typeof window === "undefined" ? useEffect : useLayoutEffect;

export type ListNavigation = { reveal: (index: number, focus: boolean) => void };

type Props<Item> = {
  items: Item[];
  height: number;
  className?: string;
  virtualThreshold?: number;
  navigation?: MutableRefObject<ListNavigation | null>;
  children: (item: Item, index: number) => ReactNode;
};

export function WindowList<Item>({ items, height, className, navigation, children, virtualThreshold = 150 }: Props<Item>) {
  const element = useRef<HTMLUListElement>(null);
  const localNavigation = useRef<ListNavigation | null>(null);
  const controller = navigation ?? localNavigation;
  const pending = useRef<number | null>(null);
  const virtual = items.length > virtualThreshold;
  const [range, setRange] = useState({ start: 0, end: 60 });
  const start = virtual ? Math.min(range.start, items.length) : 0;
  const end = virtual ? Math.min(range.end, items.length) : items.length;
  useLayout(() => {
    const list = element.current!;
    let viewport = list.parentElement!;
    while (viewport.parentElement && !/auto|scroll/.test(getComputedStyle(viewport).overflowY)) viewport = viewport.parentElement;
    const top = () => viewport.getBoundingClientRect().top - list.getBoundingClientRect().top;
    const measure = () => {
      const offset = top();
      const first = Math.max(0, Math.floor(offset / height) - 12);
      const last = Math.max(first, Math.ceil((offset + viewport.clientHeight) / height) + 12);
      setRange(prev => prev.start === first && prev.end === last ? prev : { start: first, end: last });
    };
    controller.current = { reveal(index, focus) {
      if (index < 0 || !virtual) return;
      const offset = index * height - top();
      if (offset < 0) viewport.scrollTop += offset;
      else if (offset + height > viewport.clientHeight) viewport.scrollTop += offset + height - viewport.clientHeight;
      if (focus) pending.current = index;
      measure();
    } };
    const resize = new ResizeObserver(measure);
    if (virtual) {
      measure();
      resize.observe(viewport);
      for (const sibling of viewport.children) resize.observe(sibling);
      viewport.addEventListener("scroll", measure, { passive: true });
    }
    return () => {
      resize.disconnect();
      viewport.removeEventListener("scroll", measure);
      controller.current = null;
    };
  }, [virtual, items.length, height, controller]);
  useLayout(() => {
    if (pending.current === null) return;
    const child = element.current?.children[pending.current - start] as HTMLElement | undefined;
    if (child) {
      (child.matches("button") ? child : child.querySelector("button"))?.focus();
      pending.current = null;
    }
  });
  return <ul ref={element} className={className} data-count={items.length} role={navigation ? "presentation" : undefined}
    onKeyDown={event => {
      if (navigation || !virtual || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const row = (event.target as Element).closest("li");
      if (!row) return;
      const index = start + Array.from(event.currentTarget.children).indexOf(row);
      const target = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: items.length - 1 }[event.key];
      if (target === undefined || target < 0 || target >= items.length) return;
      event.preventDefault();
      if (target >= start && target < end) event.currentTarget.children[target - start].querySelector("button")?.focus();
      else controller.current?.reveal(target, true);
    }}
    style={virtual ? { paddingTop: start * height, paddingBottom: (items.length - end) * height, "--window-height": `${height}px` } as React.CSSProperties : undefined}>
    {items.slice(start, end).map((item, index) => children(item, start + index))}
  </ul>;
}
