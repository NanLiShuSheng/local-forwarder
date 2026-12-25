import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseManualRequestPort } from "../../src/shared/manual-request";
import { workspaceGroups } from "../../src/renderer/workspace-navigation";

test("workspace navigation places request debugging under the workbench and removes request history", () => {
  assert.deepEqual(workspaceGroups.run.items.map((item) => item.route), ["workbench", "debug", "activity", "json", "mock", "local-service"]);
  assert.deepEqual(workspaceGroups.run.items.map((item) => item.label), ["工作台", "请求调试", "日志", "JSON 可视化", "Mock 数据", "本地服务器"]);
  assert.equal("debug" in workspaceGroups, false);
  assert.doesNotMatch(JSON.stringify(workspaceGroups), /请求历史/);
});

test("request page keeps endpoint fields, parameters and responses in the new workspace layout", async () => {
  const [source, styles] = await Promise.all([
    readFile("src/renderer/components/RequestPage.tsx", "utf8"),
    readFile("src/renderer/styles.css", "utf8"),
  ]);
  for (const label of ["目标主机", "端口", "协议", "请求参数", "应答内容", "发送请求", "TZT TCP", "HTTP /reqxml", "生成测试证件"]) {
    assert.match(source, new RegExp(label));
  }
  assert.match(source, /className="lf-request-workspace"/);
  assert.match(source, /className="lf-panel lf-endpoint-bar"/);
  assert.match(source, /className="lf-btn primary lf-send-button"/);
  assert.match(source, /className="lf-debug-grid"/);
  assert.match(source, /className="lf-response-banner"/);
  assert.match(source, /config\.request/);
  assert.match(source, /paramsText/);
  assert.match(source, /onBlur/);
  assert.match(source, /onSendRequest/);
  assert.match(source, /parseManualRequestParams/);
  assert.match(source, /onFillJson\(responseBody\)/);
  assert.match(source, /回填到 JSON 可视化/);
  assert.match(source, /isTestIdCardLoginRequest/);
  assert.match(source, /readTestIdCardPreference/);
  assert.match(source, /writeTestIdCardPreference/);
  assert.match(source, /aria-label="生成测试证件"/);
  assert.match(source, /onPreviewTestIdCard/);
  assert.match(source, /response\?\.testIdCard/);
  assert.match(source, /response\?\.loginSuccess && response\.testIdCard === undefined/);
  assert.match(source, /if \(!active\) return;/);
  assert.match(styles, /\.lf-endpoint-bar\s*\{[^}]*display:\s*grid;/);
  assert.match(styles, /\.lf-debug-grid\s*\{[^}]*grid-template-columns:/);
  assert.match(styles, /\.lf-app \.lf-request-textarea:focus\s*\{[^}]*box-shadow:\s*inset 0 0 0 2px var\(--accent\)/);
  assert.match(styles, /\.lf-btn\.primary\s*\{[^}]*background:\s*var\(--button-primary-background\)/);
  assert.match(styles, /@media \(max-width: 820px\)[\s\S]*?\.lf-debug-view \.request-endpoint/);
});

