/**
 * 代理应用统一的日期选择器组件。
 * 支持 YYYYMMDD 直接输入、周一开始的月历点选、建议日期提示和可选长期有效入口；
 * 弹层通过 portal 挂载到最近的 .lf-app 主题域，确保主题变量可用且不被弹窗容器裁剪。
 */
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import {
  formatTestIdCardDate,
  normalizeTestIdCardDateInput,
  parseTestIdCardDate,
} from "../../shared/test-id-card";

/** 日期选择器可编辑文本与日历按钮组合的属性。 */
export interface ProxyDatePickerProps {
  /** 输入框和日历弹层的可访问名称，例如“有效期止”。 */
  ariaLabel: string;
  /** 当前日期值，格式为 YYYYMMDD 或“长期”。 */
  value: string;
  /** 用户直接输入或通过日历选择新值时的回调。 */
  onChange: (value: string) => void;
  /** 输入框或日历按钮获得焦点时通知父级，用于填入另一有效期字段的默认值。 */
  onFocus?: () => void;
  /** 是否允许长期有效；有效期止传 true，普通日期字段传 false 或省略。 */
  allowLongTerm?: boolean;
  /** 父级按办证年龄计算出的默认值，用于高亮日期并提供快捷采用入口。 */
  suggestedValue?: string;
  /** 输入框占位文本；省略时按是否允许长期自动生成。 */
  placeholder?: string;
}

/** 月历网格中的单个日期单元，始终携带紧凑日期文本和是否属于当前展示月。 */
export interface ProxyCalendarCell {
  /** 单元格对应的四位公历年份。 */
  year: number;
  /** 单元格对应的月份，范围 1–12。 */
  month: number;
  /** 单元格对应的当月日期，范围 1–31。 */
  day: number;
  /** 可直接写回有效期字段的 YYYYMMDD 文本。 */
  compact: string;
  /** 是否属于当前展示月份；跨月补位日期为 false。 */
  inCurrentMonth: boolean;
}

/** 月历当前展示的年月，月份使用业务侧 1–12 而不是 JavaScript 的 0–11。 */
export interface ProxyCalendarMonth {
  /** 四位公历年份。 */
  year: number;
  /** 月份，范围 1–12。 */
  month: number;
}

/** 弹层在视口中的固定定位结果。 */
interface DatePickerPopoverPosition {
  /** 弹层左边缘的视口像素坐标。 */
  left: number;
  /** 弹层上边缘的视口像素坐标。 */
  top: number;
  /** 弹层宽度，已限制在视口安全区域内。 */
  width: number;
  /** 弹层实际可用最大高度，超出时在弹层内部滚动。 */
  maxHeight: number;
  /** 弹层相对触发按钮的展开方向。 */
  placement: "top" | "bottom";
}

/** 月历固定渲染 6 行 × 7 列，避免切换月份时弹层高度跳动。 */
const CALENDAR_CELL_COUNT = 42;

/** 周一开始的星期标题，与 buildCalendarGrid 的列顺序保持一致。 */
const CALENDAR_WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"] as const;

/** 日期弹层在桌面端的基准宽度，窄视口下会收敛到屏幕宽度减安全边距。 */
const POPOVER_WIDTH = 292;

/** 日期弹层与触发按钮之间的间距。 */
const POPOVER_GAP = 6;

/** 弹层与视口边缘保留的最小安全距离，防止贴边不可操作。 */
const POPOVER_VIEWPORT_MARGIN = 8;

/** 弹层首次打开、尚未完成真实高度测量时使用的预估值，仅用于选择展开方向。 */
const POPOVER_ESTIMATED_HEIGHT = 326;

/** 弹层尚未打开时的占位月份；真正打开时会根据当前值、建议值或今天重新定位。 */
const INITIAL_VISIBLE_MONTH: ProxyCalendarMonth = { year: 2000, month: 1 };

/**
 * 按指定月份偏移量前后移动年月，支持跨年与一次跨多月。
 *
 * @param year 起始四位公历年份。
 * @param month 起始月份，业务范围 1–12。
 * @param delta 需要偏移的月份数，可为负数。
 * @returns 归一化后的目标年份与 1–12 月。
 */
