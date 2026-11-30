import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";

export interface H5SelectOption<T extends string = string> {
  value: T;
  label: string;
  disabled?: boolean;
}

export interface H5SelectProps<T extends string = string> {
  ariaLabel: string;
  value: T;
  options: readonly H5SelectOption<T>[];
  onChange: (value: T) => void;
  className?: string;
  disabled?: boolean;
  placeholder?: string;
  size?: "sm" | "md";
  variant?: "default" | "plain";
}

interface MenuPosition {
  placement: "top" | "bottom";
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

const MENU_GAP = 6;
const VIEWPORT_MARGIN = 8;
const MENU_MAX_HEIGHT = 264;

export function nextEnabledOptionIndex(
  options: readonly H5SelectOption[],
  currentIndex: number,
  direction: 1 | -1,
): number {
  if (options.length === 0) return -1;
  let index = currentIndex < 0 ? (direction > 0 ? -1 : 0) : currentIndex;
  for (let step = 0; step < options.length; step += 1) {
    index = (index + direction + options.length) % options.length;
    if (options[index]?.disabled !== true) return index;
  }
  return -1;
}

export function edgeEnabledOptionIndex(options: readonly H5SelectOption[], edge: "first" | "last"): number {
  if (edge === "first") return options.findIndex((option) => option.disabled !== true);
  for (let index = options.length - 1; index >= 0; index -= 1) {
    if (options[index]?.disabled !== true) return index;
  }
  return -1;
}

export function resolveInitialHighlightIndex(options: readonly H5SelectOption[], value: string): number {
  const selectedIndex = options.findIndex((option) => option.value === value && option.disabled !== true);
  return selectedIndex >= 0 ? selectedIndex : edgeEnabledOptionIndex(options, "first");
}

export function H5Select<T extends string = string>({
  ariaLabel,
  value,
  options,
  onChange,
  className = "",
  disabled = false,
  placeholder = "请选择",
  size = "sm",
  variant = "default",
}: H5SelectProps<T>) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [position, setPosition] = useState<MenuPosition>();
  const selectedOption = options.find((option) => option.value === value);
  const listboxId = `${id}-listbox`;
  const optionId = (index: number) => `${id}-option-${index}`;

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (trigger === null || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const viewportHeight = window.innerHeight;
    const width = Math.min(Math.max(rect.width, 180), viewportWidth - VIEWPORT_MARGIN * 2);
    const left = Math.min(Math.max(VIEWPORT_MARGIN, rect.left), viewportWidth - width - VIEWPORT_MARGIN);
    const spaceBelow = viewportHeight - rect.bottom - MENU_GAP - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - MENU_GAP - VIEWPORT_MARGIN;
    const placement = spaceBelow < 148 && spaceAbove > spaceBelow ? "top" : "bottom";
    const availableHeight = placement === "top" ? spaceAbove : spaceBelow;
    setPosition({
      placement,
      left,
      width,
      maxHeight: Math.max(36, Math.min(MENU_MAX_HEIGHT, availableHeight)),
      ...(placement === "top"
        ? { bottom: viewportHeight - rect.top + MENU_GAP }
        : { top: rect.bottom + MENU_GAP }),
    });
  }, []);

  const closeMenu = useCallback(() => {
    setOpen(false);
    setHighlightedIndex(-1);
  }, []);

  const openMenu = (move?: 1 | -1) => {
    const initialIndex = resolveInitialHighlightIndex(options, value);
    setHighlightedIndex(move === undefined || initialIndex < 0 ? initialIndex : nextEnabledOptionIndex(options, initialIndex, move));
    updatePosition();
    setOpen(true);
  };

  const chooseOption = (option: H5SelectOption<T>) => {
    if (option.disabled === true) return;
    if (option.value !== value) onChange(option.value);
    closeMenu();
    triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target !== null && (triggerRef.current?.contains(target) || menuRef.current?.contains(target))) return;
      closeMenu();
    };
    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
        triggerRef.current?.focus();
      }
    };
    const handleScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      updatePosition();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleDocumentKeyDown);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleDocumentKeyDown);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [closeMenu, open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const option = menuRef.current?.querySelector<HTMLElement>(`[data-h5-select-index="${highlightedIndex}"]`);
    option?.scrollIntoView({ block: "nearest" });
  }, [highlightedIndex, open]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;

    if (event.key === "Escape") {
      if (!open) return;
      event.preventDefault();
      closeMenu();
      return;
    }

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      if (!open) openMenu(direction);
      else setHighlightedIndex((current) => nextEnabledOptionIndex(options, current, direction));
      return;
    }

    if (!open) {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openMenu();
      }
      return;
    }

    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setHighlightedIndex(edgeEnabledOptionIndex(options, event.key === "Home" ? "first" : "last"));
      return;
    }

    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const option = options[highlightedIndex];
      if (option !== undefined) chooseOption(option);
      return;
    }

    if (event.key === "Tab") closeMenu();
  };

  const portalTarget = open && typeof document !== "undefined"
    ? triggerRef.current?.closest<HTMLElement>(".lf-app") ?? document.body
    : null;
  const rootClassName = [
    "h5-select",
    `h5-select-${size}`,
    variant === "plain" ? "h5-select-plain" : "",
    className,
  ].filter(Boolean).join(" ");
  const menuStyle: CSSProperties | undefined = position === undefined ? undefined : {
    left: position.left,
    top: position.top,
    bottom: position.bottom,
    width: position.width,
    maxHeight: position.maxHeight,
  };

  return <div className={rootClassName}>
    <button
      ref={triggerRef}
      type="button"
      className="h5-select-trigger"
      role="combobox"
      aria-label={ariaLabel}
      aria-haspopup="listbox"
      aria-controls={open ? listboxId : undefined}
      aria-expanded={open}
      aria-activedescendant={open && highlightedIndex >= 0 ? optionId(highlightedIndex) : undefined}
      disabled={disabled}
      title={selectedOption?.label ?? placeholder}
      onClick={() => { if (open) closeMenu(); else openMenu(); }}
      onKeyDown={handleKeyDown}
    >
      <span className="h5-select-value">{selectedOption?.label ?? placeholder}</span>
      <svg className="h5-select-chevron" viewBox="0 0 16 16" aria-hidden="true">
        <path d="m4 6 4 4 4-4" />
      </svg>
    </button>
    {open && portalTarget !== null && position !== undefined && createPortal(
      <div
        ref={menuRef}
        id={listboxId}
        className="h5-select-popover"
        data-placement={position.placement}
        role="listbox"
        aria-label={ariaLabel}
        style={menuStyle}
      >
        {options.length === 0 ? <div className="h5-select-empty">暂无可选项</div> : options.map((option, index) => {
          const selected = option.value === value;
          const highlighted = index === highlightedIndex;
          return <div
            id={optionId(index)}
            className={`h5-select-option${selected ? " selected" : ""}${highlighted ? " active" : ""}`}
            role="option"
            aria-selected={selected}
            aria-disabled={option.disabled === true || undefined}
            data-h5-select-index={index}
            key={option.value}
            title={option.label}
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => { if (option.disabled !== true) setHighlightedIndex(index); }}
            onClick={() => chooseOption(option)}
          >
            <span className="h5-select-option-check" aria-hidden="true">
              <svg viewBox="0 0 16 16"><path d="m3 8 3 3 7-7" /></svg>
            </span>
            <span className="h5-select-option-label">{option.label}</span>
          </div>;
        })}
      </div>,
      portalTarget,
    )}
  </div>;
}
