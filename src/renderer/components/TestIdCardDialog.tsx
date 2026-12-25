import { useEffect, useRef, useState } from "react";
import type { TestIdCardInfo, TestIdCardResult } from "../../shared/contracts";
import {
  normalizeTestIdCardDateInput,
  suggestTestIdCardValidFrom,
  suggestTestIdCardValidityValue,
  suggestTestIdCardValidTo,
  type TestIdCardValidityField,
} from "../../shared/test-id-card";
import { H5Select, type H5SelectOption } from "./H5Select";
import { ProxyDatePicker } from "./ProxyDatePicker";
import { WorkspaceIcon } from "./WorkspaceChrome";

const frontTemplate = new URL("../assets/idcard/front.jpg", import.meta.url).href;
const backTemplate = new URL("../assets/idcard/back.jpg", import.meta.url).href;
const backLongTemplate = new URL("../assets/idcard/back-long.jpg", import.meta.url).href;
const malePortraitTemplates = [
  new URL("../assets/idcard/portraits/man-site.png", import.meta.url).href,
  new URL("../assets/idcard/portraits/man-connor.png", import.meta.url).href,
];
const femalePortraitTemplates = [
  new URL("../assets/idcard/portraits/woman-kara.png", import.meta.url).href,
  new URL("../assets/idcard/portraits/woman-short-hair.png", import.meta.url).href,
];

const CARD_WIDTH = 900;
const CARD_HEIGHT = 587;
const FONT_FAMILY = "sans-serif";
const TEXT_COLOR = "#0a0a0a";
const sexOptions: readonly H5SelectOption<TestIdCardInfo["sex"]>[] = [
  { value: "", label: "未填写" },
  { value: "男", label: "男" },
  { value: "女", label: "女" },
];

interface TestIdCardDialogProps {
  result: Extract<TestIdCardResult, { ok: true }>;
  onClose: () => void;
}

interface RenderedCards {
  front: string;
  back: string;
  combined: string;
}

function loadImage(source: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("测试证件模板加载失败"));
    image.src = source;
  });
}

function createCanvas(width = CARD_WIDTH, height = CARD_HEIGHT): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function cardFont(size: number, weight = 400): string {
  return `${weight} ${size}px ${FONT_FAMILY}`;
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, size: number, minSize = 20): number {
  let current = size;
  ctx.font = cardFont(current);
  while (current > minSize && ctx.measureText(text).width > maxWidth) {
    current -= 1;
    ctx.font = cardFont(current);
  }
  return current;
}

function drawFittedText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth: number, size: number, minSize = 20): void {
  fitText(ctx, text, maxWidth, size, minSize);
  ctx.fillText(text, x, y);
}

function drawSpacedText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth: number, size: number, spacing: number): void {
  ctx.font = cardFont(size);
  let cursor = x;
  for (const character of Array.from(text)) {
    const width = ctx.measureText(character).width;
    if (cursor - x + width > maxWidth) break;
    ctx.fillText(character, cursor, y);
    cursor += width + spacing;
  }
}

function drawWrappedText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth: number, lineHeight: number, maxLines: number, size: number): void {
  const characters = Array.from(text.replace(/\s+/g, " ").trim());
  if (characters.length === 0) return;
  ctx.font = cardFont(size);
  const lines: string[] = [];
  let line = "";
  for (const character of characters) {
    const candidate = line + character;
    if (line !== "" && ctx.measureText(candidate).width > maxWidth) {
      lines.push(line);
      line = character;
      if (lines.length === maxLines) break;
    } else {
      line = candidate;
    }
  }
  if (lines.length < maxLines && line !== "") lines.push(line);

  if (lines.join("").length < characters.join("").length) {
    let finalLine = lines[maxLines - 1] ?? "";
    while (finalLine !== "" && ctx.measureText(`${finalLine}…`).width > maxWidth) finalLine = finalLine.slice(0, -1);
    lines[maxLines - 1] = `${finalLine}…`;
  }

  lines.forEach((value, index) => ctx.fillText(value, x, y + index * lineHeight));
}