export function shiftCalendarMonth(year: number, month: number, delta: number): ProxyCalendarMonth {
  // 将年月统一换算成月序号，使用向下取整保证向前跨年时仍得到正确年份。
  const monthIndex = year * 12 + (month - 1) + delta;
  const targetYear = Math.floor(monthIndex / 12);
  // 先归一化到 0–11 再还原成业务使用的 1–12 月，避免负数月份偏移出错。
  const targetMonth = ((monthIndex % 12) + 12) % 12 + 1;
  return { year: targetYear, month: targetMonth };
}

/**
 * 构造周一开始的 6×7 月历网格，并补齐前后月份日期。
 *
 * @param year 目标公历年份。
 * @param month 目标月份，业务范围 1–12。
 * @returns 固定 42 个日期单元；跨月补位的 inCurrentMonth 为 false。
 */
export function buildCalendarGrid(year: number, month: number): ProxyCalendarCell[] {
  // 外部传入的月份先归一化，防止非 1–12 的值让首日计算落到错误月份。
  const normalized = shiftCalendarMonth(year, month, 0);
  const firstDay = new Date(0);
  firstDay.setUTCHours(0, 0, 0, 0);
  firstDay.setUTCFullYear(normalized.year, normalized.month - 1, 1);
  // JavaScript 以周日为 0，加 6 取模后得到距离周一首日的补位天数。
  const mondayOffset = (firstDay.getUTCDay() + 6) % 7;
  const cursor = new Date(firstDay);
  cursor.setUTCDate(1 - mondayOffset);
  const cells: ProxyCalendarCell[] = [];
  // 始终输出 42 格，保证任意月份都保持 6×7 结构且切换月份时弹层高度稳定。
  for (let index = 0; index < CALENDAR_CELL_COUNT; index += 1) {
    const cellYear = cursor.getUTCFullYear();
    const cellMonth = cursor.getUTCMonth() + 1;
    const cellDay = cursor.getUTCDate();
    cells.push({
      year: cellYear,
      month: cellMonth,
      day: cellDay,
      compact: formatTestIdCardDate({ year: cellYear, month: cellMonth, day: cellDay }),
      // 只有年份和月份同时命中才属于当前展示月，跨年补位也会被正确识别为 false。
      inCurrentMonth: cellYear === normalized.year && cellMonth === normalized.month,
    });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return cells;
}

/**
 * 决定日历首次打开时展示的月份，优先当前值，其次建议值，最后回落到本月。
 *
 * @param value 当前有效期字段值，可能为空、日期或“长期”。
 * @param suggestedValue 父级计算的建议值，可能为 undefined。
 * @returns 日历应当展示的年份与月份。
 */
function resolveInitialVisibleMonth(value: string, suggestedValue: string | undefined): ProxyCalendarMonth {
  const selected = parseTestIdCardDate(value);
  // 当前值能解析成日期时直接定位到对应月份，便于用户确认现有选择。
  if (selected !== undefined) return { year: selected.year, month: selected.month };
  const suggested = suggestedValue === undefined ? undefined : parseTestIdCardDate(suggestedValue);
  // 当前值尚不可用时定位到建议日期，保证打开弹层即可看到默认选项。
  if (suggested !== undefined) return { year: suggested.year, month: suggested.month };
  const today = new Date();
  // 当前值和建议值都不可用时打开现实中的本月，方便直接点选近期日期。
  return { year: today.getFullYear(), month: today.getMonth() + 1 };
}

/**
 * 将紧凑日期或长期文本转换为日历快捷操作中的中文展示文本。
 *
 * @param value YYYYMMDD、带分隔符日期或“长期”。
 * @returns 日期显示为中文年月日；“长期”及其他文本原样返回。
 */
function formatCalendarValueText(value: string): string {
  const date = parseTestIdCardDate(value);
  // 长期有效或未完整文本不参与日期格式化，避免把 30001231 误显示为普通年份。
  if (date === undefined) return value;
  return `${date.year}年${date.month}月${date.day}日`;
}

/**
 * 计算浏览器本地今天对应的 YYYYMMDD 文本，用于月历中的今天标记。
 *
 * @returns 本地时区当天的 8 位日期文本。
 */
function currentCompactDate(): string {
  const today = new Date();
  return formatTestIdCardDate({ year: today.getFullYear(), month: today.getMonth() + 1, day: today.getDate() });
}

/**
 * 根据触发按钮位置和视口尺寸计算弹层固定定位，空间不足时向上展开并限制在视口内。
 *
 * @param triggerRect 日历按钮相对视口的矩形位置。
 * @param viewportWidth 当前视口宽度，单位为像素。
 * @param viewportHeight 当前视口高度，单位为像素。
 * @param measuredHeight 弹层已测量高度；未测量时使用预估值仅决定展开方向。
 * @returns 弹层左、上位置、宽度、最大高度和展开方向。
 */
function resolvePopoverPosition(
  triggerRect: DOMRect,
  viewportWidth: number,
  viewportHeight: number,
  measuredHeight?: number,
): DatePickerPopoverPosition {
  const width = Math.max(0, Math.min(POPOVER_WIDTH, viewportWidth - POPOVER_VIEWPORT_MARGIN * 2));
  const height = measuredHeight !== undefined && measuredHeight > 0 ? measuredHeight : POPOVER_ESTIMATED_HEIGHT;
  const maxLeft = Math.max(POPOVER_VIEWPORT_MARGIN, viewportWidth - width - POPOVER_VIEWPORT_MARGIN);
  const left = Math.min(Math.max(POPOVER_VIEWPORT_MARGIN, triggerRect.left), maxLeft);
  const spaceBelow = viewportHeight - triggerRect.bottom - POPOVER_GAP - POPOVER_VIEWPORT_MARGIN;
  const spaceAbove = triggerRect.top - POPOVER_GAP - POPOVER_VIEWPORT_MARGIN;
  // 下方空间不足且上方更宽裕时向上展开，避免弹层被底部视口截断。
  const placement = spaceBelow < height && spaceAbove > spaceBelow ? "top" : "bottom";
  const preferredTop = placement === "top"
    ? triggerRect.top - POPOVER_GAP - height
    : triggerRect.bottom + POPOVER_GAP;
  const maxTop = Math.max(POPOVER_VIEWPORT_MARGIN, viewportHeight - height - POPOVER_VIEWPORT_MARGIN);
  const top = Math.min(Math.max(POPOVER_VIEWPORT_MARGIN, preferredTop), maxTop);
  const maxHeight = Math.max(0, viewportHeight - POPOVER_VIEWPORT_MARGIN * 2);
  return { left, top, width, maxHeight, placement };
}

/**
 * 渲染可编辑日期输入框和按需打开的 portal 月历弹层。
 *
 * @param props 当前值、变更回调、聚焦回调、建议值及长期有效开关。
 * @returns 与代理主题一致的日期输入框和日历入口。
 */
export function ProxyDatePicker({
  ariaLabel,
  value,
  onChange,
  onFocus,
  allowLongTerm = false,
  suggestedValue,
  placeholder,
}: ProxyDatePickerProps) {
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [visibleMonth, setVisibleMonth] = useState<ProxyCalendarMonth>(INITIAL_VISIBLE_MONTH);
  const [position, setPosition] = useState<DatePickerPopoverPosition>();
  const dialogId = `${id}-calendar`;
  // 长期字段需要明确提示可输入“长期”，普通日期字段维持简洁的 YYYYMMDD 提示。
  const resolvedPlaceholder = placeholder ?? (allowLongTerm ? "YYYYMMDD 或 长期" : "YYYYMMDD");
  const normalizedCurrentValue = normalizeTestIdCardDateInput(value, allowLongTerm);
  const selectedDate = parseTestIdCardDate(normalizedCurrentValue);
  const selectedCompact = selectedDate === undefined ? undefined : formatTestIdCardDate(selectedDate);
  const normalizedSuggestedValue = suggestedValue === undefined
    ? ""
    : normalizeTestIdCardDateInput(suggestedValue, allowLongTerm);
  // 建议值必须先按长期编码归一，避免把 30001231 误解析成公元 3000 年的日历日期。
  const suggestedDate = normalizedSuggestedValue === "" ? undefined : parseTestIdCardDate(normalizedSuggestedValue);
  const suggestedCompact = suggestedDate === undefined ? undefined : formatTestIdCardDate(suggestedDate);
  // 只有允许长期且建议确为“长期”时才生成长期快捷动作，否则保留空值避免误写。
  const suggestionActionValue = normalizedSuggestedValue === "长期"
    ? (allowLongTerm ? "长期" : "")
    : suggestedCompact ?? "";
  // 建议值与当前值归一后相等时标记已采用，方便用户确认默认值已生效。
  const suggestionAlreadyApplied = suggestionActionValue !== ""
    && normalizedCurrentValue === normalizeTestIdCardDateInput(suggestionActionValue, allowLongTerm);
  const hasLongTermValue = allowLongTerm && normalizedCurrentValue === "长期";
  const calendarCells = open ? buildCalendarGrid(visibleMonth.year, visibleMonth.month) : [];
  const todayCompact = open ? currentCompactDate() : "";

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    // 浏览器环境缺失或组件尚未挂载触发按钮时无法测量，直接等待下一次打开或尺寸变化。
    if (trigger === null || typeof window === "undefined") return;
    const triggerRect = trigger.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const viewportHeight = window.innerHeight;
    const measured = popoverRef.current?.getBoundingClientRect();
    setPosition(resolvePopoverPosition(triggerRect, viewportWidth, viewportHeight, measured?.height));
  }, []);

  const closeCalendar = useCallback((restoreFocus = false) => {
    setOpen(false);
    // 键盘关闭或选中日期后把焦点还给日历按钮，保持后续 Tab 顺序和键盘操作位置稳定。
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const openCalendar = () => {
    setVisibleMonth(resolveInitialVisibleMonth(
      normalizedCurrentValue,
      normalizedSuggestedValue === "" ? undefined : normalizedSuggestedValue,
    ));
    updatePosition();
    setOpen(true);
  };

  const chooseValue = (nextValue: string) => {
    // 只有值真正变化时才通知父级，避免重复点击同一日期触发无意义的状态更新。
    if (nextValue !== value) onChange(nextValue);
    closeCalendar(true);
  };

  const moveVisibleMonth = (delta: number) => {
    setVisibleMonth((current) => shiftCalendarMonth(current.year, current.month, delta));
  };

  useEffect(() => {
    // 弹层未打开时不注册全局监听，避免影响外层身份证弹窗和页面其他控件。
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      // 点击触发区域或弹层内部属于正常交互，交给按钮自身的点击逻辑处理。
      if (target !== null && (rootRef.current?.contains(target) || popoverRef.current?.contains(target))) return;
      closeCalendar(false);
    };
    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        // 在捕获阶段阻断事件继续传给外层弹窗，确保 Esc 只关闭日历而不是关闭整个身份证预览。
        event.stopPropagation();
        event.stopImmediatePropagation();
        closeCalendar(true);
      }
    };
    const handleViewportChange = () => updatePosition();
    const handleScroll = (event: Event) => {
      const target = event.target;
      // 弹层内部滚动不改变触发按钮位置，跳过我方滚动以免重复定位造成弹层抖动。
      if (target instanceof Node && popoverRef.current?.contains(target)) return;
      updatePosition();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleDocumentKeyDown, true);
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleScroll, true);
    // portal 首帧完成后按真实高度再校准一次位置，修正建议栏出现后高度变化带来的偏差。
    const frame = window.requestAnimationFrame(updatePosition);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleDocumentKeyDown, true);
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [closeCalendar, open, updatePosition]);

  const portalTarget = open && typeof document !== "undefined"
    ? rootRef.current?.closest<HTMLElement>(".lf-app") ?? document.body
    : null;
  const popoverStyle: CSSProperties | undefined = position === undefined ? undefined : {
    left: position.left,
    top: position.top,
    width: position.width,
    maxHeight: position.maxHeight,
  };

  return <div
    ref={rootRef}
    className="lf-date-picker"
    data-allow-long-term={allowLongTerm ? "true" : "false"}
    onFocus={onFocus}
  >
    <input
      className="lf-date-picker-input"
      type="text"
      aria-label={ariaLabel}
      value={value}
      placeholder={resolvedPlaceholder}
      autoComplete="off"
      spellCheck={false}
      inputMode={allowLongTerm ? undefined : "numeric"}
      onChange={(event) => onChange(normalizeTestIdCardDateInput(event.target.value, allowLongTerm))}
    />
    <button
      ref={triggerRef}
      type="button"
      className="lf-date-picker-trigger"
      aria-label={`打开${ariaLabel}日历`}
      aria-haspopup="dialog"
      aria-controls={open ? dialogId : undefined}
      aria-expanded={open}
      title={`打开${ariaLabel}日历`}
      onClick={() => {
        if (open) {
          closeCalendar(false);
          return;
        }
        openCalendar();
      }}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <rect x="2.25" y="3.25" width="11.5" height="10.5" rx="1.72" />
        <path d="M5 1.75v2.5M11 1.75v2.5M2.5 6.25h11" />
      </svg>
    </button>
    {open && portalTarget !== null && position !== undefined && createPortal(
      <div
        ref={popoverRef}
        id={dialogId}
        className="lf-date-picker-popover"
        role="dialog"
        aria-label={`${ariaLabel}日历`}
        data-placement={position.placement}
        style={popoverStyle}
      >
        <div className="lf-date-picker-head">
          <button type="button" className="lf-date-picker-nav" aria-label="上一年" onClick={() => moveVisibleMonth(-12)}>«</button>
          <button type="button" className="lf-date-picker-nav" aria-label="上一月" onClick={() => moveVisibleMonth(-1)}>‹</button>
          <div className="lf-date-picker-title" aria-live="polite">{visibleMonth.year}年{visibleMonth.month}月</div>
          <button type="button" className="lf-date-picker-nav" aria-label="下一月" onClick={() => moveVisibleMonth(1)}>›</button>
          <button type="button" className="lf-date-picker-nav" aria-label="下一年" onClick={() => moveVisibleMonth(12)}>»</button>
        </div>
        <div className="lf-date-picker-weekdays" aria-hidden="true">
          {CALENDAR_WEEKDAYS.map((weekday) => <span key={weekday}>{weekday}</span>)}
        </div>
        <div className="lf-date-picker-grid">
          {calendarCells.map((cell) => {
            const classNames = ["lf-date-picker-day"];
            // 非当前月补位日期使用弱化样式，但仍允许点击以减少用户切换月份的操作。
            if (!cell.inCurrentMonth) classNames.push("outside");
            // 当前输入值跨月时也持续高亮，保证打开任意月份都能识别已选日期。
            if (cell.compact === selectedCompact) classNames.push("selected");
            // 建议日期用独立标记提示用户可直接采用，不与已选日期混淆。
            if (cell.compact === suggestedCompact) classNames.push("suggested");
            // 今天仅作视觉定位，不参与年龄和有效期规则判断。
            if (cell.compact === todayCompact) classNames.push("today");
            // 无障碍名称附带已选和建议状态，读屏用户无需依赖颜色判断。
            const dayLabel = `${cell.year}年${cell.month}月${cell.day}日`
              + (cell.compact === selectedCompact ? "，已选择" : "")
              + (cell.compact === suggestedCompact ? "，建议值" : "");
            return <button
              key={cell.compact}
              type="button"
              className={classNames.join(" ")}
              aria-label={dayLabel}
              aria-pressed={cell.compact === selectedCompact}
              onClick={() => chooseValue(cell.compact)}
            >
              {cell.day}
            </button>;
          })}
        </div>
        {(allowLongTerm || suggestionActionValue !== "") && <div className="lf-date-picker-footer">
          {suggestionActionValue !== "" && (suggestionActionValue === "长期"
            ? <div className={`lf-date-picker-suggestion${suggestionAlreadyApplied ? " active" : ""}`}>
              <span>按年龄默认</span>
              <strong>长期有效</strong>
            </div>
            : <button
              type="button"
              className={`lf-date-picker-suggestion${suggestionAlreadyApplied ? " active" : ""}`}
              title="采用按办证年龄计算的建议日期"
              onClick={() => chooseValue(suggestionActionValue)}
            >
              <span>建议日期</span>
              <strong>{formatCalendarValueText(suggestionActionValue)}</strong>
            </button>)}
          {allowLongTerm && <button
            type="button"
            className={`lf-date-picker-long-term${hasLongTermValue ? " active" : ""}`}
            aria-pressed={hasLongTermValue}
            onClick={() => chooseValue("长期")}
          >
            长期有效
          </button>}
        </div>}
      </div>,
      portalTarget,
    )}
  </div>;
}
