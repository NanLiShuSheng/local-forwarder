/**
 * 转发地址历史选择器。
 *
 * 输入框允许用户直接填写任意转发地址，也可以从项目自有的历史地址浮层中选择。
 * 浮层通过 portal 挂载到应用根节点并使用 fixed 定位，避免被工作台面板的 overflow 裁剪；
 * 组件不使用浏览器 datalist 或原生 select，保证下拉外观与项目整体主题一致。
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { WorkspaceIcon } from "./WorkspaceChrome";

/** 历史地址下拉层相对视口的定位数据，所有尺寸单位均为像素。 */
interface AddressMenuPosition {
  /** 触发区域下方空间不足时向上展开，否则向下展开。 */
  placement: "top" | "bottom";
  /** 下拉层左边缘相对视口左侧的坐标。 */
  left: number;
  /** 向下展开时下拉层上边缘相对视口顶部的坐标。 */
  top?: number;
  /** 向上展开时下拉层下边缘相对视口底部的坐标。 */
  bottom?: number;
  /** 下拉层宽度，按输入区域宽度计算并限制在视口内。 */
  width: number;
  /** 下拉层最大高度，避免超出当前可用视口空间。 */
  maxHeight: number;
}

/** 父组件通过 ref 触发首个地址输入框聚焦并打开历史列表的能力。 */
export interface ForwardingAddressSelectHandle {
  /** 聚焦输入框并立即打开当前转发地址的历史列表。 */
  focusAndOpen: () => void;
}

/** 转发地址历史选择器的受控属性。 */
export interface ForwardingAddressSelectProps {
  /** 输入框的无障碍名称，需包含当前地址键名。 */
  ariaLabel: string;
  /** 输入框的样式类名；工作台传入现有转发地址输入类以保持既有视觉和无障碍测试契约。 */
  className: string;
  /** 当前输入框中的转发地址文本。 */
  value: string;
  /** 地址为空时显示的示例或提示文本。 */
  placeholder: string;
  /** 当前地址键对应的历史地址列表，按展示顺序排列。 */
  options: readonly string[];
  /** 下拉层是否展开，由工作台统一控制以保证同一时间只打开一个地址列表。 */
  open: boolean;
  /** 点击下拉图标或由父组件触发历史列表时通知父组件打开当前地址列表。 */
  onOpen: () => void;
  /** 用户关闭列表或焦点离开时通知父组件收起地址列表。 */
  onClose: () => void;
  /** 用户自由编辑地址文本时回调，参数为新的完整地址文本。 */
  onChange: (value: string) => void;
  /** 用户选中某条历史地址时回调，参数为选中的地址文本。 */
  onSelect: (address: string) => void;
  /** 输入框失焦且未由历史选项拦截时回调，用于沿用工作台的失焦保存逻辑。 */
  onBlur: () => void;
}

/** 触发区域与历史列表之间的垂直间距，单位为像素。 */
const ADDRESS_MENU_GAP = 6;
/** 下拉层与视口边缘保留的最小安全间距，单位为像素。 */
const ADDRESS_MENU_VIEWPORT_MARGIN = 8;
/** 历史地址较长，下拉层至少保持可完整辨认地址的宽度，单位为像素。 */
const ADDRESS_MENU_MIN_WIDTH = 240;
/** 历史列表最大高度，单位为像素；实际高度还会受视口可用空间约束。 */
const ADDRESS_MENU_MAX_HEIGHT = 248;
/** 判断下方是否需要翻转为向上展开所需的估算高度，单位为像素。 */
const ADDRESS_MENU_FLIP_THRESHOLD = 132;

/**
 * 根据键盘方向计算历史地址列表中的下一个高亮项。
 *
 * @param options 历史地址列表，顺序与下拉层展示顺序一致。
 * @param currentIndex 当前高亮项下标；-1 表示尚未高亮任何选项。
 * @param direction 1 表示向下移动，-1 表示向上移动。
 * @returns 移动后的选项下标；列表为空时返回 -1。
 */
export function nextForwardingAddressHistoryIndex(
  options: readonly string[],
  currentIndex: number,
  direction: 1 | -1,
): number {
  // 空历史没有可选项，返回 -1 让键盘处理逻辑只保留输入或关闭行为。
  if (options.length === 0) return -1;
  // 尚未高亮时按方向进入首项或末项，避免用户必须先按一次无效方向键。
  if (currentIndex < 0 || currentIndex >= options.length) {
    return direction === 1 ? 0 : options.length - 1;
  }
  // 在首尾之间循环移动，保证连续按键不会停在边界而失去反馈。
  return (currentIndex + direction + options.length) % options.length;
}

/**
 * 渲染可自由输入并带项目自定义历史列表的转发地址选择器。
 *
 * @param props 受控输入值、历史选项、展开状态和交互回调。
 * @param ref 暴露给父组件的聚焦并展开能力。
 * @returns 包含文本输入框、自定义展开按钮和 portal 下拉层的组合控件。
 */