function splitDate(value: string): { year: string; month: string; day: string } | undefined {
  const digits = value.replace(/\D/g, "");
  return digits.length === 8 ? { year: digits.slice(0, 4), month: digits.slice(4, 6), day: digits.slice(6, 8) } : undefined;
}

function selectPortraitTemplate(info: TestIdCardInfo): string {
  const templates = info.sex === "女" ? femalePortraitTemplates : malePortraitTemplates;
  const lastCharacter = info.idNumber.trim().slice(-1).toUpperCase();
  const index = lastCharacter === "X" ? 1 : (Number(lastCharacter) || 0) % 2;
  return templates[index]!;
}

function drawFrontCard(template: HTMLImageElement, portrait: HTMLImageElement, info: TestIdCardInfo): string {
  const canvas = createCanvas();
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("无法创建证件画布");
  ctx.drawImage(template, 0, 0, CARD_WIDTH, CARD_HEIGHT);
  ctx.drawImage(portrait, 560, 72, 268, 375);
  ctx.fillStyle = TEXT_COLOR;
  ctx.textBaseline = "alphabetic";

  drawFittedText(ctx, info.name, 190, 120, 250, 32, 22);
  drawFittedText(ctx, info.sex, 190, 190, 50, 30, 22);
  drawFittedText(ctx, info.ethnicity, 360, 190, 105, 30, 20);

  const birth = splitDate(info.birthDate);
  if (birth !== undefined) {
    ctx.font = cardFont(32);
    ctx.fillText(birth.year, 190, 258);
    ctx.fillText(birth.month, Number(birth.month) > 9 ? 305 : 315, 258);
    ctx.fillText(birth.day, Number(birth.day) > 9 ? 395 : 405, 258);
  } else if (info.birthDate !== "") {
    drawFittedText(ctx, info.birthDate, 190, 258, 120, 30, 20);
  }

  drawWrappedText(ctx, info.address, 190, 328, 330, 40, 3, 30);
  drawSpacedText(ctx, info.idNumber, 315, 507, 1000, 36, 4);
  drawSpacedText(ctx, info.idNumber, 316, 507, 1000, 36, 4);
  return canvas.toDataURL("image/png");
}

/**
 * 将证件信息绘制到国徽面模板并导出 PNG data URL。
 *
 * @param template 已加载的国徽面模板图片；长期有效时由调用方传入无日期的长期版模板。
 * @param info 当前待渲染的证件信息，其中有效期截止日会在绘制前再次归一。
 * @returns 可直接放入 img 或导出的 PNG data URL。
 */
function renderBackCard(template: HTMLImageElement, info: TestIdCardInfo): string {
  const canvas = createCanvas();
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("无法创建证件画布");
  ctx.drawImage(template, 0, 0, CARD_WIDTH, CARD_HEIGHT);
  ctx.fillStyle = TEXT_COLOR;
  ctx.textBaseline = "alphabetic";

  drawFittedText(ctx, info.issuingAuthority, 368, 430, 430, 30, 21);

  const validFrom = splitDate(info.validFrom);
  if (validFrom !== undefined) {
    ctx.font = cardFont(32);
    ctx.fillText(validFrom.year, 367, 504);
    ctx.fillText(validFrom.month, 449, 504);
    ctx.fillText(validFrom.day, 491, 504);
    ctx.fillText("-", 534, 504);
  } else if (info.validFrom !== "") {
    drawFittedText(ctx, info.validFrom, 367, 504, 150, 30, 20);
  }

  // 兼容初始数据或外部状态直接传入 30001231 的情况，绘制前统一转成“长期”，避免落入日期拆分分支。
  const validToText = normalizeTestIdCardDateInput(info.validTo, true);
  const validTo = splitDate(validToText);
  if (validTo !== undefined) {
    ctx.font = cardFont(32);
    ctx.fillText(validTo.year, 551, 504);
    ctx.fillText(validTo.month, 633, 504);
    ctx.fillText(validTo.day, 675, 504);
  } else if (validToText === "长期") {
    drawFittedText(ctx, "长期", 555, 502, 130, 32, 24);
  } else if (validToText !== "") {
    drawFittedText(ctx, validToText, 551, 504, 220, 30, 20);
  }
  return canvas.toDataURL("image/png");
}