test("app opens the generated test identity preview after a successful customer-info query", async () => {
  const [appSource, dialogSource, indexSource, styles] = await Promise.all([
    readFile("src/renderer/App.tsx", "utf8"),
    readFile("src/renderer/components/TestIdCardDialog.tsx", "utf8"),
    readFile("src/renderer/index.html", "utf8"),
    readFile("src/renderer/styles.css", "utf8"),
  ]);
  assert.match(appSource, /TestIdCardDialog/);
  assert.match(appSource, /setTestIdCardPreview\(result\.testIdCard\)/);
  assert.match(appSource, /onPreviewTestIdCard=\{setTestIdCardPreview\}/);
  assert.match(dialogSource, /测试身份证人像面预览/);
  assert.match(dialogSource, /测试身份证国徽面预览/);
  assert.match(dialogSource, /测试身份证-正面\.png/);
  assert.match(dialogSource, /测试身份证-背面\.png/);
  assert.match(dialogSource, /测试身份证-合并\.png/);
  assert.match(dialogSource, /back-long\.jpg/);
  assert.match(dialogSource, /portraits\/man-connor\.png/);
  assert.match(dialogSource, /portraits\/woman-kara\.png/);
  assert.match(dialogSource, /drawImage\(portrait, 560, 72, 268, 375\)/);
  assert.match(dialogSource, /TEXT_COLOR = "#0a0a0a"/);
  assert.match(dialogSource, /FONT_FAMILY = "sans-serif"/);
  assert.match(dialogSource, /ctx\.fillText\(birth\.month, Number\(birth\.month\) > 9 \? 305 : 315, 258\)/);
  assert.match(dialogSource, /ctx\.fillText\("-", 534, 504\)/);
  assert.match(dialogSource, /import \{ ProxyDatePicker \} from "\.\/ProxyDatePicker"/);
  assert.match(dialogSource, /ariaLabel="有效期起"/);
  assert.match(dialogSource, /ariaLabel="有效期止"/);
  assert.match(dialogSource, /allowLongTerm/);
  assert.match(dialogSource, /suggestTestIdCardValidityValue/);
  assert.match(dialogSource, /lastEditedValidityRef/);
  assert.match(dialogSource, /suggestTestIdCardValidTo/);
  assert.doesNotMatch(dialogSource, /validateTestIdCardValidity/);
  assert.doesNotMatch(dialogSource, /aria-invalid/);
  assert.doesNotMatch(dialogSource, /lf-id-card-validity-error/);
  for (const label of ["姓名", "性别", "民族", "出生日期", "身份证号", "有效期起", "有效期止", "住址", "签发机关"]) {
    assert.match(dialogSource, new RegExp(`<span>${label}</span>`));
  }
  assert.match(dialogSource, /className="lf-id-card-editor"/);
  assert.match(dialogSource, /const customerLabel = `\$\{renderInfo\.name\}/);
  assert.doesNotMatch(dialogSource, /const customerLabel = `客户/);
  assert.match(dialogSource, /id="lf-id-card-editor"/);
  assert.match(dialogSource, /setRenderInfo\(nextInfo\)/);
  assert.match(dialogSource, /重新生成/);
  assert.match(dialogSource, /className="lf-id-card-export-actions"/);
  assert.match(dialogSource, /form="lf-id-card-editor"/);
  assert.doesNotMatch(dialogSource, /lf-id-card-kicker/);
  assert.match(styles, /\.lf-id-card-editor\s*\{[^}]*display:\s*grid;/);
  assert.match(styles, /\.lf-id-card-editor\s*\{[^}]*grid-template-columns:\s*repeat\(4, minmax\(0, 1fr\)\);/);
  assert.match(styles, /\.lf-id-card-customer\s*\{[^}]*max-width:/);
  assert.match(styles, /\.lf-id-card-foot\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*auto minmax\(0,\s*1fr\) auto;/);
  assert.match(styles, /\.lf-id-card-editor-field input:focus/);
  assert.match(indexSource, /img-src 'self' data: blob:/);
});

/**
 * 校验测试证件生成中占位与完成后的证件图片使用相同比例和卡片结构，
 * 防止加载态高度变化导致弹窗在生成完成时上下弹动。
 */
test("test identity preview reserves the same height while generating", async () => {
  const [dialogSource, styles] = await Promise.all([
    readFile("src/renderer/components/TestIdCardDialog.tsx", "utf8"),
    readFile("src/renderer/styles.css", "utf8"),
  ]);
  assert.match(dialogSource, /aria-busy=\{rendered === undefined\}/);
  assert.equal((dialogSource.match(/className="lf-id-card-preview-placeholder"/g) ?? []).length, 2);
  assert.match(dialogSource, /className="lf-id-card-loading" role="status"/);
  assert.doesNotMatch(dialogSource, /setRendered\(undefined\)/);
  assert.match(styles, /\.lf-id-card-grid\s*\{[^}]*position:\s*relative;/);
  assert.match(styles, /\.lf-id-card-preview-placeholder\s*\{[^}]*aspect-ratio:\s*900 \/ 587;/);
});