export const ForwardingAddressSelect = forwardRef<ForwardingAddressSelectHandle, ForwardingAddressSelectProps>(
  function ForwardingAddressSelect({
    ariaLabel,
    className,
    value,
    placeholder,
    options,
    open,
    onOpen,
    onClose,
    onChange,
    onSelect,
    onBlur,
  }, ref) {
    const id = useId();
    const listboxId = `${id}-listbox`;
    const optionId = (index: number) => `${id}-option-${index}`;
    const anchorRef = useRef<HTMLSpanElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const [highlightedIndex, setHighlightedIndex] = useState(-1);
    const [position, setPosition] = useState<AddressMenuPosition>();
    const activeIndex = open && highlightedIndex >= 0 && highlightedIndex < options.length ? highlightedIndex : -1;

    /** 按输入区域当前矩形和视口尺寸重新计算固定定位，视口底部不足时自动向上展开。 */
    const updatePosition = useCallback(() => {
      const anchor = anchorRef.current;
      // 服务端渲染或组件尚未挂载时没有可测量节点，跳过定位计算。
      if (anchor === null || typeof window === "undefined") return;
      const rect = anchor.getBoundingClientRect();
      const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
      const viewportHeight = window.innerHeight;
      const maxAvailableWidth = Math.max(0, viewportWidth - ADDRESS_MENU_VIEWPORT_MARGIN * 2);
      const width = Math.min(Math.max(rect.width, ADDRESS_MENU_MIN_WIDTH), maxAvailableWidth);
      // 左侧优先对齐输入区域，同时限制在视口内，避免窄窗口下右侧溢出。
      const maxLeft = Math.max(ADDRESS_MENU_VIEWPORT_MARGIN, viewportWidth - width - ADDRESS_MENU_VIEWPORT_MARGIN);
      const left = Math.min(Math.max(ADDRESS_MENU_VIEWPORT_MARGIN, rect.left), maxLeft);
      const spaceBelow = viewportHeight - rect.bottom - ADDRESS_MENU_GAP - ADDRESS_MENU_VIEWPORT_MARGIN;
      const spaceAbove = rect.top - ADDRESS_MENU_GAP - ADDRESS_MENU_VIEWPORT_MARGIN;
      // 下方空间不足且上方更宽裕时向上展开，否则保持向下展开以贴近阅读顺序。
      const placement = spaceBelow < ADDRESS_MENU_FLIP_THRESHOLD && spaceAbove > spaceBelow ? "top" : "bottom";
      const availableHeight = placement === "top" ? spaceAbove : spaceBelow;
      const maxHeight = Math.max(36, Math.min(ADDRESS_MENU_MAX_HEIGHT, availableHeight));
      setPosition({
        placement,
        left,
        width,
        maxHeight,
        ...(placement === "top"
          ? { bottom: viewportHeight - rect.top + ADDRESS_MENU_GAP }
          : { top: rect.bottom + ADDRESS_MENU_GAP }),
      });
    }, []);

    /** 打开历史列表，并将键盘高亮定位到当前地址对应的历史项。 */
    const openMenu = useCallback(() => {
      const selectedIndex = options.indexOf(value);
      // 仅当当前地址存在于历史记录中时预先高亮，避免打开后误选其他地址。
      setHighlightedIndex(selectedIndex);
      updatePosition();
      onOpen();
    }, [onOpen, options, updatePosition, value]);

    /** 选中历史地址后先交给父级写入草稿并保存，再收起列表且保留输入焦点。 */
    const chooseOption = (address: string) => {
      onSelect(address);
      onClose();
    };

    useImperativeHandle(ref, () => ({
      focusAndOpen() {
        inputRef.current?.focus();
        openMenu();
      },
    }), [openMenu]);

    useEffect(() => {
      // 列表关闭时清除高亮，下一次打开不会沿用上一次的键盘停留位置。
      if (!open) {
        setHighlightedIndex(-1);
        return;
      }
      // 展开后再次校准浮层位置；高亮已在 openMenu 中按当前地址初始化。
      updatePosition();
    }, [open, updatePosition]);

    useEffect(() => {
      // 列表未展开时不监听全局滚动、尺寸变化和外部点击，避免影响工作台其他区域。
      if (!open) return;
      const handlePointerDown = (event: PointerEvent) => {
        const target = event.target;
        // 事件目标不是 DOM 节点时无法判断内外，保持当前展开状态更安全。
        if (!(target instanceof Node)) return;
        // 点击输入区域或下拉层内部时保持当前展开状态，由控件自身或选项点击处理。
        if (anchorRef.current?.contains(target) || menuRef.current?.contains(target)) return;
        onClose();
      };
      const handleScroll = (event: Event) => {
        const target = event.target;
        // 历史列表内部滚动只移动选项，不需要重新定位浮层。
        if (target instanceof Node && menuRef.current?.contains(target)) return;
        updatePosition();
      };
      document.addEventListener("pointerdown", handlePointerDown, true);
      window.addEventListener("resize", updatePosition);
      window.addEventListener("scroll", handleScroll, true);
      return () => {
        document.removeEventListener("pointerdown", handlePointerDown, true);
        window.removeEventListener("resize", updatePosition);
        window.removeEventListener("scroll", handleScroll, true);
      };
    }, [onClose, open, updatePosition]);

    useEffect(() => {
      // 键盘移动高亮时让对应选项始终保持在可视区内，避免长历史列表看不到当前选择。
      if (!open || activeIndex < 0) return;
      menuRef.current?.querySelector<HTMLElement>(`[data-address-history-index="${activeIndex}"]`)?.scrollIntoView({ block: "nearest" });
    }, [activeIndex, open]);

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
      // 带修饰键的组合键交给系统或应用快捷键，不拦截复制、全选和菜单操作。
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        // 历史列表未展开时保留方向键移动光标的默认行为，避免编辑地址时意外弹出列表。
        if (!open) return;
        event.preventDefault();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        setHighlightedIndex((current) => nextForwardingAddressHistoryIndex(options, current, direction));
        return;
      }
      if (event.key === "Escape") {
        // 列表展开时 Escape 只关闭当前列表并保留输入内容；未展开时交还默认行为。
        if (!open) return;
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === "Enter") {
        const option = activeIndex >= 0 ? options[activeIndex] : undefined;
        // 已有高亮历史项时 Enter 选择该地址，并通过父级回调立即保存。
        if (open && option !== undefined) {
          event.preventDefault();
          chooseOption(option);
          return;
        }
        // 未高亮选项时 Enter 关闭列表并失焦，从而触发原有失焦保存和格式校验。
        if (open) {
          event.preventDefault();
          onClose();
          event.currentTarget.blur();
        }
        return;
      }
      if (event.key === "Tab" && open) {
        // Tab 继续执行浏览器焦点切换，但先关闭浮层，避免焦点离开后列表残留。
        onClose();
      }
    };

    const portalTarget = open && typeof document !== "undefined"
      ? anchorRef.current?.closest<HTMLElement>(".lf-app") ?? document.body
      : null;
    const menuStyle: CSSProperties | undefined = position === undefined ? undefined : {
      left: position.left,
      top: position.top,
      bottom: position.bottom,
      width: position.width,
      maxHeight: position.maxHeight,
    };

    return <span ref={anchorRef} className="lf-address-select">
      <input
        ref={inputRef}
        className={className}
        role="combobox"
        aria-label={ariaLabel}
        aria-autocomplete="list"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
        autoComplete="off"
        value={value}
        title={value || placeholder}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(event) => {
          onChange(event.target.value);
          // 用户持续输入时清除旧高亮，防止后续在已展开列表中按 Enter 误选历史地址。
          setHighlightedIndex(-1);
        }}
        onBlur={() => {
          onClose();
          onBlur();
        }}
        onKeyDown={handleKeyDown}
      />
      <button
        className="lf-address-select-toggle"
        type="button"
        tabIndex={-1}
        aria-label={`${ariaLabel}历史列表`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        title="选择历史地址"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          // 点击箭头在展开和收起之间切换，并确保输入框保留焦点以继续输入。
          if (open) {
            onClose();
            return;
          }
          inputRef.current?.focus();
          openMenu();
        }}
      >
        <WorkspaceIcon name="chevron-down" className="lf-icon" />
      </button>
      {open && portalTarget !== null && position !== undefined && createPortal(
        <div
          ref={menuRef}
          id={listboxId}
          className="h5-select-popover lf-address-select-popover"
          data-placement={position.placement}
          role="listbox"
          aria-label={`${ariaLabel}历史列表`}
          style={menuStyle}
        >
          {options.length === 0
            ? <div className="h5-select-empty">暂无历史地址</div>
            : options.map((address, index) => {
              const selected = address === value;
              const highlighted = index === activeIndex;
              return <div
                id={optionId(index)}
                className={`h5-select-option lf-address-select-option${selected ? " selected" : ""}${highlighted ? " active" : ""}`}
                role="option"
                aria-selected={selected}
                data-address-history-index={index}
                key={`${address}-${index}`}
                title={address}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setHighlightedIndex(index)}
                onClick={() => chooseOption(address)}
              >
                <span className="h5-select-option-check" aria-hidden="true">
                  <svg viewBox="0 0 16 16"><path d="m3 8 3 3 7-7" /></svg>
                </span>
                <span className="h5-select-option-label">{address}</span>
              </div>;
            })}
        </div>,
        portalTarget,
      )}
    </span>;
  },
);