function combineCards(frontSource: string, backSource: string): Promise<string> {
  const gap = 24;
  const canvas = createCanvas(CARD_WIDTH * 2 + gap, CARD_HEIGHT);
  const ctx = canvas.getContext("2d");
  if (ctx === null) return Promise.reject(new Error("无法创建合并画布"));
  return Promise.all([loadImage(frontSource), loadImage(backSource)]).then(([frontImage, backImageElement]) => {
    ctx.fillStyle = "#eef2f4";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(frontImage, 0, 0, CARD_WIDTH, CARD_HEIGHT);
    ctx.drawImage(backImageElement, CARD_WIDTH + gap, 0, CARD_WIDTH, CARD_HEIGHT);
    return canvas.toDataURL("image/png");
  });
}

function downloadImage(source: string, filename: string): void {
  const anchor = document.createElement("a");
  anchor.href = source;
  anchor.download = filename;
  anchor.click();
}

/**
 * 展示可编辑的测试身份证预览，并在重新生成时同步更新正反面和合并导出图。
 *
 * @param result 客户信息查询成功后生成的初始证件结果。
 * @param onClose 关闭预览弹窗的回调。
 * @returns 身份证编辑与预览弹窗。
 */
export function TestIdCardDialog({ result, onClose }: TestIdCardDialogProps) {
  const [info, setInfo] = useState<TestIdCardInfo>(() => ({
    ...result.info,
    // 初始结果若直接携带 30001231，进入编辑器时立即归一，保证输入框和预览都展示“长期”。
    validTo: normalizeTestIdCardDateInput(result.info.validTo, true),
  }));
  const [renderInfo, setRenderInfo] = useState<TestIdCardInfo>(() => ({
    ...result.info,
    validTo: normalizeTestIdCardDateInput(result.info.validTo, true),
  }));
  const [rendered, setRendered] = useState<RenderedCards>();
  const [error, setError] = useState<string>();
  const [rendering, setRendering] = useState(true);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  // 记录用户最近主动修改的有效期字段，聚焦另一字段时据此给出对应默认值。
  const lastEditedValidityRef = useRef<TestIdCardValidityField | undefined>(undefined);
  const hasPendingChanges = JSON.stringify(info) !== JSON.stringify(renderInfo);
  const customerLabel = `${renderInfo.name}${renderInfo.customerNumber === "" ? "" : ` · ${renderInfo.customerNumber}`}`;
  const fundAccount = result.fundAccount?.trim();
  // 年龄规则只用于在日期选择器中提供默认值，不限制用户选择任意测试期限。
  const suggestedValidTo = suggestTestIdCardValidTo(info.birthDate, info.validFrom);

  function updateInfo<K extends keyof TestIdCardInfo>(key: K, value: TestIdCardInfo[K]): void {
    setInfo((current) => ({ ...current, [key]: value }));
  }

  /**
   * 处理有效期起或有效期止的显式编辑，并记录本次修改来源。
   * 只有用户主动变更才更新来源字段，避免自动补值反向覆盖刚输入的源字段。
   *
   * @param field 用户当前修改的有效期字段。
   * @param value 归一后的日期文本或“长期”。
   */
  function handleValidityChange(field: TestIdCardValidityField, value: string): void {
    lastEditedValidityRef.current = field;
    setInfo((current) => ({ ...current, [field]: value }));
  }

  /**
   * 在另一个有效期字段获得焦点时填入按办证年龄推导的默认值。
   *
   * @param field 当前获得焦点的有效期字段。
   */
  function handleValidityFocus(field: TestIdCardValidityField): void {
    const lastEdited = lastEditedValidityRef.current;
    // 尚未修改过有效期，或焦点仍在刚修改的源字段内时，不覆盖用户当前输入。
    if (lastEdited === undefined || lastEdited === field) return;
    setInfo((current) => {
      const suggestion = suggestTestIdCardValidityValue(lastEdited, current.birthDate, current.validFrom, current.validTo);
      // 仅当规则给出当前聚焦字段的建议值且与现值不同才写回，避免无效状态更新。
      if (suggestion === undefined || suggestion.field !== field || current[field] === suggestion.value) return current;
      return { ...current, [field]: suggestion.value };
    });
  }

  useEffect(() => {
    let cancelled = false;
    const render = async () => {
      // 重新生成时保留上一版预览，直到新图完成再替换，避免预览区域高度先收缩再恢复。
      setError(undefined);
      setRendering(true);
      try {
        await document.fonts?.ready;
        const [front, back, backLong, portrait] = await Promise.all([
          loadImage(frontTemplate),
          loadImage(backTemplate),
          loadImage(backLongTemplate),
          loadImage(selectPortraitTemplate(renderInfo)),
        ]);
        if (cancelled) return;
        const frontSource = drawFrontCard(front, portrait, renderInfo);
        const selectedBack = normalizeTestIdCardDateInput(renderInfo.validTo, true) === "长期" ? backLong : back;
        const backSource = renderBackCard(selectedBack, renderInfo);
        const combined = await combineCards(frontSource, backSource);
        if (!cancelled) {
          setRendered({ front: frontSource, back: backSource, combined });
          setRendering(false);
        }
      } catch (cause) {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : "测试证件生成失败");
          setRendering(false);
        }
      }
    };
    void render();
    return () => {
      cancelled = true;
    };
  }, [renderInfo]);

  useEffect(() => {
    closeButtonRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      // 日期日历已在捕获阶段阻止 Esc 冒泡并 preventDefault，这里再兜底避免同时关闭整个预览。
      if (event.key === "Escape" && !event.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return <div className="lf-id-card-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="lf-id-card-dialog" role="dialog" aria-modal="true" aria-labelledby="lf-id-card-title">
      <header className="lf-id-card-head">
        <div className="lf-id-card-heading">
          <h2 id="lf-id-card-title">测试证件</h2>
        </div>
        <div className="lf-id-card-head-actions">
          <span className="lf-id-card-customer" title={customerLabel}><span>{customerLabel}</span></span>
          {fundAccount !== undefined && fundAccount !== "" && <span className="lf-id-card-fund-account" title={`资金账号：${fundAccount}`} aria-label={`资金账号：${fundAccount}`}><WorkspaceIcon name="wallet" className="lf-icon" /><span>{fundAccount}</span></span>}
          <button ref={closeButtonRef} className="lf-activity-detail-close" type="button" aria-label="关闭测试证件预览" onClick={onClose}>×</button>
        </div>
      </header>

      <div className="lf-id-card-body">
        {error !== undefined ? <div className="lf-id-card-error">{error}</div> : <div className="lf-id-card-grid" aria-busy={rendered === undefined}>
          <figure className="lf-id-card-preview">
            {rendered === undefined ? <div className="lf-id-card-preview-placeholder" aria-hidden="true" /> : <img src={rendered.front} alt="测试身份证人像面预览" />}
            <figcaption>人像面</figcaption>
          </figure>
          <figure className="lf-id-card-preview">
            {rendered === undefined ? <div className="lf-id-card-preview-placeholder" aria-hidden="true" /> : <img src={rendered.back} alt="测试身份证国徽面预览" />}
            <figcaption>国徽面</figcaption>
          </figure>
          {rendered === undefined && <div className="lf-id-card-loading" role="status"><span>正在生成测试证件…</span></div>}
        </div>}
        <form
          id="lf-id-card-editor"
          className="lf-id-card-editor"
          onSubmit={(event) => {
            event.preventDefault();
            // 任意测试期限都允许重新生成，提交前只归一 30001231 等长期有效编码，保留用户输入的错误期限用于测试。
            const nextInfo = {
              ...info,
              validFrom: normalizeTestIdCardDateInput(info.validFrom),
              validTo: normalizeTestIdCardDateInput(info.validTo, true),
            };
            setInfo(nextInfo);
            setRenderInfo(nextInfo);
          }}
        >
          <label className="lf-id-card-editor-field">
            <span>姓名</span>
            <input value={info.name} onChange={(event) => updateInfo("name", event.target.value)} />
          </label>
          <label className="lf-id-card-editor-field">
            <span>性别</span>
            <H5Select className="h5-select-wide" size="md" ariaLabel="证件性别" value={info.sex} options={sexOptions} onChange={(value) => updateInfo("sex", value)} />
          </label>
          <label className="lf-id-card-editor-field">
            <span>民族</span>
            <input value={info.ethnicity} onChange={(event) => updateInfo("ethnicity", event.target.value)} />
          </label>
          <label className="lf-id-card-editor-field">
            <span>出生日期</span>
            <input value={info.birthDate} placeholder="YYYYMMDD" inputMode="numeric" maxLength={8} onChange={(event) => updateInfo("birthDate", normalizeTestIdCardDateInput(event.target.value))} />
          </label>
          <label className="lf-id-card-editor-field">
            <span>身份证号</span>
            <input value={info.idNumber} spellCheck={false} onChange={(event) => updateInfo("idNumber", event.target.value)} />
          </label>
          <div className="lf-id-card-editor-field">
            <span>有效期起</span>
            <ProxyDatePicker
              ariaLabel="有效期起"
              value={info.validFrom}
              onChange={(value) => handleValidityChange("validFrom", value)}
              onFocus={() => handleValidityFocus("validFrom")}
              suggestedValue={suggestTestIdCardValidFrom(info.birthDate, info.validTo, info.validFrom)}
            />
          </div>
          <div className="lf-id-card-editor-field">
            <span>有效期止</span>
            <ProxyDatePicker
              ariaLabel="有效期止"
              value={info.validTo}
              onChange={(value) => handleValidityChange("validTo", value)}
              onFocus={() => handleValidityFocus("validTo")}
              allowLongTerm
              suggestedValue={suggestedValidTo}
            />
          </div>
          <label className="lf-id-card-editor-field">
            <span>签发机关</span>
            <input value={info.issuingAuthority} onChange={(event) => updateInfo("issuingAuthority", event.target.value)} />
          </label>
          <label className="lf-id-card-editor-field wide">
            <span>住址</span>
            <textarea value={info.address} rows={2} onChange={(event) => updateInfo("address", event.target.value)} />
          </label>
        </form>
      </div>

      <footer className="lf-id-card-foot">
        <div className="lf-id-card-export-actions">
          <button className="lf-btn" type="button" disabled={rendered === undefined} onClick={() => { if (rendered !== undefined) downloadImage(rendered.front, "测试身份证-正面.png"); }}>导出正面</button>
          <button className="lf-btn" type="button" disabled={rendered === undefined} onClick={() => { if (rendered !== undefined) downloadImage(rendered.back, "测试身份证-背面.png"); }}>导出背面</button>
          <button className="lf-btn" type="button" disabled={rendered === undefined} onClick={() => { if (rendered !== undefined) downloadImage(rendered.combined, "测试身份证-合并.png"); }}>导出合并图</button>
        </div>
        <span className="lf-id-card-foot-status" aria-live="polite">{rendering ? "正在更新预览…" : hasPendingChanges ? "信息已修改，点“重新生成”更新预览" : "预览与当前信息一致"}</span>
        <button className="lf-btn primary" type="submit" form="lf-id-card-editor" disabled={rendering}>{rendering ? "正在生成…" : "重新生成"}</button>
      </footer>
    </section>
  </div>;
}