/**
 * 验证测试证件右上角仅在 action100 携带 FundAccount 时，在客户名称和客户号后展示带独立图标的资金账号。
 */
test("test identity preview places FundAccount after customer info with its own icon", async () => {
  const [dialogSource, styles, navigationSource] = await Promise.all([
    readFile("src/renderer/components/TestIdCardDialog.tsx", "utf8"),
    readFile("src/renderer/styles.css", "utf8"),
    readFile("src/renderer/workspace-navigation.ts", "utf8"),
  ]);
  assert.match(dialogSource, /import \{ WorkspaceIcon \} from "\.\/WorkspaceChrome"/);
  assert.match(dialogSource, /const fundAccount = result\.fundAccount\?\.trim\(\)/);
  assert.match(
    dialogSource,
    /className="lf-id-card-customer"[\s\S]*?\{fundAccount !== undefined && fundAccount !== "" && <span className="lf-id-card-fund-account"[\s\S]*?<WorkspaceIcon name="wallet"[\s\S]*?className="lf-activity-detail-close"/,
  );
  assert.match(styles, /\.lf-id-card-fund-account\s*\{[^}]*max-width:/);
  assert.match(styles, /\.lf-id-card-fund-account \.lf-icon\s*\{[^}]*width:\s*13px;/);
  assert.match(styles, /\.lf-id-card-fund-account > span\s*\{[^}]*text-overflow:\s*ellipsis;/);
  assert.match(navigationSource, /wallet:\s*\[/);
});

/**
 * 校验编辑有效期截止日后的预览链路会把 30001231 按长期有效处理，
 * 从而选择长期版背面模板并绘制“长期”而不是拆成 3000 年 12 月 31 日。
 */
test("test identity preview renders valid-to 30001231 as long-term", async () => {
  const [dialogSource, pickerSource] = await Promise.all([
    readFile("src/renderer/components/TestIdCardDialog.tsx", "utf8"),
    readFile("src/renderer/components/ProxyDatePicker.tsx", "utf8"),
  ]);
  assert.match(pickerSource, /normalizeTestIdCardDateInput\(event\.target\.value, allowLongTerm\)/);
  assert.match(dialogSource, /normalizeTestIdCardDateInput\(renderInfo\.validTo, true\) === "长期"/);
  assert.match(dialogSource, /normalizeTestIdCardDateInput\(info\.validTo, true\)/);
});

test("request port remains editable when its draft is cleared", async () => {
  const source = await readFile("src/renderer/components/RequestPage.tsx", "utf8");
  assert.equal(parseManualRequestPort(""), undefined);
  assert.equal(parseManualRequestPort("  "), undefined);
  assert.equal(parseManualRequestPort("6110"), 6110);
  assert.match(source, /const \[portText, setPortText\] = useState/);
  assert.match(source, /value=\{portText\}/);
  assert.match(source, /setPortText\(event\.target\.value\)/);
  assert.match(source, /parseManualRequestPort\(portText\)/);
  assert.doesNotMatch(source, /port: Number\(event\.target\.value\)/);
});

test("workspace header owns the page title instead of repeating it inside the request page", async () => {
  const [appSource, requestSource] = await Promise.all([
    readFile("src/renderer/App.tsx", "utf8"),
    readFile("src/renderer/components/RequestPage.tsx", "utf8"),
  ]);
  assert.match(appSource, /<WorkspacePageHeader eyebrow="Runtime · Request" title="请求调试"/);
  assert.doesNotMatch(appSource, /请求历史/);
  assert.doesNotMatch(requestSource, /<WorkspacePageHeader/);
  assert.doesNotMatch(requestSource, /<h1>/);
  assert.doesNotMatch(appSource, /<header className="topbar">/);
});
