import { clipStart, foldVi, matchesSearch, namesSimilar, nfc, viKey } from './vi-text.js';
import { ctx, log, h } from './env.js';
import * as config from './config.js';
import * as scheduler from './scheduler.js';
import * as jailbreak from './jailbreak.js';
import * as engine from './engine.js';
import * as ai from './ai.js';
import * as worldbook from './worldbook.js';
import * as archive from './archive.js';
import * as cardwriter from './cardwriter.js';
import { agentController } from './agent-controller.js';
import { renderAgentControls } from './agent-panel.js';
import { countAiReplies, getLittleWhiteBoxSummary, getShujukuBoundary, getYuzukiStatus, getBaibaibookStatus, ordinalForIndex, getLastOutputSnapshot } from './reader.js';
import { isDarkMode } from './settings.js';
import { BUILTIN_REFERENCES, findShadowingKey } from './builtin-refs.js';
import * as director from './director.js';
import { getCardScripts, getCardScript } from './script-registry.js';

const PANEL_ID = 'ra_panel';
let agentPanelCleanup = null;
let agentModeCleanup = null;
const UI_STATE_KEY = 'ruby_analyzer_ui_state';

const $ = (id) => document.getElementById(id);
const on = (el, ev, cb) => el && el.addEventListener(ev, cb);

const ui = {
    mode: 'player',
    scriptId: '',
    playerSub: 'main',
    creatorSub: 'refs',
    editingPresetId: null,
    refs: [],
    tasks: [],
    nextTaskId: 1,
    tags: [],
    excludeTags: [],
    jailbreakItems: [],
    scannedKeys: [],
    promptEntries: null, // null = chưa đọc worldbook của thẻ hiện tại
    promptLoadToken: null,
    scanMode: false,
    refAddedCollapsed: true,
    refFilter: '',
    taskPromptFilters: {},
    expandedTasks: new Set(),
    collapsedJb: new Set(),
    importedTemplateName: '',
    directorViewActive: false,
    director: null,
};

let panelBuilt = false;
let interactionsBound = false;

const hashString = (input) => {
    let hash = 2166136261;
    const str = String(input || '');
    for (let i = 0; i < str.length; i++) {
        hash ^= str.charCodeAt(i);
        hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
    }
    return (hash >>> 0).toString(36);
};

const buildAutoVarName = (entryKey, usedSet = new Set()) => {
    const key = String(entryKey || '').trim();
    let base = foldVi(key).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (!base) base = 'item';
    const hash = hashString(key).slice(0, 6);
    let candidate = `ref_${base}_${hash}`;
    let idx = 2;
    while (usedSet.has(candidate)) {
        candidate = `ref_${base}_${hash}_${idx++}`;
    }
    usedSet.add(candidate);
    return candidate;
};

const normalizeKeyword = (s) => viKey(s).replace(/[^\p{L}\p{N}]+/gu, '');

function saveUIState() {
    const state = {
        mode: ui.mode,
        playerSub: ui.playerSub,
        creatorSub: ui.creatorSub,
    };
    try { localStorage.setItem(UI_STATE_KEY, JSON.stringify(state)); } catch { /* storage unavailable */ }
}

function loadUIState() {
    try {
        const saved = localStorage.getItem(UI_STATE_KEY);
        return saved ? JSON.parse(saved) : null;
    } catch { return null; }
}

function withConfigData(mutator) {
    const { data } = config.resolveConfig();
    mutator(data);
    config.saveConfigData(data);
    config.flushCardPersistNow().catch(() => { /* flush 内部已上报错误 */ });
    // 广播配置变更：QR 栏快捷按钮等外围 UI 据此重建（任务增删、方案切换、绑定变化）
    try { window.dispatchEvent(new CustomEvent('ruby:config-changed')); } catch { /* 事件失败不影响保存 */ }
}

/** 全局破限加载：优先从全局 UI 设置读取（源真相），回退到配置层数据。
 *  破限保存为全局设置后，切换预设/角色卡不会丢失；同步到配置层数据确保引擎读到正确值。
 *  旧版默认无感迁移：全局破限与旧默认完全一致（从未自定义过）→ 升级为新默认并回写全局存储。 */
function loadJailbreakItemsGlobal(data) {
    const uiCfg = config.getUi();
    const globalJb = uiCfg.jailbreak;
    if (globalJb && Array.isArray(globalJb.items) && globalJb.items.length > 0) {
        const { items: migratedItems, migrated } = jailbreak.migrateLegacyItems(globalJb.items);
        if (migrated) {
            config.saveUi({ jailbreak: { items: migratedItems } });
            window.toastr?.info?.('Đã tự nâng jailbreak mặc định bản cũ lên kiến trúc ACU chung (phát hiện jailbreak chưa từng được tuỳ chỉnh)');
        }
        const items = migrated ? migratedItems : jailbreak.normalizeJailbreakConfig(globalJb).items;
        // 同步到配置层数据，确保引擎在任何角色卡上都能读到正确的破限
        const dataJbStr = JSON.stringify(data.jailbreak?.items || []);
        const globalJbStr = JSON.stringify(items);
        if (dataJbStr !== globalJbStr) {
            data.jailbreak = { items };
            config.saveConfigData(data);
            config.flushCardPersistNow().catch(() => { /* 非关键同步 */ });
        }
        return items;
    }
    // 无全局破限时回退到配置层数据（可能为角色卡旧版存储或默认值；旧默认在此路径同样无感迁移）
    return jailbreak.getJailbreakItems(data);
}

function getEditingPreset(data) {
    const cfgData = data || config.resolveConfig().data;
    const preset = cfgData.presets.find((p) => p.id === ui.editingPresetId);
    return preset || config.getActivePreset(cfgData);
}

function activePositionsOf(task) {
    const raw = Array.isArray(task.cyclePositions) && task.cyclePositions.length > 0
        ? task.cyclePositions
        : (task.cyclePosition || task.triggerFloor ? [task.cyclePosition || task.triggerFloor] : []);
    return raw.filter((n) => n > 0);
}

/**
 * 当前激活方案下，当前角色卡是否存在"会实际执行"的启用任务
 * （含开局任务）。无任务时不应触碰聊天世界书——避免一打开面板
 * 就生成空的 RUBY 聊天世界书。
 */
function hasRunnableTasks(data) {
    const cfgData = data || config.resolveConfig().data;
    const preset = config.getActivePreset(cfgData);
    const identity = config.getCharacterIdentity();
    if (!identity) return false;
    if (preset.startupTask?.enabled && scheduler.taskMatchesCharacter(preset.startupTask, identity)) return true;
    return (preset.tasks || []).some((t) => t.enabled && scheduler.taskMatchesCharacter(t, identity));
}

/** 仅在存在启用任务时才重建引擎；无任务时保持待机，避免创建聊天世界书 */
function reinitEngineIfNeeded() {
    if (hasRunnableTasks()) {
        engine.reinit();
    } else {
        log('skip engine.reinit: phương án hiện tại không có nhiệm vụ nào bật, giữ trạng thái chờ (không tạo worldbook trò chuyện)');
    }
}

export function openPanel(mode) {
    buildPanel();
    const root = $(PANEL_ID);
    if (!root) return;
    if (mode) {
        const tab = root.querySelector(`.mode-tab[data-mode="${mode}"]`);
        if (tab) tab.click();
    }
    refreshAll({ refreshScripts: !mode && ui.mode === 'scripts' });
    if (mode === 'cardwriter') renderCardWriterTab();
    root.style.display = 'flex';
}

export function closePanel() {
    const root = $(PANEL_ID);
    if (root) root.style.display = 'none';
}

export function isPanelOpen() {
    const root = $(PANEL_ID);
    return !!root && root.style.display !== 'none';
}

/** 主题切换按钮：🌙=当前白天（点击进黑夜） ☀️=当前黑夜（点击回白天） */
function updateThemeButton() {
    const btn = $('ra_theme_toggle');
    if (btn) btn.textContent = isDarkMode() ? '☀️' : '🌙';
}

function refreshAll({ refreshScripts = false } = {}) {
    ui.promptEntries = null;
    updateThemeButton();
    const { data, layer, source } = config.resolveConfig();
    if (!ui.editingPresetId || !data.presets.some((p) => p.id === ui.editingPresetId)) {
        ui.editingPresetId = data.activePresetId || data.presets[0]?.id;
    }
    renderStatus(layer, source);
    renderPresetDisplay(data, layer);
    renderManualButtons(data, layer);
    renderSchedule(data, layer);
    checkEntryStatus(data);
    renderPresetList(data);
    loadApiTab(data);
    ui.jailbreakItems = loadJailbreakItemsGlobal(data);
    renderJailbreakItems();
    ui.tags = [...(data.customContentTags || [])];
    ui.excludeTags = config.getGlobalExcludeTags();
    renderTagsList();
    renderSummaryProviders(data);
    void archive.ensureArchiveTab();
    renderFormatMarks(data);
    const unlimitedEl = $('ra_unlimited_chars');
    if (unlimitedEl) unlimitedEl.checked = data.unlimitedInputChars === true;
    renderSchemeTabs();
    loadSchemeToUI(ui.editingPresetId);
    ui.refs = getEditingPreset(data).referencePool ? [...getEditingPreset(data).referencePool] : [];
    renderRefPool();
    renderBindingTab(layer);
    renderPresetSummary();
    if (refreshScripts && ui.mode === 'scripts') renderScriptPanel();
}

function buildPanel() {
    if (panelBuilt && $(PANEL_ID)) return;
    agentPanelCleanup?.();
    agentModeCleanup?.();
    if ($(PANEL_ID)) $(PANEL_ID).remove();

    const root = document.createElement('div');
    root.id = PANEL_ID;
    root.innerHTML = buildShellHtml();
    document.body.appendChild(root);
    panelBuilt = true;

    wireTabs(root);
    wireGlobalInteractions();
    wirePlayerSections();
    wireJailbreakControls();
    wireTagControls();
    wireRefPoolControls();
    wireTaskControls();
    wireDirectorControls();
    wireBindingControls();
    wireFormatMarks();
    wirePresetIoControls();
    wireCardWriterControls(root);

    on($('ra_close'), 'click', closePanel);
    root.querySelector('.ra-mask')?.addEventListener('click', closePanel);
    on($('ra_theme_toggle'), 'click', () => {
        const next = !isDarkMode();
        config.saveUi({ darkMode: next });
        window.dispatchEvent(new CustomEvent('ruby:ui-changed'));
        updateThemeButton();
    });
    updateThemeButton();
}

function buildShellHtml() {
    return `
    <div class="ra-mask"></div>
    <div class="card">
        <div class="title-bar">
            <div>
                <h1>◆ RUBY - Phân tích nhân vật ◆</h1>
                <div class="subtitle">Ruby Universal Bot Yield - tiện ích phân tích độc lập</div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;">
                <button id="ra_theme_toggle" class="close-btn" title="Chuyển chế độ tối/sáng">🌙</button>
                <button id="ra_close" class="close-btn">✕ Đóng</button>
            </div>
        </div>

        <div class="mode-tabs">
            <div class="mode-tab player active" data-mode="player">🎮 Người chơi</div>
            <div class="mode-tab scripts" data-mode="scripts">🧩 Script</div>
            <div class="mode-tab creator active" data-mode="creator">🛠️ Người viết</div>
            <div class="mode-tab cardwriter" data-mode="cardwriter">✍️ Viết thẻ</div>
        </div>

        <div class="body">
            <div class="panel-content active" data-panel="player">
                <div class="sub-tabs">
                    <div class="sub-tab active" data-sub="main">📊 Bảng chính</div>
                    <div class="sub-tab" data-sub="presets">🎯 Phương án</div>
                    <div class="sub-tab" data-sub="api">⚙️ Cài đặt API</div>
                    <div class="sub-tab" data-sub="jailbreak">🧩 Jailbreak</div>
                    <div class="sub-tab" data-sub="tags">🏷️ Thẻ chính văn</div>
                    <div class="sub-tab" data-sub="summary">📋 Nguồn tóm tắt</div>
                    <div class="sub-tab" data-sub="archive">📖 Hồ sơ phân tích</div>
                </div>

                <div class="sub-content active" data-subcontent="main" style="padding:16px;">
                    <div class="form-section">
                        <div class="form-header red">■ Trạng thái hệ thống</div>
                        <div class="form-body"><div id="ra_status" class="status-box">Đang kiểm tra...</div></div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ Phương án đang dùng</div>
                        <div class="form-body">
                            <div id="ra_current_preset" class="status-box" style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;"></div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ Chạy phân tích bằng tay</div>
                        <div class="form-body">
                            <div style="margin-bottom:6px;display:flex;gap:16px;flex-wrap:wrap;">
                                <label class="inline" style="cursor:pointer;" title="Chỉ phân tích bằng tay: khi bật, cả hai luồng tự cập nhật theo chu kỳ/đạo diễn đều tạm dừng — phản hồi AI mới không còn tự kích hoạt phân tích, chạy tay đi theo luồng riêng (dấu đọc riêng, không tính vào thống kê đạo diễn). Khi tắt, lịch tự động chạy tiếp từ hiện tại (không chạy bù phần đã dừng), chạy tay quay về chế độ bổ sung (dùng chung tiến độ đọc với luồng tự động)">
                                    <input type="checkbox" id="ra_pure_manual"> <span style="font-size:12px;color:var(--ra-text-3);">Chỉ phân tích bằng tay</span>
                                </label>
                                <label class="inline" style="cursor:pointer;" title="Bỏ qua tầng mới nhất: khi RUBY đọc, phản hồi AI mới nhất (và tin nhắn bạn nhập sau đó) không được đọc cũng không được tính. Tầng mới nhất bị cắt/lỗi sẽ không bị coi là đã phân tích, để dành cho lần sau, tránh tầng hỏng làm bẩn kết quả">
                                    <input type="checkbox" id="ra_ignore_latest"> <span style="font-size:12px;color:var(--ra-text-3);">Bỏ qua tầng mới nhất</span>
                                </label>
                                <span class="inline" title="Vị trí hiển thị: bóng nổi = quả bóng tròn nổi trên màn hình (kéo được); thanh QR = hiện một nút RUBY ở vùng trả lời nhanh phía trên ô nhập (chấm trạng thái + mở bảng, bóng nổi tự ẩn)">
                                    <span style="font-size:12px;color:var(--ra-text-3);">Vị trí hiển thị</span>
                                    <span class="ra-seg" id="ra_entry_mode_seg" role="group" aria-label="Vị trí hiển thị">
                                        <button type="button" class="ra-seg-btn" data-mode="orb">Bóng nổi</button>
                                        <button type="button" class="ra-seg-btn" data-mode="qrbar">Thanh QR</button>
                                    </span>
                                </span>
                            </div>
                            <div id="ra_pure_manual_tip" class="tip" style="margin:0 0 8px;"></div>
                            <div id="ra_manual_buttons" style="display:flex;flex-wrap:wrap;gap:10px;"><span>Đang tải...</span></div>
                            <div style="margin-top:12px;padding:8px 10px;border:1.5px dashed #C41E3A;border-radius:6px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                                <button id="ra_director_reset" class="btn red small">🧹 Xoá kế hoạch đạo diễn và xếp lại</button>
                                <span style="font-size:12px;color:var(--ra-text-3);">Công cụ gỡ lỗi — huỷ kế hoạch đạo diễn hiện tại (mọi nhiệm vụ chờ đều bị huỷ) và để đạo diễn lập lại ngay theo chính văn hiện tại. Dùng khi đạo diễn bị kẹt, kế hoạch bất thường, nhiệm vụ không kích hoạt</span>
                            </div>
                            <div style="margin-top:10px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                                <button id="ra_restore_snapshot" class="btn outline small" title="Khôi phục nội dung có trước khi nhiệm vụ phân tích gần nhất ghi vào mục đầu ra — dùng khi phân tích lỗi ghi đè lên kết quả tốt">⏪ Khôi phục bản chụp trước</button>
                                <span id="ra_restore_snapshot_info" style="font-size:12px;color:var(--ra-text-3);"></span>
                            </div>
                            <div class="tip">Bấm nút để buộc chạy nhiệm vụ phân tích tương ứng, không bị giới hạn theo tầng; chạy tay không làm gián đoạn chu kỳ tự động chạy nền.</div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ Lịch kích hoạt nhiệm vụ</div>
                        <div class="form-body">
                            <div id="ra_schedule" class="status-box">Chưa có nhiệm vụ</div>
                            <div class="tip">⚠️ Tầng chỉ tính tin nhắn AI trả lời, không tính tin nhắn của người dùng</div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ Kiểm tra trạng thái mục</div>
                        <div class="form-body"><div id="ra_entries" class="status-box">Đang kiểm tra...</div></div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="presets" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red">■ Phương án khả dụng</div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:16px;">
                                🎯 <strong>Phương án</strong>: người viết có thể đặt sẵn nhiều bộ cấu hình nhiệm vụ khác nhau, bạn chuyển đổi tuỳ nhu cầu.<br>
                                Sau khi chuyển, nhiệm vụ phân tích sẽ chạy theo thiết lập của phương án mới.
                            </div>
                            <div id="ra_preset_list" style="display:flex;flex-direction:column;gap:12px;"></div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ Chi tiết phương án hiện tại</div>
                        <div class="form-body"><div id="ra_preset_detail" class="status-box"></div></div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="api" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red">■ Kênh API</div>
                        <div class="form-body">
                            <div class="form-row">
                                <span class="form-label">Chọn kênh</span>
                                <select id="ra_api_provider" class="w200">
                                    <option value="main">API chính của SillyTavern (theo kết nối hiện tại)</option>
                                    <option value="deepseek">API chính thức DeepSeek (chỉ cần điền API Key)</option>
                                    <option value="opencode-go">Gói chính thức OpenCode Go</option>
                                    <option value="custom">Endpoint tuỳ chỉnh tương thích OpenAI</option>
                                </select>
                            </div>
                            <div class="form-row" id="ra_api_url_wrap">
                                <span class="form-label">Địa chỉ API</span>
                                <input id="ra_api_url" class="w320" placeholder="https://api.openai.com/v1 hoặc https://api.deepseek.com/beta">
                            </div>
                            <div class="form-row" id="ra_api_key_wrap">
                                <span class="form-label">Khoá API</span>
                                <input id="ra_api_key" class="w320" type="password" placeholder="Chỉ lưu trên máy, không bao giờ xuất theo thẻ nhân vật">
                            </div>
                            <div class="form-row" id="ra_api_model_wrap">
                                <span class="form-label">Tên mô hình</span>
                                <span class="form-value" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                                    <input id="ra_api_model_text" class="w250" placeholder="Ví dụ deepseek-chat / gpt-4o-mini (điền tự do)">
                                    <select id="ra_api_model_select" class="w250 hidden" title="Chọn nhanh từ danh sách đã lấy về; không muốn dùng giá trị trong danh sách thì cứ điền tự do vào ô bên trái"></select>
                                    <button id="ra_api_connect" class="btn outline small">Kết nối/lấy mô hình</button>
                                </span>
                            </div>
                            <div class="form-row">
                                <span class="form-label">Tuỳ chọn</span>
                                <span class="form-value" style="display:flex;gap:16px;flex-wrap:wrap;">
                                    <label class="inline" id="ra_api_stream_label" title="Công tắc này chỉ điều khiển cách gửi yêu cầu của endpoint tuỳ chỉnh; API chính có streaming hay không do chính SillyTavern quyết định theo backend hiện tại, RUBY không can thiệp"><input type="checkbox" id="ra_api_stream" checked> Truyền streaming</label>
                                    <label class="inline" id="ra_api_thinking_label" title="Chỉ điều khiển chế độ suy luận của API chính thức DeepSeek, mặc định tắt (thinking.type=disabled), tích vào thì bật (enabled). Việc này khác với gửi trả reasoning_content; RUBY tự giữ và gửi trả trường suy luận của trợ lý, không cần bật công tắc này để sửa lỗi thiếu trường."><input type="checkbox" id="ra_api_thinking"> Bật chế độ suy luận (DeepSeek)</label>
                                    <label class="inline"><input type="checkbox" id="ra_notify" checked> Thông báo tiến độ phân tích</label>
                                    <label class="inline" title="Điều khiển ẩn/hiện bóng nổi; nếu “Vị trí hiển thị” ở trang Người chơi chọn thanh QR thì hàng nút QR thay thế, công tắc này không có tác dụng"><input type="checkbox" id="ra_orb_show" checked> Hiện bóng nổi</label>
                                </span>
                            </div>
                            <div class="form-row" id="ra_dir_api_wrap" style="flex-direction:column;align-items:stretch;gap:8px;border:1.5px dashed #bbb;border-radius:6px;padding:10px 12px;">
                                <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                                    <label class="inline" id="ra_dir_api_toggle_label" style="font-weight:700;">
                                        <input type="checkbox" id="ra_dir_api_enabled"> 🎬 API đạo diễn riêng
                                    </label>
                                    <span class="director-help" data-help="Đạo diễn là khâu cần mô hình thông minh nhất trong hệ thống — phải hiểu hướng đi của cốt truyện, cân nhắc ưu tiên nhiệm vụ, sắp nhịp kích hoạt. Nhiệm vụ phân tích dùng mô hình rẻ và nhanh vẫn ổn, còn đạo diễn nên đổi sang mô hình suy luận mạnh hơn, chất lượng xếp lịch sẽ tăng rõ. Tích vào thì mặc định chép địa chỉ và khoá của API RUBY hiện tại, chỉ cần chọn lại mô hình; khi cần cũng sửa được địa chỉ/khoá. Cách truyền (streaming hay không) theo hoàn toàn cài đặt API cơ bản của RUBY.">?</span>
                                    <span id="ra_dir_api_hint" class="hidden" style="font-size:11px;color:var(--ra-tone-danger-text);font-weight:700;">⚠ Chế độ đạo diễn đang bật — nên cấu hình API đạo diễn riêng và chọn mô hình mạnh hơn</span>
                                </div>
                                <div id="ra_dir_api_fields" class="hidden" style="display:flex;flex-direction:column;gap:8px;">
                                    <div class="form-row" style="margin:0;">
                                        <span class="form-label">Địa chỉ API</span>
                                        <input id="ra_dir_api_url" class="w320" placeholder="Mặc định = địa chỉ API RUBY hiện tại">
                                    </div>
                                    <div class="form-row" style="margin:0;">
                                        <span class="form-label">Khoá API</span>
                                        <input id="ra_dir_api_key" class="w320" type="password" placeholder="Mặc định = khoá API RUBY hiện tại">
                                    </div>
                                    <div class="form-row" style="margin:0;">
                                        <span class="form-label">Tên mô hình</span>
                                        <span class="form-value" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                                            <input id="ra_dir_api_model_text" class="w250" placeholder="Mặc định = mô hình API RUBY hiện tại (điền tự do)">
                                            <select id="ra_dir_api_model_select" class="w250 hidden" title="Chọn nhanh từ danh sách đã lấy về; không muốn dùng giá trị trong danh sách thì cứ điền tự do vào ô bên trái"></select>
                                            <button id="ra_dir_api_connect" class="btn outline small">Kết nối/lấy mô hình</button>
                                        </span>
                                    </div>
                                </div>
                            </div>
                            <div class="tip" style="margin-top:8px;">
                                💡 <strong>API chính</strong>: đi qua <code>generateRaw</code> gốc của SillyTavern với mô hình đang kết nối, chỉ mượn kênh —<u>không tiêm prompt của preset</u> (prompt chính/jailbreak/thẻ nhân vật/lịch sử chat đều không vào ngữ cảnh), chỉ gửi tin nhắn jailbreak và prompt nhiệm vụ do RUBY tự ráp, cùng cơ chế với prompt im lặng của SillyTavern; tham số tạo của RUBY được ghi đè vào yêu cầu này qua hook sự kiện chính thức.<br>
                                💡 <strong>DeepSeek chính thức</strong>: chọn kênh chính thức xong chỉ cần điền API Key, mặc định dùng <code>deepseek-flash</code>; <strong>OpenCode Go</strong>: chọn kênh gói rồi lấy danh sách mô hình khả dụng, RUBY tự gắn mã phiên theo yêu cầu chính thức. Endpoint tuỳ chỉnh vẫn hỗ trợ giao diện tương thích OpenAI (OpenRouter, GLM...), địa chỉ điền tới phần phiên bản là đủ (ví dụ <code>/v1</code>, <code>/beta</code>).<br>
                                🔒 Cả hai kênh đều là dạng yêu cầu gốc của SillyTavern, chạy nền bất đồng bộ; khoá chỉ lưu trong cài đặt tiện ích trên máy, không vào thẻ nhân vật, worldbook hay mẫu cấu hình.
                            </div>
                        </div>
                    </div>

                    <div class="form-section">
                        <div class="form-header red">■ Đổi nhanh phương án API</div>
                         <div class="form-body">
                             <div class="tip" style="margin-top:0;margin-bottom:10px;">
                                 Lưu một bộ địa chỉ / khoá / mô hình hay dùng rồi áp dụng thẳng ở trang này, API đạo diễn và API Agent. Phương án chỉ lưu trên máy, không ghi vào thẻ nhân vật; đổi phương án không làm thay đổi kết nối gốc của SillyTavern.<br>
                                 Dấu <strong>✔ Đang dùng</strong> trong danh sách chỉ là đánh dấu trạng thái: kênh / địa chỉ / mô hình của phương án này trùng với cài đặt API cơ bản RUBY đang có hiệu lực, không phải nút bấm. Muốn chuyển thật thì bấm “Áp dụng cho RUBY” bên phải.
                             </div>
                             <div class="form-row" style="align-items:center;gap:8px;flex-wrap:wrap;">
                                 <span class="form-label">Tên phương án</span>
                                 <input id="ra_api_profile_name" class="w250" placeholder="Ví dụ: DeepSeek chính / OpenRouter">
                                 <button id="ra_api_profile_save" class="btn red small">💾 Lưu hiện tại thành phương án</button>
                             </div>
                             <div id="ra_api_profiles" class="api-profile-list"></div>
                         </div>
                     </div>

                     <div class="form-section">
                         <div class="form-header red">■ Tham số tạo</div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:10px;">
                                💡 <strong>Mặc định không gửi tham số tạo nào</strong>: API chính theo cài đặt lấy mẫu của preset SillyTavern hiện tại, endpoint tuỳ chỉnh theo mặc định của nhà cung cấp.<br>
                                Khi cần tuỳ chỉnh thì tích công tắc bên dưới; <u>tham số bỏ trống vẫn không được gửi</u>.
                            </div>
                            <div class="form-row">
                                <span class="form-label">Công tắc tham số</span>
                                <label class="inline"><input type="checkbox" id="ra_gen_enable"> Bật tham số tạo tuỳ chỉnh</label>
                            </div>
                            <div class="form-row"><span class="form-label">Temperature</span><input id="ra_gen_temp" class="w100" type="number" step="0.01" min="0" max="2" placeholder="Không gửi"></div>
                            <div class="form-row"><span class="form-label">Top P</span><input id="ra_gen_top_p" class="w100" type="number" step="0.01" min="0.01" max="1" placeholder="Không gửi"></div>
                            <div class="form-row"><span class="form-label">Top K</span><input id="ra_gen_top_k" class="w100" type="number" step="1" min="1" placeholder="Không gửi"></div>
                            <div class="form-row"><span class="form-label">Phạt hiện diện (presence)</span><input id="ra_gen_pp" class="w100" type="number" step="0.01" min="-2" max="2" placeholder="Không gửi"></div>
                            <div class="form-row"><span class="form-label">Phạt tần suất (frequency)</span><input id="ra_gen_fp" class="w100" type="number" step="0.01" min="-2" max="2" placeholder="Không gửi"></div>
                            <div class="form-row">
                                <span class="form-label">Mức suy luận</span>
                                <select id="ra_gen_effort" class="w150">
                                    <option value="">Không gửi</option>
                                    <option value="low">low</option>
                                    <option value="medium">medium</option>
                                    <option value="high">high</option>
                                </select>
                            </div>
                            <div class="btn-row" style="border-top:none;padding-top:0;">
                                <button id="ra_gen_reset" class="btn outline small">Xoá tham số (về mặc định)</button>
                            </div>
                        </div>
                    </div>

                    <div class="tip">💡 Tham số tạo lưu theo tầng cấu hình hiện tại (nhúng trong thẻ/lưu tạm toàn cục); thông tin đăng nhập API chỉ lưu trên máy.</div>
                    <div class="btn-row"><button id="ra_api_save" class="btn red">💾 Lưu cài đặt API</button></div>
                </div>

                <div class="sub-content" data-subcontent="jailbreak" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red">■ Tin nhắn jailbreak tuỳ chỉnh</div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:12px;">
                                💡 Prompt nhiệm vụ luôn được gửi dưới dạng tin nhắn <code>user</code> . Tại đây bạn chỉnh các tin nhắn jailbreak trước và sau nó, vai trò tin nhắn và vị trí tiêm; <code>{{taskType}}</code> tự được thay bằng tên nhiệm vụ hiện tại.<br>🔒 Jailbreak được <strong>lưu toàn cục</strong>, đổi preset/thẻ nhân vật hay nhập mẫu cấu hình đều không ghi đè.
                            </div>
                            <div id="ra_jailbreak_items"></div>
                            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;">
                                <button id="ra_jb_add" class="btn green small">➕ Thêm đoạn chữ</button>
                                <button id="ra_jb_reset" class="btn outline small">Về mặc định</button>
                            </div>
                        </div>
                    </div>
                    <div class="btn-row">
                        <button id="ra_jb_export" class="btn green small">📤 Xuất jailbreak</button>
                        <button id="ra_jb_import" class="btn blue small">📥 Nhập jailbreak</button>
                        <button id="ra_jb_save" class="btn red">💾 Lưu jailbreak</button>
                        <input type="file" id="ra_jb_file_input" accept=".json" style="display:none;">
                    </div>
                </div>

                <div class="sub-content" data-subcontent="tags" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red">■ Thẻ trích chính văn tuỳ chỉnh</div>
                        <div class="form-body">
                            <div class="form-row" style="border-bottom:none;">
                                <span class="form-label">Thêm thẻ</span>
                                <span class="form-value" style="display:flex;gap:8px;">
                                    <input id="ra_new_tag_input" class="w200" placeholder="Nhập tên thẻ (ví dụ story, novel)">
                                    <button id="ra_add_tag_btn" class="btn green small">➕ Thêm</button>
                                </span>
                            </div>
                            <div id="ra_tags_list" style="display:flex;flex-wrap:wrap;gap:8px;min-height:40px;padding:10px;background:var(--ra-tone-plain);border:1px solid var(--ra-border-strong);border-radius:3px;margin-top:10px;"></div>
                            <div class="tip">Thẻ chính văn có sẵn: game, content, maintext, text, body, message. Gặp khối &lt;game&gt; đầy đủ thì ưu tiên chỉ lấy chính văn trong khối, không cần thêm tay; các trường hợp khác thì thẻ tuỳ chỉnh được ưu tiên hơn thẻ mặc định. Thêm xong phải bấm “Lưu thẻ” mới có hiệu lực.</div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ Thẻ loại trừ (dùng chung)</div>
                        <div class="form-body">
                            <div class="form-row" style="border-bottom:none;">
                                <span class="form-label">Loại trừ thẻ</span>
                                <span class="form-value" style="display:flex;gap:8px;">
                                    <input id="ra_new_exclude_tag_input" class="w200" placeholder="Ví dụ: imgthink, image">
                                    <button id="ra_add_exclude_tag_btn" class="btn green small">➕ Thêm</button>
                                </span>
                            </div>
                            <div id="ra_exclude_tags_list" style="display:flex;flex-wrap:wrap;gap:8px;min-height:40px;padding:10px;background:var(--ra-tone-plain);border:1px solid var(--ra-border-strong);border-radius:3px;margin-top:10px;"></div>
                            <div class="tip">RUBY bỏ cả thẻ lẫn nội dung bên trong trước khi đọc chính văn. Áp dụng cho mọi thẻ nhân vật, mọi nhiệm vụ và đạo diễn; “Lọc thẻ” riêng của từng nhiệm vụ vẫn chạy thêm sau đó. Nhập được nhiều thẻ cách nhau bằng dấu phẩy, không cần dấu &lt; &gt;. Tin nhắn trong khung trò chuyện không bị sửa. Thêm xong phải bấm “Lưu thẻ” mới có hiệu lực.</div>
                        </div>
                    </div>
                    <div class="btn-row"><button id="ra_tags_save" class="btn red">💾 Lưu thẻ</button></div>
                </div>

                <div class="sub-content" data-subcontent="summary" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red" style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
                            <span>■ Nguồn tóm tắt</span>
                            <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;font-size:12px;font-weight:400;letter-spacing:0;color:#fff;user-select:none;white-space:nowrap;"
                                   title="Công tắc giới hạn ký tự toàn cục: không tích = giới hạn mặc định 600.000 ký tự (phần vượt bị cắt bỏ ở cuối); tích = không giới hạn, tiêm đủ toàn bộ chính văn. Chỉ áp dụng cho chính văn trò chuyện — mục tham khảo và kết quả phân tích cũ luôn được giữ nguyên">
                                <input type="checkbox" id="ra_unlimited_chars"> ♾️ Không giới hạn ký tự
                            </label>
                        </div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:12px;">
                                Sau khi bật, khi phân tích, <strong>các tầng đã được công cụ tóm tắt xử lý</strong> sẽ được tiêm bằng nội dung tóm tắt thay cho nguyên văn; tầng mới sau mốc tóm tắt vẫn đọc nguyên văn. Vị trí chu kỳ, số tầng, dấu đọc của từng nhiệm vụ <strong>hoàn toàn không bị ảnh hưởng</strong>.
                            </div>
                            <div id="ra_summary_providers"></div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ Cách hoạt động</div>
                        <div class="form-body">
                            <div class="status-box">
                                ① Đọc bản tóm tắt có cấu trúc mà công cụ tóm tắt ghi vào metadata trò chuyện (chỉ đọc, không sửa dữ liệu tóm tắt)<br>
                                ② Các tầng từ dấu đọc → mốc tóm tắt → thay bằng văn bản tóm tắt (khi bật, cửa sổ đọc không còn giới hạn 20 tầng)<br>
                                ③ Mốc tóm tắt → tầng mới nhất → vẫn đọc nguyên văn phần mới<br>
                                ④ “Tóm tắt + chính văn mới” gộp lại mặc định tối đa 600.000 ký tự (có thể tích “♾️ Không giới hạn ký tự” cạnh tiêu đề “■ Nguồn tóm tắt” để tắt); mục tham khảo và tham chiếu kết quả phân tích không bị ảnh hưởng<br>
                                ⑤ Chưa cài công cụ tóm tắt hoặc cuộc trò chuyện chưa có dữ liệu tóm tắt → tự quay về chế độ nguyên văn (có báo trong console)
                            </div>
                        </div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="archive" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red" style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
                            <span>■ Hồ sơ phân tích</span>
                            <button id="ra_archive_open_manager" class="btn outline small" title="Mở tổng quan worldbook hợp nhất, dọn sách cũ, cài đặt bảo vệ và sao lưu khôi phục">🗂️ Quản lý sách hợp nhất</button>
                        </div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:12px;">
                                Đọc worldbook của cuộc trò chuyện hiện tại, hiển thị bản phân tích RUBY theo nhóm <strong>Có mặt / Lịch sử / Cố định</strong>. Chọn một mục rồi bấm “Phân tích” để chạy nhiệm vụ phân tích tương ứng.<br>
                                “Kho sách” hoặc nút góc trên bên phải mở trung tâm quản lý worldbook hợp nhất (tổng quan / dọn sách cũ / cài đặt bảo vệ / sao lưu khôi phục).
                            </div>
                            <div id="ra_archive_view"></div>
                        </div>
                    </div>
                </div>
            </div>

            <div class="panel-content" data-panel="creator">
                <div class="sub-tabs">
                    <div class="sub-tab active" data-sub="refs">📚 Kho tham khảo</div>
                    <div class="sub-tab" data-sub="tasks">📋 Nhiệm vụ</div>
                    <div class="sub-tab" data-sub="marks">🛡️ Bảo vệ định dạng</div>
                    <div class="sub-tab" data-sub="binding">🔗 Gắn nhân vật</div>
                    <div class="sub-tab" data-sub="preset">📦 Nhập/xuất</div>
                    <div class="sub-tab" data-sub="help">❓ Trợ giúp</div>
                </div>

                <div class="sub-content active" data-subcontent="refs" style="padding:16px;">
                    <div class="form-section">
                        <div class="form-header blue">■ Kho mục tham khảo</div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:12px;">
                                Bấm “Quét worldbook nhân vật” để liệt kê mọi từ khoá khả dụng, chia hai nhóm: <strong>đã thêm vào tham khảo</strong> (thu gọn được) và <strong>chưa thêm</strong>. Tích các mục cần dùng rồi lưu, kho tham khảo chỉ giữ các mục được tích, tên biến sẽ tự tạo.<br><br>
                                <strong>📖 Thứ tự ưu tiên đọc:</strong> Ưu tiên đọc bản mới nhất từ <u>worldbook trò chuyện</u>, không có thì quay về <u>worldbook nhân vật</u> để đọc bản gốc.
                            </div>
                            <div id="ra_ref_pool_list"></div>
                            <div style="display:flex;gap:8px;align-items:center;margin-top:12px;padding-top:12px;border-top:1px dashed var(--ra-border-strong);">
                                <button id="ra_scan_refs_btn" class="btn green">🔍 Quét worldbook nhân vật</button>
                                <button id="ra_refs_save" class="btn blue">💾 Lưu kho tham khảo</button>
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ Biến có sẵn của hệ thống</div>
                        <div class="form-body">
                            <div class="status-box">
                                <div><code>{{recentMessages}}</code> → Mỗi nhiệm vụ tự ghi tầng đã đọc, lần sau chỉ đọc tầng mới chưa đọc (kể cả chính văn bị ẩn), mỗi lần tối đa 20 tầng; chính văn mỗi lần mặc định tối đa <strong>600.000 ký tự</strong> (tích “♾️ Không giới hạn ký tự” cạnh tiêu đề trang “Nguồn tóm tắt” để tắt), phần vượt bị cắt bỏ ở cuối</div>
                                <div><code>{{CHAR_NAME}}</code> → Tên nhân vật cấu hình ở trên</div>
                                <div style="margin-top:8px;color:var(--ra-text);">Biến đầu ra của nhiệm vụ: {{task_ID-nhiệm-vụ_Output}} (ví dụ {{task_1_Output}})</div>
                            </div>
                            <div class="tip" style="margin-top:8px;">
                                💡 <strong>Cơ chế đọc phần mới</strong>: mỗi nhiệm vụ phân tích giữ “dấu đọc” riêng (lưu trong metadata trò chuyện).<br>
                                Mỗi lần kích hoạt chỉ đọc <u>tầng mới</u> sau lần trước (kể cả chính văn bị SillyTavern ẩn), đã đọc thì không đọc lại, mỗi lần tối đa 20 tầng gần nhất.<br>
                                ⚠️ Khi chính văn đầu vào một lần vượt <strong>600.000 ký tự</strong> thì dừng, phần còn lại bị bỏ (giữ phần đầu); tích “♾️ Không giới hạn ký tự” cạnh tiêu đề trang “Nguồn tóm tắt” để tắt giới hạn này. Giới hạn chỉ áp dụng cho chính văn trò chuyện — mục tham khảo và kết quả phân tích cũ được giữ nguyên, không bao giờ mất vì cắt.<br>
                                Thoát ra vào lại sẽ đọc tiếp từ dấu đọc; cuộc trò chuyện mới thì đọc 20 tầng gần nhất. Dấu đọc của các nhiệm vụ không ảnh hưởng nhau.
                            </div>
                        </div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="tasks" style="padding:0;display:none;">
                    <div id="ra_director_flip_bar" style="padding:10px 16px 0;display:flex;gap:8px;align-items:center;">
                        <button id="ra_director_flip" class="btn director-flip-btn director-enter" style="flex:1;padding:10px;font-size:14px;font-weight:700;">🎬 Chế độ đạo diễn</button>
                        <span class="director-help" data-help="Chế độ đạo diễn: khi bật, Ruby đóng vai đạo diễn chạy một lần ở vị trí 1 của chu kỳ (sau một phản hồi AI), dựa vào diễn biến cốt truyện, ưu tiên nhiệm vụ và lịch sử 5 chu kỳ gần nhất để xếp vị trí kích hoạt cho từng nhiệm vụ phân tích. Khi đạo diễn xếp lịch, vị trí chu kỳ tĩnh của nhiệm vụ thường bị thay thế; nhiệm vụ đạo diễn đã xếp thì đến điểm là chạy (bỏ qua quét từ khoá). Bấm nút bên trái để vào trang cấu hình đạo diễn.">?</span>
                    </div>
                    <div id="ra_tasks_view">
                    <div id="ra_scheme_tabs" class="scheme-tabs"></div>
                    <div id="ra_scheme_area" class="tasks-flex" style="padding:16px;">
                        <div class="scheme-header">
                            <span style="font-size:14px;">📋</span>
                            <input id="ra_scheme_name_input" placeholder="Tên phương án" value="Phương án mặc định">
                            <div class="scheme-actions">
                                <button id="ra_scheme_activate_btn" title="Đặt làm phương án người chơi đang dùng">🎯 Kích hoạt</button>
                                <button id="ra_scheme_delete_btn" class="danger" title="Xoá phương án này">🗑️ Xoá</button>
                            </div>
                        </div>
                        <div class="cycle-sticky">
                            <div class="cycle-title-row">
                                <span class="cycle-icon">🔄</span>
                                <span class="cycle-title">Chu kỳ phân tích</span>
                                <span class="help-tip" data-tip="Một đường kẻ là một chu kỳ.&#10;Vạch đứng = nhiệm vụ sẽ kích hoạt phân tích,&#10;vị trí = kích hoạt ở phản hồi AI thứ mấy trong chu kỳ.&#10;Mũi tên chạy tới cuối thì quay về vị trí 1">?</span>
                            </div>
                            <div id="ra_cycle_timeline" class="cycle-timeline"><div class="cycle-track"></div></div>
                            <div class="cycle-status-row">
                                <span id="ra_cycle_length_badge" class="cycle-length">Độ dài chu kỳ: - phản hồi AI</span>
                                <span id="ra_cycle_counter_badge" class="cycle-counter" title="Tầng phản hồi AI hiện tại (tính từ lịch sử chat)">Phản hồi AI: -</span>
                            </div>
                        </div>
                        <div class="cycle-fold collapsed">
                            <div class="cycle-fold-header" data-cycle-fold>
                                <span class="fold-arrow">▼</span>
                                <span>📊 Chi tiết chu kỳ và thứ tự chạy nhiệm vụ</span>
                            </div>
                            <div class="cycle-fold-body">
                                <div class="cycle-info">
                                    <div class="cycle-trigger-info">
                                        💡 <strong>Cơ chế kích hoạt (theo sự kiện)</strong>: tiện ích tự vào chế độ theo dõi nền sau khi nạp cuộc trò chuyện, mỗi phản hồi AI hoàn tất sẽ kích hoạt qua sự kiện gốc của SillyTavern.<br>
                                        Vị trí chu kỳ = ((tầng phản hồi AI - 1) % độ dài chu kỳ) + 1, tính trực tiếp, không cần biến đếm. Lỡ kích hoạt thì tự cộng dồn chạy bù.
                                    </div>
                                    <div class="cycle-legend">
                                        <div class="cycle-legend-item"><span class="dot task"></span>Nhiệm vụ phân tích</div>
                                        <div class="cycle-legend-item">🔁 Vòng lặp chu kỳ</div>
                                    </div>
                                    <div id="ra_cycle_task_list" class="cycle-task-list"></div>
                                    <div class="cycle-note">
                                        💡 <strong>Giải thích chu kỳ</strong>: độ dài chu kỳ = vị trí chu kỳ của nhiệm vụ cuối cùng. Hết chu kỳ, bộ đếm vẫn tăng nhưng vị trí quay về 1.<br>
                                        📊 Biến đầu ra của mỗi nhiệm vụ có thể được nhiệm vụ sau tham chiếu (phân tích theo chu kỳ).<br>
                                        ⚠️ “Vị trí chu kỳ” của nhiệm vụ là phản hồi AI thứ mấy trong mỗi chu kỳ sẽ kích hoạt (đếm từ 1).<br>
                                        🔄 <strong>Nhiều nhiệm vụ cùng vị trí</strong>: khi nhiều nhiệm vụ ở cùng vị trí chu kỳ thì lần lượt theo thứ tự <u>gửi yêu cầu API riêng</u> và chạy độc lập, kết quả nhiệm vụ trước có thể được nhiệm vụ sau tham chiếu.
                                    </div>
                                </div>
                            </div>
                        </div>
                        <div class="task-scroll-area">
                            <div class="form-section">
                                <div class="form-header blue">■ Danh sách nhiệm vụ <span style="font-weight:400;font-size:12px;opacity:0.8;"> (không giới hạn)</span></div>
                                <div class="form-body">
                                    <div class="tip" style="margin-top:0;margin-bottom:12px;">
                                        <strong>Vị trí chu kỳ</strong>: kích hoạt ở phản hồi AI thứ mấy trong mỗi chu kỳ (nhận nhiều giá trị, cách nhau bằng dấu phẩy, ví dụ 5,10,15). Độ dài chu kỳ = số lớn nhất trong mọi nhiệm vụ.<br>
                                        💡 <strong>Từ khoá thêm</strong>: thêm từ kích hoạt cho mục đầu ra (ví dụ tên nhân vật), gộp với từ khoá của mục đầu ra.<br>
                                        📄 <strong>Nhiệm vụ thuộc về đâu</strong>: toàn bộ cấu hình lưu trong thẻ nhân vật, nhiệm vụ chỉ có hiệu lực với thẻ này, không cần chỉ định nhân vật riêng.
                                    </div>
                                    <div id="ra_task_slots"></div>
                                    <div id="ra_add_task_area" class="add-task-btn">➕ Thêm nhiệm vụ mới</div>
                                </div>
                            </div>
                        </div>
                        <div class="btn-row" style="margin-top:0;">
                            <button id="ra_tasks_reset" class="btn outline">🗑️ Xoá hết nhiệm vụ</button>
                            <button id="ra_tasks_save" class="btn blue">💾 Lưu phương án hiện tại</button>
                        </div>
                    </div>
                    </div>
                    <div id="ra_director_view" style="display:none;padding:16px;"></div>
                </div>

                <div class="sub-content" data-subcontent="marks" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header red">■ Sơ đồ tiêm (định dạng hiện tại)</div>
                        <div class="form-body">
                            <div id="ra_marks_preview" class="status-box" style="font-family:Consolas,monospace;font-size:14px;word-break:break-all;line-height:1.8;white-space:pre-line;"></div>
                            <div class="tip" style="margin-top:8px;">
                                💡 Thẻ được RUBY ghi vào <strong>chính văn</strong>——<u>mỗi thẻ chiếm một dòng riêng</u> (nhóm trước chính văn xếp theo thứ tự phía trên, nhóm sau xếp theo thứ tự phía dưới), không bao giờ dính cùng dòng với chữ của chính văn; regex vẫn áp dụng lên chính văn như thường lệ.<strong>Ẩn với AI</strong> nhờ một regex bóc thẻ <code>promptOnly</code> trong thẻ nhân vật — “thẻ nằm trong chính văn nhưng không gửi cho AI” (regex trong thẻ <code>regex_scripts</code>: <code>promptOnly: true</code>, thay bằng rỗng). Khi tự đọc để phân tích, RUBY cũng tự bóc các thẻ này.<br>
                                💡 Nối thanh trạng thái cần hai regex: regex hiển thị <code>markdownOnly</code> thay <code>&lt;thẻ&gt;</code> bằng HTML tương ứng; regex ẩn với AI <code>promptOnly</code> thay <code>&lt;thẻ&gt;</code> thay bằng rỗng. RUBY bảo đảm điểm neo luôn tồn tại, không phụ thuộc việc LLM chính có xuất đúng định dạng hay không (bảo vệ định dạng).
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header red">■ Thẻ định dạng (danh sách tự nhóm theo trước chính văn → sau chính văn)</div>
                        <div class="form-body">
                            <div id="ra_marks_list"></div>
                            <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:10px;">
                                <select id="ra_marks_new_position" class="w150" title="Vị trí tiêm">
                                    <option value="head">Trước chính văn</option>
                                    <option value="tail">Sau chính văn</option>
                                </select>
                                <input id="ra_marks_new_tag" class="w250" placeholder="Chữ thường là được, ví dụ: Thanh trạng thái; hỗ trợ giá trị động {{var:tên biến}} (tự bọc dấu ngoặc nhọn)">
                                <input id="ra_marks_new_anchor" class="w250" placeholder="Tuỳ chọn: thẻ neo, ví dụ SceneInfo / report (nhiều ứng viên cách nhau bằng dấu phẩy)" style="max-width:260px;">
                                <select id="ra_marks_new_side" class="w150" title="Vị trí so với dòng neo">
                                    <option value="before">Trước dòng neo</option>
                                    <option value="after">Sau dòng neo</option>
                                </select>
                                <button id="ra_marks_add" class="btn green small">➕ Thêm định dạng</button>
                            </div>
                            <div class="tip" style="margin-top:6px;">
                                💡 v3: điểm neo có điền <strong>thẻ neo</strong> không còn bọc ở đầu/cuối mà chèn vào <code>&lt;thẻ neo&gt;</code> khớp đầu tiên trong chính văn, <strong>trước/sau dòng neo</strong> (nhiều ứng viên thì lấy cái khớp đầu tiên; không khớp cái nào thì quay về vị trí tiêm) — dùng để chèn chính xác thẻ mở/đóng phía trên SceneInfo, report/ledger...<code>{{var:tên biến}}</code> được thay theo biến trò chuyện ngay khi ghi (ví dụ <code>GamePhase type="{{var:_ruby_phase}}"</code>).
                            </div>
                        </div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="binding" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header blue">■ Gắn nhân vật hiện tại</div>
                        <div class="form-body">
                            <div id="ra_binding_status" class="status-box"></div>
                            <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:14px;">
                                <button id="ra_bind_btn" class="btn green">📇 Gắn cấu hình vào thẻ này</button>
                            </div>
                            <div class="tip" style="margin-top:12px;">
                                💡 <strong>Mô hình lấy thẻ làm trung tâm</strong>: cấu hình nhiệm vụ RUBY chỉ đi theo thẻ nhân vật (ghi vào trường <code>data.extensions</code> trong thẻ). Mở thẻ nhân vật rồi thì nhập mẫu hoặc tạo/sửa nhiệm vụ sẽ <strong>tự gắn và ghi vào thẻ nhân vật hiện tại</strong>, xuất/chia sẻ thẻ là mang theo, môi trường khác nhập vào là có hiệu lực.<br>
                                💡 <strong>Nhiệm vụ thuộc về đâu</strong>: cấu hình lưu trọn trong trường <code>data.extensions</code> của thẻ nhân vật, nhiệm vụ chỉ có hiệu lực với thẻ này, không cần chỉ định nhân vật riêng cho nhiệm vụ.<br>
                                ⚠️ Chưa mở thẻ nhân vật thì cấu hình chỉ lưu tạm ở tầng toàn cục (không xuất theo thẻ), hãy mở thẻ rồi mới cấu hình; bộ máy chỉ chạy cấu hình đã gắn thẻ nhân vật.<br>
                                🔒 Khoá API nằm toàn cục trên máy, không liên quan tới việc gắn, không bao giờ bị xuất hay ghi vào thẻ nhân vật.
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ Danh sách nhân vật đã gắn</div>
                        <div class="form-body"><div id="ra_bound_list" class="status-box"></div></div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="preset" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header blue">■ Nhập/xuất mẫu cấu hình</div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:16px;background:var(--ra-tone-ok);border-left-color:#2C5530;">
                                📦 <strong>Cắm vào là chạy</strong>: xuất <strong>toàn bộ phương án</strong> thành tệp mẫu, nhập nhanh để dùng lại ở nhân vật hoặc môi trường khác.<br><br>
                                Nội dung xuất gồm: mọi phương án (kèm kho tham khảo/nhiệm vụ mở đầu/nhiệm vụ phân tích), thẻ chính văn tuỳ chỉnh, cài đặt jailbreak, dấu phương án đang kích hoạt.<br>
                                <strong>Không gồm</strong>: khoá API và mọi thông tin nhạy cảm.
                            </div>
                            <div id="ra_preset_summary" class="status-box" style="margin-bottom:16px;"></div>
                            <div style="display:flex;gap:12px;flex-wrap:wrap;">
                                <button id="ra_preset_export" class="btn green" style="flex:1;min-width:200px;">📤 Xuất mẫu cấu hình</button>
                                <button id="ra_preset_import" class="btn blue" style="flex:1;min-width:200px;">📥 Nhập mẫu cấu hình</button>
                            </div>
                            <input type="file" id="ra_preset_file_input" accept=".json" style="display:none;">
                            <div class="tip" style="margin-top:16px;">
                                ⚠️ Nhập sẽ ghi vào <strong>thẻ nhân vật hiện tại</strong> và ghi đè phương án đã có trong thẻ (chưa mở thẻ nhân vật thì không nhập được); các mục worldbook (prompt, mục đầu ra) phải có sẵn trong worldbook nhân vật.
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ Kiểm tra nhanh</div>
                        <div class="form-body">
                            <div class="tip" style="margin-top:0;margin-bottom:12px;">Nhập cấu hình xong, bấm nút bên dưới để kiểm tra các mục worldbook cần thiết có tồn tại không.</div>
                            <button id="ra_preset_validate" class="btn outline" style="width:100%;">🔍 Kiểm tra mục phụ thuộc</button>
                            <div id="ra_validate_result" class="status-box" style="margin-top:12px;display:none;"></div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ Thông tin mẫu</div>
                        <div class="form-body"><div id="ra_template_info" class="status-box"><span style="color:var(--ra-text-2);">Chưa nạp mẫu</span></div></div>
                    </div>
                </div>

                <div class="sub-content" data-subcontent="help" style="padding:16px;display:none;">
                    <div class="form-section">
                        <div class="form-header blue">■ Kho mục tham khảo là gì?</div>
                        <div class="form-body">
                            <div class="status-box">
                                Kho mục tham khảo cho phép bạn đăng ký các mục worldbook cần đọc. Mỗi mục có một tên biến, trong prompt dùng <code>{{tên biến}}</code> để tham chiếu.<br><br>
                                <strong>Ví dụ:</strong><br>
                                • Từ khoá: Lan_core → tên biến: coreContent<br>
                                • Từ khoá: Chỉ dẫn thẩm mỹ → tên biến: aesthetics<br><br>
                                Rồi viết trong prompt:<br>
                                <code style="display:block;margin-top:8px;padding:8px;background:var(--ra-tone-plain);">Nhân vật tham khảo: {{coreContent}}<br>Chuẩn thẩm mỹ: {{aesthetics}}</code>
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ “Tham chiếu đầu ra nhiệm vụ khác” là gì?</div>
                        <div class="form-body">
                            <div class="status-box">
                                Các nhiệm vụ có thể tham chiếu kết quả của nhau. Ví dụ:<br><br>
                                • Nhiệm vụ 1 (phân tích chuỗi suy nghĩ) chạy ở tầng 10, đầu ra lưu vào {{task_1_Output}}<br>
                                • Nhiệm vụ 2 (cập nhật SFW) chạy ở tầng 20, có thể tích tham chiếu “đầu ra nhiệm vụ 1”<br>
                                • Trong prompt của nhiệm vụ 2, viết {{task_1_Output}} là lấy được kết quả phân tích của nhiệm vụ 1<br><br>
                                <strong>⚠️ Lưu ý:</strong> Nhiệm vụ được tham chiếu phải chạy trước (vị trí chu kỳ nhỏ hơn). Nhiệm vụ cũng có thể tích tham chiếu “chính nó” (kết quả lần trước) để tích luỹ qua các chu kỳ.
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ Quy tắc tính tầng</div>
                        <div class="form-body">
                            <div class="status-box">
                                <strong>Chỉ tính tin nhắn AI trả lời</strong>, tin nhắn người dùng không tính tầng, chính văn AI bị ẩn vẫn được tính (phân tích cần đủ cốt truyện).<br><br>
                                Ví dụ cuộc trò chuyện:<br>
                                Người dùng: Xin chào → không tính<br>
                                AI: Chào bạn → tầng 1<br>
                                Người dùng: Thời tiết hôm nay → không tính<br>
                                AI: Hôm nay trời nắng → tầng 2<br><br>
                                Nhiệm vụ đặt vị trí chu kỳ=10 thì kích hoạt ở phản hồi AI thứ 10 của mỗi chu kỳ.
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ Nhiều nhân vật / nhiều nhiệm vụ cùng vị trí</div>
                        <div class="form-body">
                            <div class="status-box">
                                Không giới hạn số nhiệm vụ, có thể ghép thành mọi kiểu lịch:<br><br>
                                • Nhiệm vụ 1: nhân vật A - phân tích SFW (vị trí 5)<br>
                                • Nhiệm vụ 2: nhân vật B - phân tích SFW (vị trí 5)<br>
                                • Nhiệm vụ 3: nhân vật A - phân tích NSFW (vị trí 10)<br>
                                • Nhiệm vụ 4: nhân vật B - phân tích NSFW (vị trí 10)<br><br>
                                <strong>🔄 Cách chạy nhiều nhiệm vụ cùng vị trí:</strong><br>
                                1. Chạy <u>gửi yêu cầu API riêng</u> theo thứ tự ID nhiệm vụ<br>
                                2. Đầu ra của nhiệm vụ trước được cập nhật ngay, nhiệm vụ sau tham chiếu được luôn<br>
                                3. Xong hết thì lưu chung vào worldbook trò chuyện
                            </div>
                        </div>
                    </div>
                    <div class="form-section">
                        <div class="form-header blue">■ Về an toàn</div>
                        <div class="form-body">
                            <div class="status-box">
                                🔒 Khoá API chỉ lưu trong cài đặt tiện ích trên máy (settings.json), <u>không bao giờ</u> ghi vào thẻ nhân vật, worldbook trò chuyện hay mẫu xuất.<br>
                                🔒 Mọi lệnh gọi phân tích đi qua kênh yêu cầu chính thức của SillyTavern (generateRaw / ChatCompletionService), do máy chủ SillyTavern chuyển tiếp ra ngoài, cùng dạng với tạo chat bình thường, không có đặc trưng client riêng; toàn bộ chạy nền bất đồng bộ.<br>
                                🔒 Cập nhật đi qua kênh chính thức của trình quản lý tiện ích SillyTavern (manifest đã bật tự cập nhật).
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <div class="panel-content" data-panel="cardwriter">
                    <div class="sub-tabs">
                        <div class="sub-tab active" data-sub="cw-main">🖊️ Bảng điều khiển viết thẻ</div>
                    </div>
                    <div class="sub-content active" data-subcontent="cw-main" style="padding:16px;">
                        <div id="ra_agent_controls"></div>
                        <div class="form-section">
                            <div class="form-header blue">■ Trạng thái viết thẻ</div>
                            <div class="form-body"><div id="ra_cw_status" class="status-box">Đang tải...</div></div>
                        </div>
                        <div class="form-section">
                            <div class="form-header blue">■ Điều khiển phiên</div>
                            <div class="form-body">
                                <div style="display:flex;gap:10px;flex-wrap:wrap;">
                                    <button id="ra_cw_start" class="btn green">▶️ Bắt đầu phiên viết thẻ (StepW)</button>
                                    <button id="ra_cw_end" class="btn red">⏹️ Kết thúc phiên</button>
                                    <button id="ra_cw_end_clear" class="btn red">🧹 Kết thúc và xoá mục viết thẻ</button>
                                    <button id="ra_cw_open_book" class="btn outline">📖 Mở 《ruby写卡初稿》</button>
                                    <button id="ra_cw_compose" class="btn green">📦 Hợp thành bằng tay</button>
                                </div>
                                <div class="tip" style="margin-top:10px;">
                                    Bắt đầu phiên rồi, RUBY tiêm quy tắc/nhân cách, lộ trình, bảng số hiệu và chỉ thị của bước hiện tại vào worldbook trò chuyện;
                                    bạn trò chuyện bình thường bằng preset và API của mình, RUBY chỉ theo dõi. Phát hiện thẻ &lt;ruby新条目&gt;/&lt;ruby更新条目&gt; là nhập bản ghi ngay, không tự chuyển bước — mỗi bước đều có thể làm đi làm lại.<br>
                                    📦 Hợp thành bằng tay: kiểm tra ngay danh sách &lt;ruby合成&gt; ở tầng hiện tại (và lịch sử chat) — tầng AI lẫn tầng bạn tự dán đều được, tìm thấy là hiện hộp xác nhận tải. Đã có worldbook thì danh sách có thể tham chiếu mục sẵn có bằng "主世界书:uid" / "聊天世界书:uid" (bỏ trống trường = giữ như cũ), không cần số hiệu bản ghi.
                                </div>
                            </div>
                        </div>
                        <div class="form-section">
                            <div class="form-header blue">■ Quản lý bước</div>
                            <div class="form-body">
                                <div id="ra_cw_steps" style="display:flex;flex-wrap:wrap;gap:8px;"></div>
                                <div class="tip" style="margin-top:8px;">
                                    Bấm thẻ bước để chuyển bằng tay (nhảy/lùi). ✦ = bước hiện tại. Bước tuỳ chọn/công cụ thì chuyển khi cần.
                                </div>
                            </div>
                        </div>
                        <div class="form-section">
                            <div class="form-header blue">■ Tuỳ chọn viết thẻ</div>
                            <div class="form-body">
                                <div style="display:flex;gap:18px;flex-wrap:wrap;margin-bottom:10px;">
                                </div>
                                <label class="checkbox_label"><input id="ra_cw_draft" type="checkbox" checked> Tự ghi bản ghi vào worldbook 《ruby写卡初稿》</label>
                                <label class="checkbox_label"><input id="ra_cw_guide" type="checkbox" checked> Tiêm hướng dẫn bước (ứng với chữ trong bong bóng)</label>
                                <div class="tip" style="margin-top:8px;">
                                    📦 Chế độ bản ghi: AI xuất &lt;ruby新条目&gt; để nhập mới / &lt;ruby更新条目 编号="X"&gt; để ghi đè bản ghi đã có (bảng số hiệu luôn được tiêm nên AI biết phải cập nhật bản nào).<br>
                                    🔁 Không tự chuyển bước: mỗi bước có thể ra nhiều bản, làm kỹ rồi tự chuyển sang bước sau; Step7 (thiết kế nhiệm vụ động) mỗi lần chỉ được chốt một nhiệm vụ.<br>
                                    🏁 Xong hết thì bấm “Hợp thành thẻ nhân vật”: Ruby tổng hợp danh sách để bạn xác nhận, xuất &lt;ruby合成&gt; xong RUBY hỏi ngay có tải xuống không — xác nhận rồi sẽ dọn worldbook trò chuyện thành các mục sạch, tự tạo phương án phân tích RubyAnalyzer và tải JSON thẻ nhân vật v3. Phát hiện thẻ này ở bất kỳ bước nào cũng hiện hộp xác nhận ngay.
                                </div>
                            </div>
                        </div>
                        <div class="form-section">
                            <div class="form-header blue">■ Nhật ký hoạt động</div>
                            <div class="form-body">
                                <div id="ra_cw_log" class="status-box" style="max-height:180px;overflow-y:auto;font-size:12px;"></div>
                            </div>
                        </div>
                        <div class="form-section">
                            <div class="form-header blue">■ Cách hoạt động</div>
                            <div class="form-body">
                                <div class="status-box">
                                    ① Tiêm: quy tắc/nhân cách/lộ trình/bảng số hiệu/chỉ thị bước được tiêm qua worldbook trò chuyện, đi kênh tạo gốc của SillyTavern (preset/API của bạn), RUBY không gửi tin thay bạn.<br>
                                    ② Theo dõi: sau mỗi phản hồi AI sẽ tìm thẻ bản ghi — &lt;ruby新条目&gt; là bản ghi mới / &lt;ruby更新条目 编号="X"&gt; là cập nhật bản ghi X (số hiệu không khớp thì gộp theo độ giống tên nhân vật).<br>
                                    ③ Ghi: phát hiện thẻ → trích yaml → ghi vào 《ruby写卡初稿》: mỗi bước có vị trí và thứ tự mặc định, prompt phân tích đặt trong mục đóng; bảng số hiệu được làm mới theo.<br>
                                    ④ Dừng lại: không tự chuyển bước, mỗi bước có thể ra nhiều bản; tiến độ lưu trong metadata trò chuyện (đổi cuộc trò chuyện không lẫn tiến độ).<br>
                                    ⑤ Hợp thành: phát hiện danh sách JSON &lt;ruby合成&gt; (bước nào cũng được, bản ghi cùng tầng nhập kho trước) → hiện hộp xác nhận → dọn worldbook trò chuyện thành các mục sạch + tự tạo phương án RubyAnalyzer + tải JSON nhân vật v3.
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <div class="panel-content" data-panel="scripts">
                <div class="script-layout">
                    <aside class="script-list-wrap">
                        <div class="form-section">
                            <div class="form-header blue">■ Script của thẻ <span id="ra_script_count"></span></div>
                            <div class="form-body">
                                <div id="ra_script_list"></div>
                                <div class="tip">Tính năng script do module có sẵn của RUBY cung cấp. Thẻ nhân vật chỉ lưu cấu hình và quy tắc regex của module, không chạy mã tuỳ ý trong thẻ.</div>
                            </div>
                        </div>
                    </aside>
                    <main id="ra_script_detail" class="script-detail"></main>
                </div>
            </div>
        </div>
    `;
}

function wireTabs(root) {
    const saved = loadUIState();
    if (saved) {
        Object.assign(ui, { mode: saved.mode || 'player', playerSub: saved.playerSub || 'main', creatorSub: saved.creatorSub || 'refs' });
    }

    const applyMode = (mode) => {
        ui.mode = mode;
        root.querySelectorAll('.mode-tab').forEach((t) => t.classList.toggle('active', t.dataset.mode === mode));
        root.querySelectorAll('.panel-content').forEach((p) => p.classList.toggle('active', p.dataset.panel === mode));
        saveUIState();
    };

    const applySub = (panelEl, sub) => {
        if (!panelEl) return;
        panelEl.querySelectorAll('.sub-tab').forEach((t) => t.classList.toggle('active', t.dataset.sub === sub));
        panelEl.querySelectorAll('.sub-content').forEach((c) => {
            c.style.display = c.dataset.subcontent === sub ? 'block' : 'none';
        });
        if (panelEl.dataset.panel === 'creator') {
            const tasksContent = panelEl.querySelector('.sub-content[data-subcontent="tasks"]');
            if (tasksContent) {
                tasksContent.classList.toggle('tasks-fill', sub === 'tasks');
            }
        }
    };

    root.querySelectorAll('.mode-tab').forEach((tab) => {
        on(tab, 'click', () => {
            applyMode(tab.dataset.mode);
            const panelEl = root.querySelector(`.panel-content[data-panel="${tab.dataset.mode}"]`);
            applySub(panelEl, panelEl.querySelector('.sub-tab.active')?.dataset.sub || panelEl.querySelector('.sub-tab')?.dataset.sub);
            if (tab.dataset.mode === 'creator') requestAnimationFrame(() => renderCycleInfo());
            if (tab.dataset.mode === 'scripts') renderScriptPanel(root);
            if (tab.dataset.mode === 'player') {
                const activeSub = root.querySelector('.panel-content[data-panel="player"] .sub-tab.active')?.dataset.sub;
                if (activeSub === 'archive') void archive.refreshArchiveTab();
            }
            saveUIState();
        });
    });

    root.querySelectorAll('.sub-tab').forEach((tab) => {
        on(tab, 'click', () => {
            const panelEl = tab.closest('.panel-content');
            applySub(panelEl, tab.dataset.sub);
            if (panelEl.dataset.panel === 'player') ui.playerSub = tab.dataset.sub;
            else ui.creatorSub = tab.dataset.sub;
            if (tab.dataset.sub === 'tasks') requestAnimationFrame(() => renderCycleInfo());
            if (tab.dataset.sub === 'archive') void archive.refreshArchiveTab();
            saveUIState();
        });
    });

    applyMode(ui.mode);
    applySub(root.querySelector('.panel-content[data-panel="player"]'), ui.playerSub);
    applySub(root.querySelector('.panel-content[data-panel="creator"]'), ui.creatorSub);
    applySub(root.querySelector('.panel-content[data-panel="cardwriter"]'), root.querySelector('.panel-content[data-panel="cardwriter"] .sub-tab')?.dataset.sub);
}

function renderScriptPanel(root = $(PANEL_ID)) {
    if (!root) return;
    const list = root.querySelector('#ra_script_list');
    const detail = root.querySelector('#ra_script_detail');
    const count = root.querySelector('#ra_script_count');
    if (!list || !detail) return;
    const scripts = getCardScripts();
    const cfg = config.resolveConfig();
    const data = cfg.data;
    const renderedIdentity = config.getCharacterIdentity?.();
    const selected = scripts.find((script) => script.id === ui.scriptId) || scripts[0];
    ui.scriptId = selected?.id || '';
    if (count) count.textContent = `(${scripts.length})`;
    list.innerHTML = scripts.length ? scripts.map((script) => `
        <button type="button" class="script-card ${script.id === ui.scriptId ? 'active' : ''}" data-script-id="${h(script.id)}">
            <strong>${h(script.name)}</strong><small>${h(script.description)}</small>
        </button>`).join('') : '<div class="status-box">Hiện chưa có giao diện script nào được đăng ký.</div>';
    list.querySelectorAll('[data-script-id]').forEach((button) => on(button, 'click', () => {
        ui.scriptId = button.dataset.scriptId;
        renderScriptPanel(root);
    }));
    const registration = getCardScript(ui.scriptId);
    if (!registration) { detail.innerHTML = ''; return; }
    registration.render(detail, {
        data,
        layer: cfg.layer,
        save(mutator) {
            const identity = renderedIdentity;
            if (!identity) return Promise.resolve({ ok: false, message: 'Hãy chọn thẻ nhân vật trước; cấu hình script không lưu vào cài đặt toàn cục.' });
            const currentIdentity = config.getCharacterIdentity?.();
            if (!currentIdentity || currentIdentity.avatar !== identity.avatar) {
                return Promise.resolve({ ok: false, message: 'Thẻ nhân vật đã đổi, hãy mở lại bảng script rồi lưu.' });
            }
            const fresh = config.resolveConfig().data;
            const latest = config.getCharacterIdentity?.();
            if (!latest || identity.avatar !== latest.avatar) {
                return Promise.resolve({ ok: false, message: 'Thẻ nhân vật đã đổi, hãy mở lại bảng script rồi lưu.' });
            }
            fresh.cardScripts ||= {};
            const current = fresh.cardScripts[registration.id] && typeof fresh.cardScripts[registration.id] === 'object'
                ? structuredClone(fresh.cardScripts[registration.id])
                : {};
            mutator(current);
            fresh.cardScripts[registration.id] = current;
            config.saveConfigData(fresh);
            return config.flushCardPersistNow().then(() => {
                const afterFlush = config.getCharacterIdentity?.();
                if (!afterFlush || afterFlush.avatar !== identity.avatar) {
                    return { ok: false, message: 'Thẻ nhân vật đã đổi, hãy mở lại bảng script rồi lưu.' };
                }
                return { ok: true };
            }).catch((error) => ({ ok: false, message: error?.message || 'Ghi lại vào thẻ nhân vật thất bại' }));
        },
    });
}

function wireGlobalInteractions() {
    if (interactionsBound) return;
    interactionsBound = true;

    window.addEventListener('ruby:open-archive-tab', () => {
        openPanel();
        const root = $(PANEL_ID);
        if (!root) return;
        root.querySelector('.mode-tab[data-mode="player"]')?.click();
        root.querySelector('.panel-content[data-panel="player"] .sub-tab[data-sub="archive"]')?.click();
    });

    window.addEventListener('ruby:api-profiles-changed', () => {
        if ($(PANEL_ID)) renderApiProfiles();
    });

    const c = ctx();
    if (c?.eventSource && c?.eventTypes?.CHAT_CHANGED) {
        c.eventSource.on(c.eventTypes.CHAT_CHANGED, () => {
            setTimeout(() => {
                const root = $(PANEL_ID);
                if (root && root.style.display !== 'none' && ui.mode === 'scripts') renderScriptPanel(root);
            }, 0);
        });
    }

    document.addEventListener('click', (e) => {
        const refGroupHeader = e.target?.closest?.('.ref-group-header');
        if (refGroupHeader && !e.target.closest('.help-tip') && !e.target.closest('.ref-scan-cb')) {
            const group = refGroupHeader.closest('.ref-group');
            if (group) {
                e.preventDefault();
                group.classList.toggle('collapsed');
                if (refGroupHeader.dataset.refGroup === 'added') {
                    ui.refAddedCollapsed = group.classList.contains('collapsed');
                }
            }
            return;
        }
        const foldHeader = e.target?.closest?.('.cycle-fold-header');
        if (foldHeader) {
            e.preventDefault();
            foldHeader.closest('.cycle-fold')?.classList.toggle('collapsed');
            return;
        }
        const toggleBtn = e.target?.closest?.('.task-toggle-btn');
        if (toggleBtn) {
            e.preventDefault();
            const card = toggleBtn.closest('.task-card');
            if (!card) return;
            const id = parseInt(toggleBtn.dataset.id, 10);
            if (card.classList.contains('collapsed')) {
                card.classList.remove('collapsed');
                if (Number.isFinite(id)) ui.expandedTasks.add(id);
                toggleBtn.textContent = '▾ Cấu hình';
            } else {
                card.classList.add('collapsed');
                if (Number.isFinite(id)) ui.expandedTasks.delete(id);
                toggleBtn.textContent = '▸ Cấu hình';
            }
        }
    });

    const tipEl = document.createElement('div');
    tipEl.id = 'ra_help_tooltip';
    Object.assign(tipEl.style, {
        position: 'fixed', display: 'none', zIndex: '100000',
        background: '#333', color: '#fff', padding: '8px 12px', borderRadius: '6px',
        fontSize: '12px', lineHeight: '1.6', maxWidth: '260px', whiteSpace: 'pre-wrap',
        boxShadow: '0 4px 14px rgba(0,0,0,.4)', pointerEvents: 'none',
    });
    document.body.appendChild(tipEl);

    const showTip = (el) => {
        const txt = el.getAttribute('data-tip');
        if (!txt) return;
        tipEl.textContent = txt;
        tipEl.style.display = 'block';
        const r = el.getBoundingClientRect();
        let x = Math.round(r.left + r.width / 2 - tipEl.offsetWidth / 2);
        x = Math.max(8, Math.min(x, window.innerWidth - tipEl.offsetWidth - 8));
        let y = Math.round(r.top - tipEl.offsetHeight - 8);
        if (y < 8) y = Math.round(r.bottom + 8);
        tipEl.style.left = `${x}px`;
        tipEl.style.top = `${y}px`;
    };
    const hideTip = () => { tipEl.style.display = 'none'; };

    document.addEventListener('mouseover', (e) => {
        const el = e.target?.closest?.('.help-tip');
        if (el) showTip(el);
    });
    document.addEventListener('mouseout', (e) => {
        if (e.target?.closest?.('.help-tip')) hideTip();
    });
    document.addEventListener('touchstart', (e) => {
        const el = e.target?.closest?.('.help-tip');
        if (el) { e.preventDefault(); showTip(el); } else { hideTip(); }
    }, { passive: false });
}

async function renderStatus(layer, source) {
    const el = $('ra_status');
    if (!el) return;
    const identity = config.getCharacterIdentity();
    const layerText = layer === 'character'
        ? (source === 'card' ? 'Cấu hình nhúng trong thẻ 📇' : 'Gắn nhân vật (kiểu lưu cũ trên máy)')
        : 'Toàn cục (chưa gắn thẻ nhân vật ⚠️)';

    if (!identity) {
        el.innerHTML = `
            <span class="status-warn">⚠ Chưa mở cuộc trò chuyện nhân vật (hoặc đang ở nhóm), bộ máy đang chờ</span><br>
            <span class="status-warn">Cấu hình RUBY lưu trong thẻ nhân vật — hãy mở thẻ rồi mới cấu hình nhiệm vụ, khi lưu sẽ tự gắn vào thẻ hiện tại</span>`;
        return;
    }

    // 无启用任务时不查询聊天世界书，避免打开面板即创建空世界书
    const runnable = hasRunnableTasks();
    let chatBook = '';
    if (runnable) {
        try { chatBook = await worldbook.getChatBookName(); } catch (e) { chatBook = ''; }
    }

    const es = engine.getEngineState();
    const engineLine = es.armed
        ? `<span class="status-ok">🟢 Đang theo dõi nền</span>`
        : (layer === 'character'
            ? '<span class="status-warn">🟡 Chờ: tầng cấu hình hiện tại không có nhiệm vụ nào bật</span>'
            : '<span class="status-warn">🟡 Chờ: cấu hình chưa gắn thẻ nhân vật — lưu thay đổi sẽ tự ghi vào thẻ hiện tại, hoặc sang trang “Gắn nhân vật” để gắn ngay</span>');

    const bookLine = chatBook
        ? `<span style="font-size:12px;color:var(--ra-text-2);">📚 Worldbook trò chuyện RUBY đang gắn: </span><a class="status-ok ra-chat-book-link" style="font-size:12px;cursor:pointer;text-decoration:underline;">${h(chatBook)}</a>`
        : (runnable
            ? `<span style="font-size:12px;color:var(--ra-text-2);">📚 Worldbook trò chuyện RUBY đang gắn: </span><span class="status-warn" style="font-size:12px;">Chưa gắn</span>`
            : `<span style="font-size:12px;color:var(--ra-text-3);">📚 Worldbook trò chuyện RUBY đang gắn: </span><span style="font-size:12px;color:var(--ra-text-3);">Không có nhiệm vụ bật, sẽ không tạo</span>`);

    el.innerHTML = `
        <span class="status-ok">✓ Hệ thống sẵn sàng</span> (tầng cấu hình: ${layerText} · ${h(identity.name)})<br>
        ${engineLine}${es.running ? ' · <span style="color:var(--ra-tone-info-text);">⚙️ Đang chạy phân tích…</span>' : ''}<br>
        <span id="ra_status_counter" style="font-size:12px;color:var(--ra-text-2);"></span><br>
        ${bookLine}
        ${es.lastError ? `<br><span class="status-err">Lỗi lần trước: ${h(es.lastError)}</span>` : ''}`;

    renderStatusCounter(es);
    const bookLink = el.querySelector('.ra-chat-book-link');
    if (bookLink) on(bookLink, 'click', () => openChatBook(chatBook));
}

function renderStatusCounter(es) {
    const counter = $('ra_status_counter');
    if (!counter) return;
    counter.textContent = `Phản hồi AI: ${es.aiCount} tầng · Vị trí chu kỳ: ${es.position}/${es.cycleLength || '-'}${es.lastRunSummary ? ` · Lần chạy trước: ${es.lastRunSummary}` : ''}`;
}

/** 点击聊天世界书：关闭 RUBY 面板 → 打开世界/知识书抽屉 → 自动选中绑定的聊天世界书。
 *  复刻 ST 官方 openWorldInfoEditor 的实现（getContext 未暴露该函数，
 *  但 ST 的「Chat Lore」按钮点击时内部就是调它）。 */
function openChatBook(bookName) {
    if (!bookName) return;
    closePanel();
    const jq = window.jQuery || window.$;
    if (!jq) return;
    try {
        // 1. 打开 WI 抽屉（若当前未显示）
        if (!jq('#WorldInfo').is(':visible')) {
            jq('#WIDrawerIcon').trigger('click');
        }
        // 2. 按书名在 world_names 中的索引选中同名世界书
        const names = ctx()?.getWorldInfoNames?.() || [];
        const index = names.indexOf(bookName);
        if (index >= 0) {
            jq('#world_editor_select').val(index).trigger('change');
        }
    } catch (e) {
        console.warn('[RUBY] open chat book failed:', bookName, e?.message || e);
    }
}

function renderPresetDisplay(data, layer) {
    const el = $('ra_current_preset');
    if (!el) return;
    const preset = config.getActivePreset(data);
    const taskCount = (preset.tasks || []).filter((t) => t.enabled).length;
    el.innerHTML = `
        <div style="flex:1;">
            <div style="font-weight:700;font-size:16px;color:var(--ra-tone-info-text);">📌 ${h(preset.name || 'Phương án mặc định')}</div>
            <div style="font-size:12px;color:var(--ra-text-2);margin-top:4px;">${taskCount > 0 ? `${taskCount} nhiệm vụ phân tích` : 'Chưa có cấu hình nhiệm vụ'}${layer !== 'character' ? ' · <span style="color:var(--ra-tone-warn-text);">⚠️ Chưa gắn thẻ nhân vật</span>' : ''}</div>
        </div>
        <button class="btn outline small ra-switch-btn">🔄 Đổi phương án</button>`;
    on(el.querySelector('.ra-switch-btn'), 'click', () => {
        const panelEl = document.querySelector('.panel-content[data-panel="player"]');
        panelEl?.querySelectorAll('.sub-tab').forEach((t) => t.classList.toggle('active', t.dataset.sub === 'presets'));
        panelEl?.querySelectorAll('.sub-content').forEach((c) => {
            c.style.display = c.dataset.subcontent === 'presets' ? 'block' : 'none';
        });
    });
}

/** 纯手动分析开关：勾选态与模式说明小字跟随本机 UI 偏好 */
function syncPureManualUi() {
    const box = $('ra_pure_manual');
    if (box) box.checked = !!config.getUi().pureManualRun;
    const tip = $('ra_pure_manual_tip');
    if (tip) {
        tip.textContent = box?.checked
            ? 'Đã bật: tự cập nhật theo chu kỳ/đạo diễn đang tạm dừng — chỉ phân tích khi bạn bấm nút bên dưới (dấu đọc riêng, không tính thống kê đạo diễn); tắt công tắc thì lịch tự động chạy tiếp từ hiện tại'
            : 'Đã tắt: tự cập nhật theo chu kỳ/đạo diễn chạy bình thường, chạy tay là chế độ bổ sung (dùng chung tiến độ đọc với luồng tự động)';
    }
}

/** 忽略最新一层开关：勾选态跟随本机 UI 偏好 */
function syncIgnoreLatestUi() {
    const box = $('ra_ignore_latest');
    if (box) box.checked = !!config.getUi().ignoreLatestFloor;
}

/** 显示位置分段开关：悬浮球 / QR栏 */
function syncEntryModeUi() {
    const seg = $('ra_entry_mode_seg');
    if (!seg) return;
    const mode = String(config.getUi().entryMode || 'orb').toLowerCase() === 'qrbar' ? 'qrbar' : 'orb';
    seg.querySelectorAll('.ra-seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.mode === mode);
    });
}

/** 快照恢复区：显示最近一次分析写入前的输出快照状态 */
function syncSnapshotUi() {
    const btn = $('ra_restore_snapshot');
    const info = $('ra_restore_snapshot_info');
    if (!btn || !info) return;
    const snap = getLastOutputSnapshot();
    if (!snap) {
        btn.disabled = true;
        info.textContent = 'Chưa có bản chụp — mỗi lần phân tích ghi đầu ra sẽ tự lưu kết quả trước đó';
        return;
    }
    btn.disabled = false;
    const time = snap.at ? new Date(snap.at).toLocaleString() : 'không rõ thời gian';
    info.textContent = `Có thể khôi phục: kết quả của “${snap.taskName}” trước lần ghi lúc ${time} (${snap.content.length} ký tự)`;
}

function renderManualButtons(data, layer) {
    const el = $('ra_manual_buttons');
    if (!el) return;
    syncPureManualUi();
    syncIgnoreLatestUi();
    syncEntryModeUi();
    syncSnapshotUi();
    const preset = config.getActivePreset(data);
    const identity = config.getCharacterIdentity();

    if (!identity) {
        el.innerHTML = '<span style="color:var(--ra-text);font-size:14px;">Hãy mở cuộc trò chuyện nhân vật trước</span>';
        return;
    }
    if (layer !== 'character') {
        el.innerHTML = '<span class="status-warn">⚠ Cấu hình chưa gắn thẻ nhân vật — vào trang “Gắn nhân vật” ở trang Người viết để gắn rồi chạy (lưu thay đổi cũng tự gắn vào thẻ hiện tại)</span>';
        return;
    }

    const buttons = [];
    if (preset.startupTask?.enabled && scheduler.taskMatchesCharacter(preset.startupTask, identity)) {
        buttons.push(`<button class="btn green" data-run="startup">${h(preset.startupTask.displayName || 'Phân tích mở đầu')}</button>`);
    }
    for (const task of preset.tasks || []) {
        if (task.enabled && scheduler.taskMatchesCharacter(task, identity)) {
            buttons.push(`<button class="btn green" data-run="task" data-id="${task.id}">${h(task.displayName || `Nhiệm vụ #${task.id}`)}</button>`);
        }
    }
    if (buttons.length > 1) {
        buttons.push(`<button class="btn blue" data-run="all">▶ Chạy tất cả</button>`);
    }
    // 导演排期手动执行：与创作者导演页同一入口（engine.forceRun('director')），立即重新规划本周期
    const dirEnabled = !!preset.director?.enabled;
    buttons.push(`<button class="btn red" data-run="director"${dirEnabled ? '' : ' disabled title="Chưa bật chế độ đạo diễn — bật ở bảng đạo diễn trong trang Người viết để dùng"'}>🎬 Đạo diễn xếp lịch</button>`);

    el.innerHTML = buttons.join('') || '<span style="color:var(--ra-text);font-size:14px;">Chưa có nhiệm vụ nào bật</span>';
    el.querySelectorAll('[data-run]').forEach((btn) => {
        on(btn, 'click', async () => {
            const kind = btn.dataset.run;
            const id = parseInt(btn.dataset.id, 10);
            closePanel();
            try {
                await engine.forceRun(kind, id, { pureManual: !!config.getUi().pureManualRun });
            } catch (e) {
                window.toastr?.error?.(e.message || 'Chạy thất bại', '', { timeOut: 6000 });
            }
        });
    });
}

function renderSchedule(data, layer) {
    const el = $('ra_schedule');
    if (!el) return;
    const preset = config.getActivePreset(data);
    const identity = config.getCharacterIdentity();
    const lines = [];

    if (!identity) {
        el.innerHTML = '<span style="color:var(--ra-text);">Hãy mở cuộc trò chuyện nhân vật trước</span>';
        return;
    }
    if (layer !== 'character') {
        el.innerHTML = '<span class="status-warn">⚠ Cấu hình chưa gắn thẻ nhân vật, nhiệm vụ sẽ không tự chạy — lưu thay đổi sẽ tự gắn vào thẻ hiện tại</span>';
        return;
    }

    // 纯手动分析开启：自动调度暂停，时间表不再生效——醒目提示，避免对着表等触发
    if (config.getUi().pureManualRun) {
        el.innerHTML = '<span class="status-warn">⏸ Đang bật chỉ phân tích bằng tay: tự cập nhật theo chu kỳ/đạo diễn đã tạm dừng — lịch nhiệm vụ tạm không có hiệu lực, chỉ phân tích khi bấm nút “Chạy phân tích bằng tay”</span>';
        return;
    }

    // 导演模式：任务触发时间表动态跟随导演计划（图表化，与创作者面板时间线同源）
    const ds = engine.getEngineState()?.director;
    if (ds?.enabled) {
        const c = ctx();
        const parts = buildDirectorCycleParts(ds, c ? countAiReplies(c.chat) : 0);
        el.innerHTML = parts.waiting
            ? `<div style="text-align:center;padding:10px;color:var(--ra-text-2);">${h(parts.waitNote)}</div>`
            : `<div style="font-size:12px;font-weight:600;color:var(--ra-text-2);margin-bottom:6px;">${h(parts.badge)} | ${h(parts.counter)}</div>${parts.track}${parts.list}`;
        return;
    }

    if (preset.startupTask?.enabled && scheduler.taskMatchesCharacter(preset.startupTask, identity)) {
        const positions = scheduler.startupPositions(preset.startupTask).join(',');
        lines.push(`<div>📌 Vị trí <strong>${positions}</strong> → ${h(preset.startupTask.displayName || 'Phân tích mở đầu')}</div>`);
    }
    const enabled = (preset.tasks || []).filter((t) => t.enabled && scheduler.taskMatchesCharacter(t, identity));
    enabled.sort((a, b) => (activePositionsOf(a)[0] || 0) - (activePositionsOf(b)[0] || 0));
    for (const task of enabled) {
        lines.push(`<div>📌 Vị trí <strong>${activePositionsOf(task).join(',') || '?'}</strong> → ${h(task.displayName || `Nhiệm vụ #${task.id}`)}</div>`);
    }
    el.innerHTML = lines.length ? lines.join('') : '<span style="color:var(--ra-text);">Chưa có cấu hình nhiệm vụ</span>';
}

async function checkEntryStatus(data) {
    const el = $('ra_entries');
    if (!el) return;
    const preset = config.getActivePreset(data);
    const entries = [];
    for (const ref of preset.referencePool || []) {
        if (ref.entryKey) entries.push({ key: ref.entryKey, label: ref.label || ref.varName, type: 'Tham khảo' });
    }
    for (const task of preset.tasks || []) {
        if (task.promptKey) entries.push({ key: task.promptKey, label: `Prompt ${task.displayName || `Nhiệm vụ #${task.id}`}`, type: 'Prompt' });
    }

    if (entries.length === 0) {
        el.innerHTML = '<span style="color:var(--ra-text);">Chưa có mục nào được cấu hình</span>';
        return;
    }

    try {
        const charBook = await worldbook.getCharBookName();
        if (!charBook) {
            el.innerHTML = '<span class="status-warn">⚠ Không tìm thấy worldbook nhân vật</span>';
            return;
        }
        const results = [];
        for (const e of entries.slice(0, 12)) {
            const found = await worldbook.entryExists(charBook, e.key);
            results.push(`<span class="${found ? 'status-ok' : 'status-warn'}">${found ? '✓' : '⚠'} [${e.type}] ${h(e.label)}</span>`);
        }
        el.innerHTML = results.join('<br>')
            + (entries.length > 12 ? `<br><span style="color:var(--ra-text);">...còn ${entries.length - 12} mục</span>` : '')
            + '<div style="margin-top:8px;font-size:12px;color:var(--ra-text-2);">💡 Chỉ kiểm tra mục tham khảo và prompt. Mục đầu ra sẽ tự tạo trong worldbook trò chuyện khi chạy phân tích, không cần có sẵn.</div>';
    } catch (e) {
        el.innerHTML = `<span class="status-err">Kiểm tra thất bại: ${h(e.message)}</span>`;
    }
}

function renderPresetList(data) {
    const el = $('ra_preset_list');
    if (!el) return;
    const presets = data.presets || [];
    const activeId = data.activePresetId;

    if (presets.length === 0) {
        el.innerHTML = '<span style="color:var(--ra-text-2);">Chưa có phương án nào</span>';
        return;
    }

    el.innerHTML = presets.map((preset) => {
        const isActive = preset.id === activeId;
        const taskCount = (preset.tasks || []).filter((t) => t.enabled).length;
        return `
        <div class="preset-card ${isActive ? 'active' : ''}" data-id="${h(preset.id)}">
            <div style="display:flex;align-items:center;gap:10px;">
                <span style="font-size:20px;">${isActive ? '✅' : '⭕'}</span>
                <div style="flex:1;">
                    <div class="preset-name ${isActive ? 'active' : ''}">${h(preset.name || 'Phương án chưa đặt tên')}</div>
                    <div class="preset-desc">${preset.description ? h(preset.description) : ''}</div>
                    <div class="preset-meta">${taskCount > 0 ? `📋 ${taskCount} nhiệm vụ phân tích` : '⚠️ Chưa có nhiệm vụ'}</div>
                </div>
                ${isActive ? '<span style="background:#2C5530;color:#fff;padding:4px 10px;border-radius:12px;font-size:11px;font-weight:600;">Đang dùng</span>' : '<span class="preset-switch-hint">Bấm để chuyển →</span>'}
            </div>
        </div>`;
    }).join('');

    el.querySelectorAll('.preset-card').forEach((card) => {
        on(card, 'click', async () => {
            const presetId = card.dataset.id;
            if (presetId === data.activePresetId) return;
            const target = presets.find((p) => p.id === presetId);
            if (!window.confirm(`Chuyển sang phương án “${target?.name || presetId}”?`)) return;
            withConfigData((d) => { d.activePresetId = presetId; });
            window.toastr?.success?.('Đã chuyển phương án');
            reinitEngineIfNeeded();
            refreshAll();
        });
    });

    renderPresetDetail(data, activeId);
}

function renderPresetDetail(data, presetId) {
    const el = $('ra_preset_detail');
    if (!el) return;
    const preset = data.presets.find((p) => p.id === presetId);
    if (!preset) {
        el.innerHTML = '<span style="color:var(--ra-text-2);">Không tìm thấy phương án</span>';
        return;
    }
    const enabled = (preset.tasks || []).filter((t) => t.enabled)
        .sort((a, b) => (activePositionsOf(a)[0] || 0) - (activePositionsOf(b)[0] || 0));
    let html = `<div style="font-weight:700;font-size:15px;margin-bottom:10px;">📋 ${h(preset.name)}</div>`;
    for (const task of enabled) {
        html += `<div style="padding:6px 0;border-bottom:1px dashed var(--ra-border);">📌 Vị trí ${activePositionsOf(task).join(',') || '?'} → ${h(task.displayName || `Nhiệm vụ #${task.id}`)}</div>`;
    }
    if (enabled.length === 0) html += '<div style="color:var(--ra-text-2);padding:10px 0;">Chưa có cấu hình nhiệm vụ</div>';
    el.innerHTML = html;
}

function apiPresetForConfig(apiCfg) {
    if (apiCfg.provider !== 'custom') return 'main';
    if (ai.isDeepSeekUrl(apiCfg.url)) return 'deepseek';
    if (ai.isOpenCodeGoUrl(apiCfg.url)) return 'opencode-go';
    return 'custom';
}

function storedApiProvider(selection) {
    return selection === 'main' ? 'main' : 'custom';
}

function apiProfileSummary(profile) {
    if (profile.provider === 'main') return 'API chính của SillyTavern (theo kết nối hiện tại)';
    if (ai.isDeepSeekUrl(profile.url)) return `DeepSeek chính thức · ${profile.model || 'deepseek-flash'}`;
    if (ai.isOpenCodeGoUrl(profile.url)) return `OpenCode Go · ${profile.model || 'chưa chọn mô hình'}`;
    const endpoint = profile.url || 'chưa điền địa chỉ';
    return `${endpoint}${profile.model ? ` · ${profile.model}` : ''}`;
}

function renderApiProfiles() {
    const el = $('ra_api_profiles');
    if (!el) return;
    const profiles = config.getApiProfiles();
    if (!profiles.length) {
        el.innerHTML = '<div class="api-profile-empty">Chưa lưu phương án API nào. Hãy điền thông tin kết nối ở trên rồi bấm “Lưu hiện tại thành phương án”.</div>';
        return;
    }
    const current = config.getApiConfig();
    const same = (p, target) => p.provider === target.provider
        && p.url === String(target.url || '').trim().replace(/\/+$/, '')
        && p.model === String(target.model || '').trim()
        && p.thinkingEnabled === (target.thinkingEnabled === true);
    el.innerHTML = profiles.map((p) => `
        <div class="api-profile-row" data-api-profile-id="${h(p.id)}">
            <div class="api-profile-main">
                <strong>${h(p.name)}</strong>
                <span>${h(apiProfileSummary(p))}</span>
            </div>
            <div class="api-profile-actions">
                ${same(p, current) ? '<span class="api-profile-active" title="Kênh, địa chỉ và mô hình của phương án này trùng khớp với cài đặt API cơ bản RUBY đang có hiệu lực">✔ Đang dùng</span>' : ''}
                <button type="button" class="btn outline small" data-api-profile-action="base" data-api-profile-id="${h(p.id)}">Áp dụng cho RUBY</button>
                <button type="button" class="btn outline small" data-api-profile-action="director" data-api-profile-id="${h(p.id)}">Áp dụng cho đạo diễn</button>
                <button type="button" class="btn red small" data-api-profile-action="delete" data-api-profile-id="${h(p.id)}">Xoá</button>
            </div>
        </div>`).join('');
}

export function applyApiProfile(profile, target) {
    if (!profile) return;
    if (profile.provider === 'custom' && !profile.url) {
        window.toastr?.warning?.(`Phương án “${profile.name}” thiếu địa chỉ API, chưa áp dụng`);
        return;
    }
    if (target === 'director') {
        config.saveDirectorApiConfig({ enabled: true, provider: profile.provider, url: profile.provider === 'custom' ? profile.url : '', key: profile.provider === 'custom' ? profile.key : '', model: profile.provider === 'custom' ? profile.model : '', thinkingEnabled: profile.thinkingEnabled === true });
        loadApiTab(config.resolveConfig().data);
        window.toastr?.success?.(`Đã áp dụng “${profile.name}” cho API đạo diễn`);
        return;
    }
    config.saveApiConfig({
        provider: profile.provider,
        url: profile.url,
        key: profile.key,
        model: profile.model,
        stream: profile.stream !== false,
        thinkingEnabled: profile.thinkingEnabled === true,
        cache: [],
    });
    loadApiTab(config.resolveConfig().data);
    window.dispatchEvent(new CustomEvent('ruby:ui-changed'));
    window.dispatchEvent(new CustomEvent('ruby:qrbar-refresh'));
    window.toastr?.success?.(`Đã chuyển sang phương án API “${profile.name}”`);
}

export function saveCurrentApiProfile() {
    const nameInput = $('ra_api_profile_name');
    const name = String(nameInput?.value || '').trim();
    if (!name) {
        window.toastr?.warning?.('Hãy điền tên phương án trước');
        nameInput?.focus();
        return;
    }
    const current = {
        provider: storedApiProvider($('ra_api_provider')?.value || 'main'),
        url: $('ra_api_url')?.value.trim() || '',
        key: $('ra_api_key')?.value.trim() || '',
        model: $('ra_api_model_text')?.value.trim() || '',
        stream: !!$('ra_api_stream')?.checked,
        thinkingEnabled: !!$('ra_api_thinking')?.checked,
    };
    if (current.provider === 'custom' && !current.url) {
        window.toastr?.warning?.('Hãy điền địa chỉ API rồi mới lưu phương án');
        $('ra_api_url')?.focus();
        return;
    }
    const existing = config.getApiProfiles().find((p) => p.name === name);
    config.saveApiProfile({
        ...(existing || {}),
        name,
        ...current,
    });
    nameInput.value = '';
    renderApiProfiles();
    window.dispatchEvent(new CustomEvent('ruby:api-profiles-changed'));
    window.toastr?.success?.(`Đã lưu phương án API “${name}”`);
}

/** 模型下拉选项：头部占位项提示可自由填写，正文为拉取到的模型列表 */
function buildModelOptions(models) {
    const header = '<option value="">— Chọn từ danh sách / điền tự do —</option>';
    return header + models.map((id) => `<option value="${h(id)}">${h(id)}</option>`).join('');
}

/** 把下拉选中态同步到当前模型值：在列表内选中对应项，否则停在头部占位项（保留输入框自定义值） */
function syncModelSelectValue(select, models, value) {
    select.value = models.includes(value) ? value : '';
}

function loadApiTab(data) {
    renderApiProfiles();
    const apiCfg = config.getApiConfig();
    const uiCfg = config.getUi();
    const providerSel = $('ra_api_provider');
    if (!providerSel) return;

    providerSel.value = apiPresetForConfig(apiCfg);
    $('ra_api_url').value = apiCfg.url || '';
    $('ra_api_key').value = apiCfg.key || '';
    $('ra_api_stream').checked = apiCfg.stream !== false;
    $('ra_api_thinking').checked = apiCfg.thinkingEnabled === true;
    $('ra_notify').checked = uiCfg.notify !== false;
    $('ra_orb_show').checked = !uiCfg.orbHidden;

    // 独立导演API（玩家侧全局设置）：勾选高亮提醒 + 字段水合
    const dirApi = config.getDirectorApiConfig();
    $('ra_dir_api_enabled').checked = !!dirApi.enabled;
    $('ra_dir_api_url').value = dirApi.url || '';
    $('ra_dir_api_key').value = dirApi.key || '';
    $('ra_dir_api_model_text').value = dirApi.model || '';
    const dirModelSelect = $('ra_dir_api_model_select');
    if (Array.isArray(apiCfg.cache) && apiCfg.cache.length > 0 && dirApi.enabled) {
        dirModelSelect.innerHTML = buildModelOptions(apiCfg.cache);
        syncModelSelectValue(dirModelSelect, apiCfg.cache, dirApi.model || apiCfg.model || '');
    } else if (!Array.isArray(apiCfg.cache) || apiCfg.cache.length === 0) {
        dirModelSelect.innerHTML = '';
    }
    syncDirectorApiUi();
    updateDirectorApiHighlight();

    const modelSelect = $('ra_api_model_select');
    const modelText = $('ra_api_model_text');
    if (Array.isArray(apiCfg.cache) && apiCfg.cache.length > 0) {
        modelSelect.innerHTML = buildModelOptions(apiCfg.cache);
        syncModelSelectValue(modelSelect, apiCfg.cache, apiCfg.model || '');
    }
    modelText.value = apiCfg.model || '';
    if (providerSel.value === 'deepseek' && !modelText.value) {
        modelText.value = 'deepseek-flash';
        config.saveApiConfig({ model: modelText.value });
    }

    const gen = data.gen || {};
    $('ra_gen_temp').value = gen.temperature ?? '';
    $('ra_gen_top_p').value = gen.top_p ?? '';
    $('ra_gen_top_k').value = gen.top_k ?? '';
    $('ra_gen_pp').value = gen.presence_penalty ?? '';
    $('ra_gen_fp').value = gen.frequency_penalty ?? '';
    $('ra_gen_effort').value = gen.reasoning_effort || '';

    const genInputs = ['ra_gen_temp', 'ra_gen_top_p', 'ra_gen_top_k', 'ra_gen_pp', 'ra_gen_fp', 'ra_gen_effort'];
    const syncGenEnabled = () => {
        const enabled = !!$('ra_gen_enable').checked;
        genInputs.forEach((id) => { $(id).disabled = !enabled; });
    };
    $('ra_gen_enable').checked = gen.enabled === true;
    syncGenEnabled();
    $('ra_gen_enable').onchange = syncGenEnabled;

    const syncProviderUi = () => {
        const isCustom = providerSel.value !== 'main';
        const hasFixedUrl = providerSel.value === 'deepseek' || providerSel.value === 'opencode-go';
        $('ra_api_url_wrap').classList.toggle('hidden', !isCustom || hasFixedUrl);
        $('ra_api_key_wrap').classList.toggle('hidden', !isCustom);
        $('ra_api_connect').classList.toggle('hidden', !isCustom);
        $('ra_api_stream_label')?.classList.toggle('hidden', !isCustom);
        $('ra_api_thinking_label')?.classList.toggle('hidden', !isCustom);
        // 输入框常驻（模型名真值来源，可自由填写）；下拉仅在已拉取到列表时作为快捷选择出现
        modelText.classList.toggle('hidden', !isCustom);
        modelSelect.classList.toggle('hidden', !isCustom || !modelSelect.options.length);
    };
    let activeApiPreset = providerSel.value;
    syncProviderUi();
    providerSel.onchange = () => {
        const previous = activeApiPreset;
        const selection = providerSel.value;
        if (selection === 'deepseek') {
            $('ra_api_url').value = 'https://api.deepseek.com/v1';
            modelText.value = 'deepseek-flash';
            modelSelect.innerHTML = '';
            if (previous !== 'deepseek') $('ra_api_key').value = '';
        } else if (selection === 'opencode-go') {
            $('ra_api_url').value = 'https://opencode.ai/inference/go/openai/v1';
            if (previous !== 'opencode-go') {
                modelText.value = '';
                $('ra_api_key').value = '';
            }
            modelSelect.innerHTML = '';
        } else if (selection === 'custom' && (previous === 'deepseek' || previous === 'opencode-go')) {
            $('ra_api_url').value = 'https://api.openai.com/v1';
            modelText.value = '';
            $('ra_api_key').value = '';
            modelSelect.innerHTML = '';
        }
        activeApiPreset = selection;
        syncProviderUi();
        if (selection === 'custom' && !$('ra_api_url').value.trim()) {
            $('ra_api_url').value = 'https://api.openai.com/v1';
        }
        config.saveApiConfig({
            provider: storedApiProvider(selection),
            ...(selection !== 'main' ? { url: $('ra_api_url').value.trim(), key: $('ra_api_key').value, model: modelText.value.trim(), cache: [] } : {}),
        });
    };
    $('ra_api_url').onchange = () => {
        providerSel.value = 'custom';
        activeApiPreset = 'custom';
        syncProviderUi();
        config.saveApiConfig({ provider: 'custom', url: $('ra_api_url').value.trim() });
    };
    $('ra_api_thinking').onchange = () => {
        config.saveApiConfig({ thinkingEnabled: $('ra_api_thinking').checked });
        renderApiProfiles();
    };
    modelSelect.onchange = () => {
        const chosen = modelSelect.value || '';
        if (!chosen) return; // 头部占位项：不动输入框的自定义值
        modelText.value = chosen;
        config.saveApiConfig({ provider: storedApiProvider(providerSel.value), model: chosen });
        window.toastr?.success?.('Đã chọn mô hình');
    };
    modelText.onchange = () => {
        // 自由填写：失焦/回车即保存；若恰好在已拉取列表中，同步下拉选中态
        const value = modelText.value.trim();
        config.saveApiConfig({ provider: storedApiProvider(providerSel.value), model: value });
        if (Array.isArray(config.getApiConfig().cache)) {
            syncModelSelectValue(modelSelect, config.getApiConfig().cache, value);
        }
    };
}

/** 独立导演API字段展开/收起 */
function syncDirectorApiUi() {
    const enabled = !!$('ra_dir_api_enabled')?.checked;
    $('ra_dir_api_fields')?.classList.toggle('hidden', !enabled);
}

/** 高亮提醒：导演模式启用但未配置独立导演API时，勾选框区域醒目提醒（提倡换智商更高的模型） */
function updateDirectorApiHighlight() {
    const wrap = $('ra_dir_api_wrap');
    if (!wrap) return;
    const directorEnabled = !!engine.getEngineState()?.director?.enabled;
    const configured = !!config.getDirectorApiConfig().enabled;
    const needed = directorEnabled && !configured;
    wrap.classList.toggle('director-needed', needed);
    $('ra_dir_api_hint')?.classList.toggle('hidden', !needed);
}

function wirePlayerSections() {
    on($('ra_archive_open_manager'), 'click', () => archive.openManagerModal());
    on($('ra_api_profile_save'), 'click', saveCurrentApiProfile);
    on($('ra_api_profiles'), 'click', (event) => {
        const button = event.target.closest?.('[data-api-profile-action]');
        if (!button) return;
        const id = button.dataset.apiProfileId;
        const profile = config.getApiProfiles().find((item) => item.id === id);
        if (!profile) return;
        const action = button.dataset.apiProfileAction;
        if (action === 'delete') {
            if (!window.confirm(`Xoá phương án API “${profile.name}”?`)) return;
            config.deleteApiProfile(id);
            renderApiProfiles();
            window.dispatchEvent(new CustomEvent('ruby:api-profiles-changed'));
            window.toastr?.success?.(`Đã xoá phương án API “${profile.name}”`);
        } else {
            applyApiProfile(profile, action);
        }
    });
    on($('ra_api_profile_name'), 'keydown', (event) => {
        if (event.key === 'Enter') saveCurrentApiProfile();
    });
    on($('ra_pure_manual'), 'change', (e) => {
        config.saveUi({ pureManualRun: e.target.checked });
        syncPureManualUi();
        window.toastr?.success?.(e.target.checked
            ? 'Đã bật chỉ phân tích bằng tay: tự cập nhật theo chu kỳ/đạo diễn tạm dừng, chỉ phân tích khi bạn chạy tay; tắt đi thì lịch tự động chạy tiếp từ hiện tại'
            : 'Đã tắt chỉ phân tích bằng tay: tự cập nhật theo chu kỳ/đạo diễn chạy lại, chạy tay quay về chế độ bổ sung (dùng chung tiến độ đọc với luồng tự động)');
    });
    on($('ra_ignore_latest'), 'change', (e) => {
        config.saveUi({ ignoreLatestFloor: e.target.checked });
        window.toastr?.success?.(e.target.checked
            ? 'Đã bật bỏ qua tầng mới nhất: RUBY đọc không gồm phản hồi AI mới nhất (tránh tầng bị cắt/lỗi bị tính vào dấu đọc)'
            : 'Đã tắt bỏ qua tầng mới nhất: đọc lại bình thường');
    });
    const seg = $('ra_entry_mode_seg');
    if (seg) {
        seg.querySelectorAll('.ra-seg-btn').forEach((btn) => {
            on(btn, 'click', () => {
                const mode = btn.dataset.mode === 'qrbar' ? 'qrbar' : 'orb';
                if (config.getUi().entryMode === mode) return;
                config.saveUi({ entryMode: mode });
                syncEntryModeUi();
                // 悬浮球与 QR 栏主按钮都监听此事件：各自切到对应显隐态
                window.dispatchEvent(new CustomEvent('ruby:ui-changed'));
                window.dispatchEvent(new CustomEvent('ruby:qrbar-refresh'));
                window.toastr?.success?.(mode === 'qrbar'
                    ? 'RUBY đã chuyển sang hiển thị ở thanh QR — bóng nổi đã ẩn, nút chính nằm phía trên ô nhập'
                    : 'RUBY đã chuyển sang hiển thị bằng bóng nổi');
            });
        });
    }
    on($('ra_unlimited_chars'), 'change', (e) => {
        withConfigData((d) => { d.unlimitedInputChars = e.target.checked; });
        window.toastr?.success?.(e.target.checked
            ? 'Đã bật không giới hạn ký tự: chính văn không bị cắt, tiêm đủ toàn bộ'
            : 'Đã tắt không giới hạn ký tự: về giới hạn mặc định 600.000 ký tự (phần vượt bị cắt bỏ ở cuối)');
    });
    on($('ra_director_reset'), 'click', async () => {
        if (!window.confirm('Xoá kế hoạch đạo diễn hiện tại và xếp lịch lại ngay?\nMọi nhiệm vụ chờ của kế hoạch cũ bị huỷ, đạo diễn lập lại theo chính văn hiện tại.')) return;
        try {
            engine.clearDirectorPlan();
            await engine.forceRun('director');
            window.toastr?.success?.('Đã xoá kế hoạch đạo diễn và xếp lịch lại xong');
        } catch (e) {
            window.toastr?.error?.(e.message || 'Xếp lịch lại thất bại', '', { timeOut: 6000 });
        }
    });
    on($('ra_restore_snapshot'), 'click', async () => {
        const snap = getLastOutputSnapshot();
        if (!snap) return;
        if (!window.confirm(`Khôi phục mục đầu ra (${snap.outputKey}) của “${snap.taskName}” về nội dung trước lần phân tích này?\n(Ghi đè nội dung hiện tại của mục, các trường khác giữ nguyên)`)) return;
        try {
            const chatBook = await worldbook.getChatBookName();
            await worldbook.writeEntryContent(chatBook, snap.outputKey, snap.content);
            window.toastr?.success?.(`Đã khôi phục kết quả phân tích trước đó của “${snap.taskName}”`);
            syncSnapshotUi();
        } catch (e) {
            window.toastr?.error?.(e.message || 'Khôi phục thất bại', '', { timeOut: 6000 });
        }
    });
    on($('ra_dir_api_enabled'), 'change', (e) => {
        const enabled = e.target.checked;
        if (enabled) {
            // 默认复制当前 RUBY API 的地址与密钥（复制粘贴语义）；模型留空=跟随RUBY API
            const apiCfg = config.getApiConfig();
            if (!$('ra_dir_api_url').value.trim()) $('ra_dir_api_url').value = apiCfg.url || '';
            if (!$('ra_dir_api_key').value) $('ra_dir_api_key').value = apiCfg.key || '';
            if (!config.getDirectorApiConfig().enabled) config.saveDirectorApiConfig({ thinkingEnabled: apiCfg.thinkingEnabled === true });
            if (!$('ra_dir_api_model_text').value.trim() && !$('ra_dir_api_model_select').value) {
                $('ra_dir_api_model_text').value = apiCfg.model || '';
            }
        }
        // 勾选时立即持久化全部字段（否则复制的值只存在DOM里，重载即丢）
        config.saveDirectorApiConfig({
            enabled,
            url: $('ra_dir_api_url').value.trim(),
            key: $('ra_dir_api_key').value,
            model: $('ra_dir_api_model_text').value.trim(),
            thinkingEnabled: config.getDirectorApiConfig().thinkingEnabled === true,
        });
        syncDirectorApiUi();
        updateDirectorApiHighlight();
        window.toastr?.success?.(enabled ? 'Đã bật API đạo diễn riêng (mặc định theo API RUBY hiện tại, có thể chọn lại mô hình)' : 'Đã tắt API đạo diễn riêng, đạo diễn theo API phân tích của RUBY');
    });
    on($('ra_dir_api_url'), 'change', () => {
        config.saveDirectorApiConfig({ url: $('ra_dir_api_url').value.trim() });
    });
    on($('ra_dir_api_key'), 'change', () => {
        config.saveDirectorApiConfig({ key: $('ra_dir_api_key').value });
    });
    on($('ra_dir_api_model_text'), 'change', () => {
        // 自由填写：失焦/回车即保存；若恰好在已拉取列表中，同步下拉选中态
        const value = $('ra_dir_api_model_text').value.trim();
        config.saveDirectorApiConfig({ model: value });
        const dirSelect = $('ra_dir_api_model_select');
        const apiCfg = config.getApiConfig();
        if (Array.isArray(apiCfg.cache) && apiCfg.cache.length) {
            syncModelSelectValue(dirSelect, apiCfg.cache, value);
        }
    });
    on($('ra_dir_api_model_select'), 'change', () => {
        const chosen = $('ra_dir_api_model_select').value || '';
        if (chosen) {
            $('ra_dir_api_model_text').value = chosen;
            config.saveDirectorApiConfig({ model: chosen });
            window.toastr?.success?.('Đã chọn mô hình đạo diễn');
        }
    });
    on($('ra_dir_api_connect'), 'click', async () => {
        const btn = $('ra_dir_api_connect');
        try {
            const apiCfg = config.getApiConfig();
            const base = $('ra_dir_api_url').value.trim() || apiCfg.url || '';
            const key = $('ra_dir_api_key').value.trim() || apiCfg.key || '';
            if (!base) { window.toastr?.warning?.('Hãy điền địa chỉ API trước'); return; }
            if (!key) { window.toastr?.warning?.('Hãy điền KEY trước'); return; }
            btn.disabled = true;
            btn.textContent = 'Đang kết nối...';
            const models = await ai.fetchModelList(base, key);
            if (!models.length) { window.toastr?.warning?.('Không lấy được mô hình nào'); return; }
            const modelSelect = $('ra_dir_api_model_select');
            const modelText = $('ra_dir_api_model_text');
            modelSelect.innerHTML = buildModelOptions(models);
            // 保留已填写的模型名（自由填写优先），未填时默认列表第一个
            const current = modelText.value.trim();
            const model = current || models[0];
            modelText.value = model;
            syncModelSelectValue(modelSelect, models, model);
            modelSelect.classList.remove('hidden');
            modelText.classList.remove('hidden');
            config.saveDirectorApiConfig({ model });
            window.toastr?.success?.(`Lấy thành công: ${models.length} mô hình${current && !models.includes(current) ? ' (giá trị đang điền không có trong danh sách, đã giữ lại)' : ''}`);
        } catch (e) {
            window.toastr?.error?.(e.message || 'Kết nối thất bại');
        } finally {
            btn.disabled = false;
            btn.textContent = 'Kết nối/lấy mô hình';
        }
    });
    on($('ra_api_connect'), 'click', async () => {
        const btn = $('ra_api_connect');
        try {
            const base = $('ra_api_url').value.trim();
            const key = $('ra_api_key').value.trim();
            if (!base) { window.toastr?.warning?.('Hãy điền địa chỉ API trước'); return; }
            if (!key) { window.toastr?.warning?.('Hãy điền KEY trước'); return; }
            btn.disabled = true;
            btn.textContent = 'Đang kết nối...';
            const models = await ai.fetchModelList(base, key);
            if (!models.length) { window.toastr?.warning?.('Không lấy được mô hình nào'); return; }
            const modelSelect = $('ra_api_model_select');
            const modelText = $('ra_api_model_text');
            modelSelect.innerHTML = buildModelOptions(models);
            // 保留已填写的模型名（自由填写优先），未填时默认列表第一个
            const current = modelText.value.trim();
            const model = current || models[0];
            modelText.value = model;
            syncModelSelectValue(modelSelect, models, model);
            modelSelect.classList.remove('hidden');
            modelText.classList.remove('hidden');
            config.saveApiConfig({ provider: 'custom', url: base, key, cache: models, model });
            window.toastr?.success?.(`Lấy thành công: ${models.length} mô hình${current && !models.includes(current) ? ' (giá trị đang điền không có trong danh sách, đã giữ lại)' : ''}`);
        } catch (e) {
            window.toastr?.error?.(e.message || 'Kết nối thất bại');
        } finally {
            btn.disabled = false;
            btn.textContent = 'Kết nối/lấy mô hình';
        }
    });

    on($('ra_gen_reset'), 'click', () => {
        ['ra_gen_temp', 'ra_gen_top_p', 'ra_gen_top_k', 'ra_gen_pp', 'ra_gen_fp'].forEach((id) => {
            const el = $(id);
            if (el) el.value = '';
        });
        $('ra_gen_effort').value = '';
        $('ra_gen_enable').checked = false;
        $('ra_gen_enable').onchange?.();
        window.toastr?.success?.('Đã xoá, về mặc định (không gửi tham số tạo, theo cài đặt SillyTavern/nhà cung cấp)');
    });

    on($('ra_api_save'), 'click', () => {
        try {
            const providerSel = $('ra_api_provider');
            const isCustom = providerSel.value !== 'main';
            // 模型名一律以输入框为准（下拉只是快捷选择，选择时会写回输入框）
            const modelValue = isCustom ? $('ra_api_model_text').value.trim() : '';

            config.saveApiConfig({
                provider: storedApiProvider(providerSel.value),
                url: isCustom ? $('ra_api_url').value.trim() : '',
                key: isCustom ? $('ra_api_key').value.trim() : '',
                model: modelValue,
                stream: !!$('ra_api_stream').checked,
                thinkingEnabled: !!$('ra_api_thinking').checked,
            });
            config.saveUi({
                notify: !!$('ra_notify').checked,
                orbHidden: !$('ra_orb_show').checked,
            });
            window.dispatchEvent(new CustomEvent('ruby:ui-changed'));
            window.dispatchEvent(new CustomEvent('ruby:qrbar-refresh'));

            const num = (id) => {
                const v = parseFloat($(id)?.value);
                return Number.isFinite(v) ? v : undefined;
            };
            withConfigData((d) => {
                d.gen = {
                    enabled: !!$('ra_gen_enable').checked,
                    temperature: num('ra_gen_temp'),
                    top_p: num('ra_gen_top_p'),
                    top_k: num('ra_gen_top_k'),
                    presence_penalty: num('ra_gen_pp'),
                    frequency_penalty: num('ra_gen_fp'),
                    reasoning_effort: $('ra_gen_effort').value || undefined,
                };
            });
            renderApiProfiles();
            window.toastr?.success?.('Đã lưu cài đặt API');
        } catch (e) {
            window.toastr?.error?.('Lưu thất bại: ' + e.message);
        }
    });
}

function collectJailbreakFromUI() {
    const container = $('ra_jailbreak_items');
    if (!container) return [];
    return [...container.querySelectorAll('.jailbreak-item[data-id]')].map((card, idx) => jailbreak.normalizeJailbreakItem({
        id: card.dataset.id,
        enabled: !!card.querySelector('.jb-enabled')?.checked,
        position: card.querySelector('.jb-position')?.value || 'beforeUser',
        role: card.querySelector('.jb-role')?.value || 'system',
        content: card.querySelector('.jb-content')?.value || '',
    }, idx));
}

function renderJailbreakItems() {
    const container = $('ra_jailbreak_items');
    if (!container) return;
    if (ui.jailbreakItems.length === 0) ui.jailbreakItems = jailbreak.cloneDefaultItems();

    const positionLabel = (pos) => (pos === 'beforeUser' ? 'Trước prompt nhiệm vụ' : pos === 'afterUser' ? 'Sau prompt nhiệm vụ' : 'Nối vào cuối');
    container.innerHTML = ui.jailbreakItems.map((item, idx) => {
        const collapsed = ui.collapsedJb.has(item.id);
        const summary = item.content.trim()
            ? item.content.trim().replace(/\s+/g, ' ').slice(0, 36)
            : 'Đoạn chữ rỗng';
        return `
        <div class="jailbreak-item ${collapsed ? 'collapsed' : ''}" data-id="${h(item.id)}">
            <div class="jailbreak-head" title="Bấm để mở rộng hoặc thu gọn">
                <button type="button" class="btn outline small jb-toggle">${collapsed ? 'Mở rộng' : 'Thu gọn'}</button>
                <label class="inline"><input type="checkbox" class="jb-enabled" ${item.enabled ? 'checked' : ''}> Bật</label>
                <span class="jb-title">Đoạn ${idx + 1}</span>
                <select class="jb-position w150">
                    <option value="beforeUser" ${item.position === 'beforeUser' ? 'selected' : ''}>Trước prompt nhiệm vụ</option>
                    <option value="afterUser" ${item.position === 'afterUser' ? 'selected' : ''}>Sau prompt nhiệm vụ</option>
                    <option value="tail" ${item.position === 'tail' ? 'selected' : ''}>Nối vào cuối</option>
                </select>
                <select class="jb-role w120">
                    <option value="system" ${item.role === 'system' ? 'selected' : ''}>system</option>
                    <option value="assistant" ${item.role === 'assistant' ? 'selected' : ''}>assistant</option>
                    <option value="user" ${item.role === 'user' ? 'selected' : ''}>user</option>
                </select>
                <span class="jailbreak-summary">${positionLabel(item.position)} / ${h(item.role)} / ${h(summary)}</span>
                <span class="jailbreak-actions">
                    <button type="button" class="btn outline small jb-up" ${idx === 0 ? 'disabled' : ''}>Lên</button>
                    <button type="button" class="btn outline small jb-down" ${idx === ui.jailbreakItems.length - 1 ? 'disabled' : ''}>Xuống</button>
                    <button type="button" class="btn red small jb-delete">Xoá</button>
                </span>
            </div>
            <div class="jailbreak-body">
                <textarea class="jb-content" placeholder="Điền chữ jailbreak; có thể dùng {{taskType}} thay cho tên nhiệm vụ hiện tại">${h(item.content)}</textarea>
            </div>
        </div>`;
    }).join('');

    const syncFromDom = () => { ui.jailbreakItems = collectJailbreakFromUI(); };
    container.querySelectorAll('.jb-enabled,.jb-position,.jb-role,.jb-content').forEach((el) => {
        on(el, 'change', syncFromDom);
        on(el, 'input', syncFromDom);
    });

    const toggleCard = (card) => {
        const id = card.dataset.id;
        const willCollapse = !card.classList.contains('collapsed');
        card.classList.toggle('collapsed', willCollapse);
        if (willCollapse) ui.collapsedJb.add(id);
        else ui.collapsedJb.delete(id);
        card.querySelector('.jb-toggle').textContent = willCollapse ? 'Mở rộng' : 'Thu gọn';
    };

    container.querySelectorAll('.jailbreak-head').forEach((head) => {
        on(head, 'click', (e) => {
            if (e.target?.closest?.('select,input,button,label,.inline,.jailbreak-actions')) return;
            toggleCard(head.closest('.jailbreak-item'));
        });
    });
    container.querySelectorAll('.jb-toggle').forEach((btn) => {
        on(btn, 'click', (e) => {
            e.stopPropagation();
            toggleCard(btn.closest('.jailbreak-item'));
        });
    });
    container.querySelectorAll('.jb-up').forEach((btn) => {
        on(btn, 'click', () => {
            ui.jailbreakItems = collectJailbreakFromUI();
            const idx = [...container.querySelectorAll('.jailbreak-item')].indexOf(btn.closest('.jailbreak-item'));
            if (idx > 0) {
                [ui.jailbreakItems[idx - 1], ui.jailbreakItems[idx]] = [ui.jailbreakItems[idx], ui.jailbreakItems[idx - 1]];
                renderJailbreakItems();
            }
        });
    });
    container.querySelectorAll('.jb-down').forEach((btn) => {
        on(btn, 'click', () => {
            ui.jailbreakItems = collectJailbreakFromUI();
            const idx = [...container.querySelectorAll('.jailbreak-item')].indexOf(btn.closest('.jailbreak-item'));
            if (idx >= 0 && idx < ui.jailbreakItems.length - 1) {
                [ui.jailbreakItems[idx], ui.jailbreakItems[idx + 1]] = [ui.jailbreakItems[idx + 1], ui.jailbreakItems[idx]];
                renderJailbreakItems();
            }
        });
    });
    container.querySelectorAll('.jb-delete').forEach((btn) => {
        on(btn, 'click', () => {
            ui.jailbreakItems = collectJailbreakFromUI();
            const idx = [...container.querySelectorAll('.jailbreak-item')].indexOf(btn.closest('.jailbreak-item'));
            if (idx >= 0) {
                ui.jailbreakItems.splice(idx, 1);
                renderJailbreakItems();
            }
        });
    });
}

/** 格式保护页：列表渲染（自动归组呈现）+ 注入示意图 */
function renderFormatMarks(data) {
    const listEl = $('ra_marks_list');
    const previewEl = $('ra_marks_preview');
    if (!listEl || !previewEl) return;
    const marks = Array.isArray(data?.formatMarks) ? data.formatMarks : [];

    const head = marks.filter((m) => m.position === 'head').map((m) => `&lt;${h(m.tag)}&gt;`).join('\n');
    const tail = marks.filter((m) => m.position === 'tail').map((m) => `&lt;${h(m.tag)}&gt;`).join('\n');
    previewEl.innerHTML = marks.length === 0
        ? '<span style="color:var(--ra-text-3);">(Chưa cấu hình thẻ định dạng — chính văn hiển thị nguyên trạng, không ảnh hưởng API và việc đọc của RUBY)</span>'
        : `${head}\n<span style="color:var(--ra-tone-danger-text);font-weight:700;">【Nội dung chính văn】</span>\n${tail}`;

    if (marks.length === 0) {
        listEl.innerHTML = '<div style="font-size:13px;color:var(--ra-text-3);padding:6px 0;">Chưa thêm thẻ định dạng: chọn vị trí, điền chữ rồi bấm “Thêm định dạng”. Mỗi lần lưu sẽ tự nhóm theo trước chính văn → sau chính văn.</div>';
        return;
    }

    const rows = [];
    let lastPos = '';
    marks.forEach((m, idx) => {
        if (m.position !== lastPos) {
            rows.push(`<div style="font-size:12px;font-weight:700;color:var(--ra-tone-info-text);margin:10px 0 2px;">${m.position === 'head' ? '▲ Trước chính văn (tiêm vào đầu theo thứ tự)' : '▼ Sau chính văn (tiêm vào cuối theo thứ tự)'}</div>`);
            lastPos = m.position;
        }
        const no = marks.filter((x, i) => i <= idx && x.position === m.position).length;
        const firstInGroup = idx === 0 || marks[idx - 1].position !== m.position;
        const lastInGroup = idx === marks.length - 1 || marks[idx + 1].position !== m.position;
        rows.push(`<div class="form-row" style="margin:0;">
            <span class="form-label">${m.position === 'head' ? 'Trước chính văn' : 'Sau chính văn'} #${no}</span>
            <span class="form-value" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                <code style="background:var(--ra-tone-plain);padding:2px 6px;border-radius:4px;">&lt;${h(m.tag)}&gt;</code>
                ${m.relAnchor ? `<code style="background:var(--ra-tone-warn);padding:2px 6px;border-radius:4px;color:var(--ra-tone-warn-text);">⚓ ${h(m.relAnchor)} ${m.relSide === 'after' ? 'sau dòng' : 'trước dòng'}</code>` : ''}
                <span style="flex:1;"></span>
                <button type="button" class="btn outline small mark-up" data-idx="${idx}" ${firstInGroup ? 'disabled' : ''}>Lên</button>
                <button type="button" class="btn outline small mark-down" data-idx="${idx}" ${lastInGroup ? 'disabled' : ''}>Xuống</button>
                <button type="button" class="btn red small mark-del" data-idx="${idx}">Xoá</button>
            </span>
        </div>`);
    });
    listEl.innerHTML = rows.join('');
}

/** 格式标签变更统一入口：改动 → 保存（saveConfigData 归一化时自动归组）→ 重渲染列表与示意图 */
function saveFormatMarks(mutator) {
    withConfigData((d) => {
        const marks = JSON.parse(JSON.stringify(d.formatMarks || []));
        mutator(marks);
        d.formatMarks = marks;
    });
    renderFormatMarks(config.resolveConfig().data);
}

function wireFormatMarks() {
    on($('ra_marks_add'), 'click', () => {
        const input = $('ra_marks_new_tag');
        const tag = String(input.value || '').replace(/[<>]/g, '').trim().slice(0, 60);
        if (!tag) { window.toastr?.warning?.('Hãy điền chữ của thẻ (chữ thường là được, tự bọc dấu ngoặc nhọn)'); return; }
        const position = $('ra_marks_new_position').value === 'head' ? 'head' : 'tail';
        const relAnchor = String($('ra_marks_new_anchor')?.value || '').replace(/[<>]/g, '').trim().slice(0, 120);
        const relSide = $('ra_marks_new_side')?.value === 'after' ? 'after' : 'before';
        if (config.resolveConfig().data.formatMarks.some((m) => m.tag === tag)) {
            window.toastr?.warning?.(`Thẻ <${tag}> đã tồn tại (thẻ trùng tên được tự loại)`);
            return;
        }
        saveFormatMarks((marks) => marks.push(relAnchor ? { tag, position, relAnchor, relSide } : { tag, position }));
        input.value = '';
        const anchorEl = $('ra_marks_new_anchor');
        if (anchorEl) anchorEl.value = '';
        window.toastr?.success?.(`Đã thêm định dạng ${relAnchor ? `neo (${relAnchor} ${relSide})` : position === 'head' ? 'Trước chính văn' : 'Sau chính văn'}: &lt;${tag}&gt;`.replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    });
    on($('ra_marks_new_tag'), 'keydown', (e) => {
        if (e.key === 'Enter') $('ra_marks_add')?.click();
    });
    on($('ra_marks_list'), 'click', (e) => {
        const btn = e.target.closest('button[data-idx]');
        if (!btn || btn.disabled) return;
        const idx = parseInt(btn.dataset.idx, 10);
        if (btn.classList.contains('mark-del')) {
            saveFormatMarks((marks) => marks.splice(idx, 1));
        } else if (btn.classList.contains('mark-up')) {
            saveFormatMarks((marks) => { const [it] = marks.splice(idx, 1); marks.splice(idx - 1, 0, it); });
        } else if (btn.classList.contains('mark-down')) {
            saveFormatMarks((marks) => { const [it] = marks.splice(idx, 1); marks.splice(idx + 1, 0, it); });
        }
    });
}

function wireJailbreakControls() {
    on($('ra_jb_add'), 'click', () => {
        ui.jailbreakItems = collectJailbreakFromUI();
        const id = `custom_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        ui.jailbreakItems.push(jailbreak.normalizeJailbreakItem({ id, enabled: true, position: 'beforeUser', role: 'system', content: '' }, ui.jailbreakItems.length));
        ui.collapsedJb.delete(id);
        renderJailbreakItems();
    });

    on($('ra_jb_reset'), 'click', () => {
        if (!window.confirm('Đưa jailbreak về mặc định? Thay đổi chưa lưu sẽ bị ghi đè.')) return;
        ui.jailbreakItems = jailbreak.cloneDefaultItems();
        ui.collapsedJb.clear();
        renderJailbreakItems();
        window.toastr?.success?.('Đã đưa jailbreak về mặc định, hãy bấm lưu để có hiệu lực');
    });

    on($('ra_jb_save'), 'click', () => {
        ui.jailbreakItems = collectJailbreakFromUI();
        config.saveUi({ jailbreak: { items: ui.jailbreakItems } });
        ui.jailbreakItems = collectJailbreakFromUI();
        withConfigData((d) => {
            d.jailbreak = { items: ui.jailbreakItems };
        });
        window.toastr?.success?.('Đã lưu jailbreak (có hiệu lực toàn cục)');
    });

    on($('ra_jb_export'), 'click', () => {
        try {
            ui.jailbreakItems = collectJailbreakFromUI();
            const exportData = {
                _meta: {
                    type: 'RUBY_JAILBREAK',
                    version: '1.0.0',
                    exportTime: new Date().toISOString(),
                    description: 'Cấu hình jailbreak xuất từ hệ thống phân tích RUBY (chỉ gồm tin nhắn jailbreak tuỳ chỉnh)',
                    itemCount: ui.jailbreakItems.length,
                },
                jailbreak: jailbreak.normalizeJailbreakConfig({ items: ui.jailbreakItems }),
            };
            const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `ruby_jailbreak_${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            URL.revokeObjectURL(url);
            window.toastr?.success?.(`Đã xuất cấu hình jailbreak (${ui.jailbreakItems.length} tin)`);
        } catch (e) {
            window.toastr?.error?.('Xuất thất bại: ' + e.message);
        }
    });

    on($('ra_jb_import'), 'click', () => {
        $('ra_jb_file_input')?.click();
    });

    on($('ra_jb_file_input'), 'change', async (e) => {
        const file = e.target?.files?.[0];
        if (!file) return;
        try {
            const text = await file.text();
            const raw = JSON.parse(text);
            // 兼容多种来源：破限单独导出 / 完整配置模板 / 裸 {items} / 裸数组
            let jbRaw;
            if (raw && raw._meta?.type === 'RUBY_JAILBREAK') {
                jbRaw = raw.jailbreak;
            } else if (raw && raw._meta?.type === 'RUBY_ANALYZER_PRESET') {
                jbRaw = raw.jailbreak;
            } else if (raw && Array.isArray(raw.items)) {
                jbRaw = raw;
            } else if (Array.isArray(raw)) {
                jbRaw = { items: raw };
            } else {
                throw new Error('Không nhận ra định dạng cấu hình jailbreak');
            }
            const normalized = jailbreak.normalizeJailbreakConfig(jbRaw);
            const count = normalized.items.length;
            if (!window.confirm(`Nhập jailbreak từ “${file.name}”? (tổng ${count} tin nhắn) Nhập xong sẽ ghi đè ngay danh sách jailbreak hiện tại và lưu lại.`)) return;

            ui.jailbreakItems = normalized.items;
            config.saveUi({ jailbreak: { items: ui.jailbreakItems } });
            ui.collapsedJb.clear();
            renderJailbreakItems();
            withConfigData((d) => {
                d.jailbreak = { items: ui.jailbreakItems };
            });
            window.toastr?.success?.(`Đã nhập cấu hình jailbreak (${count} tin, có hiệu lực toàn cục)`);
        } catch (err) {
            window.toastr?.error?.('Nhập thất bại: ' + err.message);
        } finally {
            e.target.value = '';
        }
    });
}

const BUILTIN_CONTENT_TAGS = ['game', 'content', 'maintext', 'text', 'body', 'message'];

function renderTagChips(elId, list, emptyText) {
    const el = $(elId);
    if (!el) return;
    if (list.length === 0) {
        el.innerHTML = `<span style="color:var(--ra-text);font-size:14px;">${h(emptyText)}</span>`;
        return;
    }
    el.innerHTML = list.map((tag, idx) => `
        <span class="custom-tag">&lt;${h(tag)}&gt;<button data-idx="${idx}" title="Xoá">✕</button></span>
    `).join('');
    el.querySelectorAll('.custom-tag button').forEach((btn) => {
        on(btn, 'click', () => {
            const idx = parseInt(btn.dataset.idx, 10);
            if (!isNaN(idx) && idx >= 0 && idx < list.length) {
                const removed = list.splice(idx, 1)[0];
                renderTagsList();
                window.toastr?.info?.(`Đã gỡ thẻ: <${removed}>. Bấm “Lưu thẻ” để áp dụng`);
            }
        });
    });
}

function renderTagsList() {
    renderTagChips('ra_tags_list', ui.tags, 'Chưa có thẻ tuỳ chỉnh');
    renderTagChips('ra_exclude_tags_list', ui.excludeTags, 'Chưa loại trừ thẻ nào');
}

/** Nhận một hoặc nhiều tên thẻ, có hay không có dấu < > đều được. */
function parseTagInput(value) {
    return [...new Set(nfc(value).toLowerCase().split(/[\s,;，、]+/).map((t) => t.replace(/^<?\/?|\/?>?$/g, '')).filter(Boolean))];
}

function wireTagControls() {
    const wireAdd = (inputId, buttonId, getList, conflict) => {
        const add = () => {
            const input = $(inputId);
            const tags = parseTagInput(input?.value);
            if (tags.length === 0) { window.toastr?.warning?.('Hãy nhập tên thẻ'); return; }
            const list = getList();
            const added = [];
            const rejected = [];
            for (const tag of tags) {
                const reason = !/^\p{L}[\p{L}\p{N}_-]*$/u.test(tag)
                    ? 'tên thẻ chỉ được gồm chữ cái (có dấu cũng được), chữ số, gạch dưới và gạch nối'
                    : (list.includes(tag) ? 'thẻ đã tồn tại' : conflict(tag));
                if (reason) {
                    rejected.push(tag);
                    window.toastr?.warning?.(`Không thêm “${h(tag)}”: ${reason}`);
                } else {
                    list.push(tag);
                    added.push(tag);
                }
            }
            input.value = rejected.join(', ');
            renderTagsList();
            if (added.length) window.toastr?.success?.(`Đã thêm thẻ: ${added.join(', ')}. Bấm “Lưu thẻ” để áp dụng`);
        };
        on($(buttonId), 'click', add);
        on($(inputId), 'keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); add(); }
        });
    };
    wireAdd('ra_new_tag_input', 'ra_add_tag_btn', () => ui.tags,
        (tag) => (ui.excludeTags.includes(tag) ? 'thẻ đang nằm trong danh sách loại trừ' : ''));
    wireAdd('ra_new_exclude_tag_input', 'ra_add_exclude_tag_btn', () => ui.excludeTags,
        (tag) => (BUILTIN_CONTENT_TAGS.includes(tag) || ui.tags.includes(tag) ? 'đây là thẻ chứa chính văn, loại trừ thì RUBY không còn gì để đọc' : ''));
    on($('ra_tags_save'), 'click', () => {
        config.saveUi({ excludeTags: [...ui.excludeTags] });
        withConfigData((d) => { d.customContentTags = [...ui.tags]; });
        window.toastr?.success?.('Đã lưu cài đặt thẻ');
    });
}

// ---------- 总结接口（玩家面板） ----------

const SUMMARY_PROVIDERS = [
    {
        id: 'littlewhitebox',
        name: 'Tóm tắt cốt truyện 小白x (LittleWhiteBox)',
        description: 'Đọc bản tóm tắt có cấu trúc mà module tóm tắt truyện của 小白x ghi vào metadata trò chuyện (sự kiện/nhân vật/dữ kiện/giai đoạn cốt truyện); tầng đã tóm tắt dùng bản tóm tắt thay nguyên văn.',
    },
    {
        id: 'shujuku',
        name: 'Tóm tắt bảng của Long Huyết Huyền Hoàng · Cơ sở dữ liệu',
        description: 'Đọc các mục đọc được mà Long Huyết Huyền Hoàng · Cơ sở dữ liệu ghi vào worldbook (bảng tóm tắt/kỷ yếu/nhân vật quan trọng/đại cương/bảng tuỳ chỉnh xuất ra); tầng đã được bảng xử lý dùng nội dung cơ sở dữ liệu thay nguyên văn.',
    },
    {
        id: 'yuzuki',
        name: 'Tóm tắt bảng ký ức Yuzuki (yuzuki-Memory)',
        description: 'Đọc bảng tóm tắt ký ức mà yuzuki-Memory ghi vào metadata trò chuyện (tiêu đề/nhân vật cốt lõi/tầng/nội dung/vấn đề chưa giải quyết); tầng đã tóm tắt dùng bản tóm tắt thay nguyên văn, có thể tiêm kèm dòng thời gian tóm lược.',
    },
    {
        id: 'baibaibook',
        name: 'Ảnh chụp ký ức Bách Bảo Thư (BaiBaiBook)',
        description: 'Đọc ảnh chụp có cấu trúc từ bộ máy ký ức của Bách Bảo Thư (trạng thái/nhân vật chính/NPC kèm thiện cảm/vật phẩm/kế hoạch/cảnh/hồ sơ đời sống...); tầng đã tóm tắt dùng nội dung ảnh chụp thay nguyên văn.',
    },
];

function renderSummaryProviders(data) {
    const el = $('ra_summary_providers');
    if (!el) return;
    const enabled = data.summaryProvider || '';

    el.innerHTML = SUMMARY_PROVIDERS.map((p) => {
        const isOn = enabled === p.id;
        let statusHtml = '';
        if (p.id === 'littlewhitebox') {
            const lwb = getLittleWhiteBoxSummary();
            if (lwb) {
                const c = ctx();
                const boundaryOrdinal = ordinalForIndex(c?.chat || [], lwb.boundary);
                const totalFloors = countAiReplies(c?.chat || []);
                statusHtml = `<div style="font-size:12px;color:var(--ra-text-2);margin-top:8px;">
                    ✅ Có dữ liệu tóm tắt: đã tóm tắt tới tầng <strong>${boundaryOrdinal}</strong> (tổng ${totalFloors} tầng) · ${lwb.facts.length} dữ kiện nhân vật · ${lwb.events.length} sự kiện · ${lwb.characters.length} nhân vật chính
                </div>`;
            } else {
                statusHtml = `<div style="font-size:12px;color:var(--ra-tone-warn-text);margin-top:8px;">
                    ⚠️ Cuộc trò chuyện này chưa có dữ liệu tóm tắt của 小白x (chưa cài, hoặc chưa chạy tóm tắt lần nào). Bật lên thì phân tích tạm dùng nguyên văn, khi có dữ liệu sẽ tự áp dụng.
                </div>`;
            }
        } else if (p.id === 'shujuku') {
            const boundaryIdx = getShujukuBoundary();
            if (boundaryIdx >= 0) {
                const c = ctx();
                const boundaryOrdinal = ordinalForIndex(c?.chat || [], boundaryIdx);
                const totalFloors = countAiReplies(c?.chat || []);
                statusHtml = `<div style="font-size:12px;color:var(--ra-text-2);margin-top:8px;">
                    ✅ Phát hiện hoạt động của Long Huyết Huyền Hoàng · Cơ sở dữ liệu: bảng đã cập nhật tới tầng <strong>${boundaryOrdinal}</strong> (tổng ${totalFloors} tầng). Các mục tóm tắt/kỷ yếu/nhân vật/đại cương/bảng xuất sẽ được đọc từ worldbook nhân vật và trò chuyện khi phân tích.
                </div>`;
            } else {
                statusHtml = `<div style="font-size:12px;color:var(--ra-tone-warn-text);margin-top:8px;">
                    ⚠️ Cuộc trò chuyện này chưa có ghi nhận cập nhật bảng của Long Huyết Huyền Hoàng · Cơ sở dữ liệu (chưa cài, hoặc chưa chạy điền bảng lần nào). Bật lên thì phân tích tạm dùng nguyên văn, khi có dữ liệu sẽ tự áp dụng.
                </div>`;
            }
        } else if (p.id === 'yuzuki') {
            const yz = getYuzukiStatus();
            if (yz) {
                const c = ctx();
                const boundaryOrdinal = ordinalForIndex(c?.chat || [], yz.boundary);
                const totalFloors = countAiReplies(c?.chat || []);
                statusHtml = `<div style="font-size:12px;color:var(--ra-text-2);margin-top:8px;">
                    ✅ Có tóm tắt ký ức: ${yz.records} bản ghi tóm tắt, bao gồm tới tầng <strong>${boundaryOrdinal}</strong> (tổng ${totalFloors} tầng). Nội dung tóm tắt sẽ được đọc từ metadata trò chuyện khi phân tích.
                </div>`;
            } else {
                statusHtml = `<div style="font-size:12px;color:var(--ra-tone-warn-text);margin-top:8px;">
                    ⚠️ Cuộc trò chuyện này chưa có dữ liệu bảng ký ức Yuzuki (chưa cài yuzuki-Memory, hoặc chưa tạo tóm tắt ký ức). Bật lên thì phân tích tạm dùng nguyên văn, khi có dữ liệu sẽ tự áp dụng.
                </div>`;
            }
        } else if (p.id === 'baibaibook') {
            const bbb = getBaibaibookStatus();
            if (bbb) {
                const c = ctx();
                const boundaryOrdinal = ordinalForIndex(c?.chat || [], bbb.boundary);
                const totalFloors = countAiReplies(c?.chat || []);
                statusHtml = `<div style="font-size:12px;color:var(--ra-text-2);margin-top:8px;">
                    ✅ Có ảnh chụp ký ức: phiên bản sửa đổi ${bbb.revision}, bao gồm tới tầng <strong>${boundaryOrdinal}</strong> (tổng ${totalFloors} tầng). Nội dung ảnh chụp sẽ được đọc từ API toàn cục của Bách Bảo Thư khi phân tích.
                </div>`;
            } else {
                statusHtml = `<div style="font-size:12px;color:var(--ra-tone-warn-text);margin-top:8px;">
                    ⚠️ Cuộc trò chuyện này chưa có dữ liệu ký ức Bách Bảo Thư (chưa cài, hoặc chưa tạo tóm lược ký ức). Bật lên thì phân tích tạm dùng nguyên văn, khi có dữ liệu sẽ tự áp dụng.
                </div>`;
            }
        }
        let extraHtml = '';
        if (p.id === 'yuzuki' && isOn) {
            extraHtml = `<label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--ra-text-2);margin-top:8px;cursor:pointer;">
                <input type="checkbox" id="ra_yuzuki_plot" ${data.yuzukiIncludePlot !== false ? 'checked' : ''}>
                Tiêm kèm dòng thời gian tóm lược cốt truyện (tắt thì chỉ dùng bảng tóm tắt ký ức)
            </label>`;
        }
        return `
        <div class="summary-provider-card ${isOn ? 'on' : ''}">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                <div style="flex:1;min-width:200px;">
                    <div style="font-weight:700;font-size:14px;">${isOn ? '🟢' : '⚪'} ${h(p.name)}</div>
                    <div style="font-size:12px;color:var(--ra-text-2);margin-top:4px;">${h(p.description)}</div>
                    ${statusHtml}
                    ${extraHtml}
                </div>
                <button class="btn ${isOn ? 'red' : 'green'}" id="ra_summary_toggle_${h(p.id)}">${isOn ? '✕ Tắt' : '✓ Bật nguồn này'}</button>
            </div>
        </div>`;
    }).join('');

    const yuzukiPlotToggle = $('ra_yuzuki_plot');
    if (yuzukiPlotToggle) {
        on(yuzukiPlotToggle, 'change', (e) => {
            withConfigData((d) => { d.yuzukiIncludePlot = e.target.checked; });
            window.toastr?.success?.(e.target.checked ? 'Đã gộp dòng thời gian tóm lược vào tư liệu tóm tắt' : 'Tư liệu tóm tắt chỉ dùng bảng tóm tắt ký ức');
        });
    }

    for (const p of SUMMARY_PROVIDERS) {
        on($(`ra_summary_toggle_${p.id}`), 'click', () => {
            const cur = config.resolveConfig().data.summaryProvider || '';
            const next = cur === p.id ? '' : p.id;
            withConfigData((d) => { d.summaryProvider = next; });
            reinitEngineIfNeeded();
            refreshAll();
            window.toastr?.success?.(next ? `Đã bật nguồn tóm tắt: ${p.name} (không ảnh hưởng chu kỳ và dấu đọc)` : 'Đã tắt nguồn tóm tắt, về chế độ nguyên văn');
        });
    }
}

async function scanRefEntries() {
    const charBook = await worldbook.getCharBookName();
    if (!charBook) throw new Error('Không tìm thấy worldbook nhân vật');
    return worldbook.scanBookKeys(charBook);
}

/** Đọc lại các mục trong worldbook nhân vật rồi vẽ lại mọi ô chọn prompt. */
async function reloadPromptEntries() {
    const token = (ui.promptLoadToken = {});
    const charBook = await worldbook.getCharBookName();
    if (!charBook) throw new Error('Không tìm thấy worldbook nhân vật');
    const entries = await worldbook.readPromptEntries(charBook);
    if (token !== ui.promptLoadToken) return; // đã đổi thẻ hoặc có lượt đọc mới hơn
    ui.promptEntries = entries;
    document.querySelectorAll('.task-prompt-select[data-id]').forEach((select) => {
        const id = parseInt(select.dataset.id, 10);
        select.innerHTML = promptOptionsHtml(select.value);
        applyPromptFilter(select, ui.taskPromptFilters[id] || '');
        renderPromptHint(id, select.value);
    });
}

const findPromptEntry = (key) => (key ? (ui.promptEntries || []).find((entry) => entry.keys.includes(nfc(key).trim())) : null);

function promptOptionsHtml(current) {
    const refNormSet = new Set((ui.refs || []).map((ref) => normalizeKeyword(ref?.entryKey || '')).filter(Boolean));
    const selected = findPromptEntry(current);
    const option = (entry) => {
        const isCurrent = entry === selected;
        // Giữ nguyên từ khoá đã lưu của nhiệm vụ, không tự đổi sang từ khoá khác của cùng mục
        const value = isCurrent ? current : entry.key;
        if (value === null) return `<option value="" disabled>${h(entry.title)} — chưa có từ khoá riêng, hãy thêm từ khoá cho mục này</option>`;
        const suffix = normalizeKeyword(entry.title) === normalizeKeyword(value) ? '' : ` — ${value}`;
        return `<option value="${h(value)}" data-search="${h([entry.title, ...entry.keys].join(' '))}" ${isCurrent ? 'selected' : ''}>${h(entry.title + suffix)}</option>`;
    };
    const usable = (ui.promptEntries || []).filter((entry) => entry === selected || !entry.keys.some((key) => refNormSet.has(normalizeKeyword(key))));
    const off = usable.filter((entry) => !entry.enabled);
    const on = usable.filter((entry) => entry.enabled && entry.key !== null);
    const group = (label, entries) => (entries.length ? `<optgroup label="${label}">${entries.map(option).join('')}</optgroup>` : '');
    return `<option value="">Hãy chọn mục prompt...</option>${
        current && !selected ? `<option value="${h(current)}" selected>${h(current)} (hiện tại)</option>` : ''
    }${group('Mục đang tắt (nên dùng làm prompt)', off)}${group('Mục đang bật (thường là thiết lập truyện)', on)}`;
}

/** Dòng xem trước dưới ô chọn, để thấy ngay mình chọn nhầm mục. */
function renderPromptHint(id, key) {
    const hint = document.querySelector(`.task-prompt-hint[data-id="${id}"]`);
    if (!hint) return;
    const entry = findPromptEntry(key);
    const loaded = Array.isArray(ui.promptEntries);
    let text = '';
    let warn = false;
    if (key && entry) {
        const preview = entry.content.replace(/\s+/g, ' ').trim();
        text = `Nội dung sẽ gửi: ${preview ? `${clipStart(preview, 140)}${preview.length > 140 ? '…' : ''}` : '(mục đang rỗng)'}`;
        warn = entry.enabled || !preview;
        if (entry.enabled) text = `⚠️ Mục này đang bật, thường là thiết lập truyện chứ không phải prompt. Hãy kiểm tra xem có chọn nhầm không. ${text}`;
    } else if (key && loaded) {
        warn = true;
        text = `⚠️ Không thấy từ khoá “${key}” trong worldbook nhân vật. RUBY sẽ tìm tiếp trong worldbook trò chuyện.`;
    }
    hint.textContent = text;
    hint.style.display = text ? '' : 'none';
    hint.style.background = warn ? 'var(--ra-tone-warn)' : '';
}

function renderRefPool() {
    const container = $('ra_ref_pool_list');
    if (!container) return;

    if (!ui.scanMode) {
        if (!ui.refs.length) {
            const builtinHint = activeBuiltinRefs().length > 0
                ? `<div style="font-size:12px;color:var(--ra-tone-info-text);background:var(--ra-tone-info);border:1px solid var(--ra-border);border-radius:4px;padding:6px 10px;margin-bottom:8px;">📌 Tham khảo có sẵn: ${h(activeBuiltinRefs().map((b) => b.label).join(', '))} (không cần quét, dùng được ở phần tích tham khảo của mọi nhiệm vụ, nhiệm vụ mới mặc định tích; nếu worldbook có mục trùng tên thì tự dùng mục của bạn)</div>`
                : '';
            container.innerHTML = `${builtinHint}<div style="color:var(--ra-text);font-size:14px;padding:12px;background:var(--ra-tone-plain);border:1px dashed var(--ra-border-strong);">Chưa có mục tham khảo, bấm “Quét worldbook nhân vật” bên dưới để thêm</div>`;
            return;
        }
        container.innerHTML = `
        ${activeBuiltinRefs().length > 0 ? `<div style="font-size:12px;color:var(--ra-tone-info-text);background:var(--ra-tone-info);border:1px solid var(--ra-border);border-radius:4px;padding:6px 10px;margin-bottom:8px;">📌 Tham khảo có sẵn: ${h(activeBuiltinRefs().map((b) => b.label).join(', '))} (không cần quét, dùng được ở phần tích tham khảo của mọi nhiệm vụ, nhiệm vụ mới mặc định tích; nếu worldbook có mục trùng tên thì tự dùng mục của bạn)</div>` : ''}
        <div class="ref-group ${ui.refAddedCollapsed ? 'collapsed' : ''}">
            <div class="ref-group-header" data-ref-group="added">
                <span class="fold-arrow">▼</span>
                <span>✅ Đã thêm vào tham khảo</span>
                <span class="ref-group-count">${ui.refs.length}</span>
                <span class="help-tip" data-tip="Các mục đã chọn vào kho tham khảo.&#10;Bấm dòng này để xem/thu gọn.&#10;Muốn thêm bớt thì bấm quét rồi tích trong danh sách quét">?</span>
            </div>
            <div class="ref-group-body">
                ${ui.refs.map((ref) => `<div class="ref-item"><span style="color:var(--ra-text);font-size:14px;font-weight:600;">${h(ref.entryKey || '')}</span></div>`).join('')}
            </div>
        </div>`;
        return;
    }

    if (!Array.isArray(ui.scannedKeys) || ui.scannedKeys.length === 0) {
        container.innerHTML = '<div style="color:var(--ra-text);font-size:14px;padding:12px;background:var(--ra-tone-plain);border:1px dashed var(--ra-border-strong);">Chưa có kết quả quét, hãy bấm “Quét worldbook nhân vật”</div>';
        return;
    }

    const addedList = ui.refs.map((ref) => ({
        key: String(ref.entryKey || ''),
        inScan: ui.scannedKeys.includes(ref.entryKey),
    }));
    const addedKeySet = new Set(addedList.map((x) => x.key));
    const newKeys = ui.scannedKeys.filter((k) => !addedKeySet.has(k));

    const renderItem = (entryKey, checked, extra = '') => `
        <label class="ref-item" style="cursor:pointer;">
            <input type="checkbox" class="ref-scan-cb" data-key="${h(entryKey)}" ${checked ? 'checked' : ''}>
            <span style="color:var(--ra-text);font-size:14px;font-weight:600;">${h(entryKey)}</span>
            ${extra}
        </label>`;

    container.innerHTML = `
        <div style="margin-bottom:8px;">
            <input type="text" class="ref-scan-filter" placeholder="🔍 Nhập từ khoá để lọc mục (không cần gõ dấu)..." value="${h(ui.refFilter || '')}" style="width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid var(--ra-border-strong);border-radius:4px;font-size:13px;">
        </div>
        <div class="ref-group ${ui.refAddedCollapsed ? 'collapsed' : ''}">
            <div class="ref-group-header" data-ref-group="added">
                <span class="fold-arrow">▼</span>
                <span>✅ Đã thêm vào tham khảo</span>
                <span class="ref-group-count">${addedList.length}</span>
            </div>
            <div class="ref-group-body">
                ${addedList.length > 0
                    ? addedList.map((x) => renderItem(x.key, true, x.inScan ? '' : '<span style="font-size:11px;color:var(--ra-tone-warn-text);background:var(--ra-tone-warn);border:1px solid #ffc107;border-radius:3px;padding:0 5px;margin-left:6px;">⚠ Quét không thấy</span>')).join('')
                    : '<div class="ref-group-empty">Chưa thêm mục nào</div>'}
            </div>
        </div>
        <div class="ref-group">
            <div class="ref-group-header" data-ref-group="new">
                <span class="fold-arrow">▼</span>
                <span>🆕 Chưa thêm (kết quả quét)</span>
                <span class="ref-group-count new">${newKeys.length}</span>
            </div>
            <div class="ref-group-body">
                ${newKeys.length > 0
                    ? newKeys.map((k) => renderItem(k, false)).join('')
                    : '<div class="ref-group-empty">Mọi mục quét được đều đã có trong kho tham khảo</div>'}
            </div>
        </div>`;

    const scanFilter = container.querySelector('.ref-scan-filter');
    if (scanFilter) {
        on(scanFilter, 'input', () => {
            ui.refFilter = scanFilter.value;
            applyRefFilter(container, scanFilter.value);
        });
        applyRefFilter(container, ui.refFilter);
    }
}

function applyRefFilter(container, text) {
    container.querySelectorAll('.ref-item').forEach((label) => {
        label.style.display = matchesSearch(label.textContent, text) ? '' : 'none';
    });
}

function applyPromptFilter(select, text) {
    select.querySelectorAll('option').forEach((opt) => {
        if ((opt.value === '' && !opt.disabled) || opt.selected) { opt.hidden = false; return; }
        opt.hidden = !matchesSearch(opt.dataset.search || opt.textContent, text);
    });
    select.querySelectorAll('optgroup').forEach((group) => {
        group.hidden = [...group.children].every((opt) => opt.hidden);
    });
}

function wireRefPoolControls() {
    on($('ra_scan_refs_btn'), 'click', async () => {
        try {
            window.toastr?.info?.('🔍 Đang quét mục trong worldbook nhân vật...');
            ui.scannedKeys = await scanRefEntries();
            ui.scanMode = true;
            renderRefPool();
            window.toastr?.success?.(`✅ Quét xong, có ${ui.scannedKeys.length} từ khoá`);
        } catch (e) {
            window.toastr?.error?.(`Quét thất bại: ${e.message}`);
        }
    });

    on($('ra_refs_save'), 'click', async () => {
        try {
            if (ui.scanMode) {
                const checkedKeys = [...document.querySelectorAll('.ref-scan-cb:checked')]
                    .map((cb) => String(cb.dataset.key || '').trim())
                    .filter(Boolean);

                const usedVarNames = new Set();
                const oldByKey = new Map((ui.refs || []).map((ref) => [String(ref.entryKey || ''), ref]));

                const nextRefs = checkedKeys.map((entryKey) => {
                    const old = oldByKey.get(entryKey);
                    const varName = (old?.varName && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(old.varName))
                        ? (usedVarNames.add(old.varName), old.varName)
                        : buildAutoVarName(entryKey, usedVarNames);
                    return {
                        entryKey,
                        varName,
                        label: (old?.label && String(old.label).trim()) ? String(old.label).trim() : entryKey,
                    };
                });

                ui.tasks = collectTasksFromUI();
                ui.refs = nextRefs;
                ui.scanMode = false;
                renderRefPool();
                renderTaskSlots();
            }
            await saveCurrentSchemeFromUI();
            config.flushCardPersistNow().catch(() => { /* flush 内部已上报错误 */ });
            window.toastr?.success?.(`✅ Đã lưu ${ui.refs.length} mục tham khảo (chỉ giữ mục được tích)`);
        } catch (e) {
            window.toastr?.error?.('Lưu thất bại: ' + e.message);
        }
    });
}

function collectTasksFromUI() {
    const tasks = [];
    document.querySelectorAll('.task-card[data-id]').forEach((card) => {
        const id = parseInt(card.dataset.id, 10);
        if (isNaN(id)) return;

        const useRefs = [...card.querySelectorAll(`.ref-cb[data-id="${id}"]:checked`)].map((cb) => cb.dataset.var);
        const useOutputs = [...card.querySelectorAll(`.output-cb[data-id="${id}"]:checked`)].map((cb) => cb.dataset.var);

        const insertPosition = parseInt(card.querySelector(`.task-position[data-id="${id}"]`)?.value, 10) || 0;
        const depth = parseInt(card.querySelector(`.task-depth[data-id="${id}"]`)?.value, 10) || 4;
        const order = parseInt(card.querySelector(`.task-order[data-id="${id}"]`)?.value, 10) || 100;

        const cyclePosRaw = (card.querySelector(`.task-floor[data-id="${id}"]`)?.value || '')
            .split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n) && n > 0);
        const firstPos = cyclePosRaw.length > 0 ? cyclePosRaw[0] : 0;

        tasks.push(config.normalizeTask({
            id,
            enabled: !!card.querySelector(`.task-enabled[data-id="${id}"]`)?.checked,
            displayName: card.querySelector(`.task-name[data-id="${id}"]`)?.value || '',
            cyclePositions: cyclePosRaw,
            cyclePosition: firstPos,
            triggerFloor: firstPos,
            promptKey: card.querySelector(`.task-prompt-select[data-id="${id}"]`)?.value || '',
            outputKey: card.querySelector(`.task-output[data-id="${id}"]`)?.value || '',
            extraKeys: card.querySelector(`.task-extrakeys[data-id="${id}"]`)?.value || '',
            outputVarName: `task_${id}_Output`,
            outputConstant: !!card.querySelector(`.task-const[data-id="${id}"]`)?.checked,
            outputDisable: card.querySelector(`.task-hide[data-id="${id}"]`)?.checked ? 1 : 0,
            selective: !!card.querySelector(`.task-sel[data-id="${id}"]`)?.checked,
            selectiveKeysEnabled: !!card.querySelector(`.task-selkeys-enabled[data-id="${id}"]`)?.checked,
            selectiveKeys: (card.querySelector(`.task-selkeys-enabled[data-id="${id}"]`)?.checked
                ? (card.querySelector(`.task-selkeys-input[data-id="${id}"]`)?.value || '').split(',').map((s) => s.trim()).filter(Boolean)
                : []),
            keywordScanEnabled: !!card.querySelector(`.task-keyword-scan-enabled[data-id="${id}"]`)?.checked,
            keywordScanKeywords: [...card.querySelectorAll(`.task-keyword-scan-input[data-id="${id}"]`)].map((input) => input.value.trim()).filter(Boolean),
            manualOnly: !!card.querySelector(`.task-manual-only[data-id="${id}"]`)?.checked,
            readChatVars: !!card.querySelector(`.task-read-chat-vars[data-id="${id}"]`)?.checked,
            readTagMode: card.querySelector(`.task-readtag-mode[data-id="${id}"]`)?.value || '',
            readTags: (card.querySelector(`.task-readtags[data-id="${id}"]`)?.value || '').split(',').map((s) => s.trim()).filter(Boolean),
            noRecursion: !!card.querySelector(`.task-no-recursion[data-id="${id}"]`)?.checked,
            position: insertPosition,
            depth,
            order,
            useReferences: useRefs,
            useOutputs: useOutputs,
        }));
    });

    // 导演模式字段（优先级/简介在导演页编辑，任务卡不渲染）从 ui.tasks 合并回传，避免重建任务对象时丢失
    for (const t of tasks) {
        const prev = (ui.tasks || []).find((pt) => pt.id === t.id);
        if (prev) {
            t.directorPriority = Number.isFinite(Number(prev.directorPriority)) ? Math.round(Number(prev.directorPriority)) : 0;
            t.directorSummary = String(prev.directorSummary || '');
        }
    }

    const refKeyByVar = new Map((ui.refs || []).map((r) => [String(r.varName || ''), String(r.entryKey || '').trim()]));
    const outputKeyByVar = new Map(tasks.map((t) => [String(t.outputVarName || `task_${t.id}_Output`), String(t.outputKey || '').trim()]));

    for (const t of tasks) {
        const selectedRefKeys = (Array.isArray(t.useReferences) ? t.useReferences : [])
            .map((varName) => refKeyByVar.get(String(varName || '')) || '')
            .filter(Boolean);
        const selfOutputVar = String(t.outputVarName || `task_${t.id}_Output`);
        t.useOutputs = (Array.isArray(t.useOutputs) ? t.useOutputs : []).filter((varName) => {
            if (String(varName || '') === selfOutputVar) return true;
            const outKey = outputKeyByVar.get(String(varName || ''));
            if (!outKey) return true;
            return !selectedRefKeys.some((refKey) => namesSimilar(refKey, outKey));
        });
    }
    return tasks;
}

function renderKeywordScanRows(task) {
    const keywords = Array.isArray(task.keywordScanKeywords) ? task.keywordScanKeywords.map(String) : [];
    if (keywords.length === 0) {
        return '<div style="font-size:12px;color:var(--ra-text-2);padding:6px 0;">Chưa điền từ khoá: đến chu kỳ thì mặc định gửi phân tích</div>';
    }
    return keywords.map((keyword, idx) => `
        <div style="display:flex;gap:8px;align-items:center;margin-bottom:6px;">
            <input class="task-keyword-scan-input w250" data-id="${task.id}" value="${h(keyword)}" placeholder="Nhập từ khoá trong chính văn">
            <button type="button" class="btn outline small task-keyword-remove" data-id="${task.id}" data-index="${idx}">Xoá</button>
        </div>
    `).join('');
}

function renderTaskSlots() {
    const container = $('ra_task_slots');
    if (!container) return;

    if (ui.tasks.length === 0) {
        container.innerHTML = '<div class="empty-tasks">Chưa có nhiệm vụ, bấm nút “Thêm nhiệm vụ mới” bên dưới để tạo</div>';
        return;
    }

    container.innerHTML = ui.tasks.map((task) => {
        const positions = activePositionsOf(task);
        const positionsStr = positions.join(',') || '';
        const currentPrompt = String(task.promptKey || '').trim();
        return `
        <div class="task-card ${task.enabled ? '' : 'disabled'} ${ui.expandedTasks.has(task.id) ? '' : 'collapsed'}" data-id="${task.id}">
            <div class="task-card-header">
                <button type="button" class="task-toggle-btn" data-id="${task.id}" title="Mở/thu gọn cấu hình chi tiết của nhiệm vụ này">${ui.expandedTasks.has(task.id) ? '▾' : '▸'} Cấu hình</button>
                <label class="inline"><input type="checkbox" class="task-enabled" data-id="${task.id}" ${task.enabled ? 'checked' : ''}> Bật</label>
                <span class="task-card-title">#${task.id}</span>
                <input class="task-name w120" data-id="${task.id}" value="${h(task.displayName || '')}" placeholder="Tên nhiệm vụ">
                <label class="inline" title="Kích hoạt ở phản hồi AI thứ mấy trong chu kỳ (nhận nhiều giá trị, cách nhau bằng dấu phẩy, ví dụ 5,10,15)">Vị trí chu kỳ<input class="task-floor w120" data-id="${task.id}" value="${h(positionsStr)}" placeholder="5,10,15"></label>
                <button type="button" class="task-delete-btn" data-id="${task.id}">✕ Xoá</button>
            </div>
            <div class="task-card-body">
                <div class="form-row">
                    <span class="form-label">Mục prompt</span>
                    <span class="form-value" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                        <input type="text" class="task-prompt-filter w250" data-id="${task.id}" value="${h(ui.taskPromptFilters[task.id] || '')}" placeholder="🔍 Lọc mục (không cần gõ dấu)...">
                        <select class="task-prompt-select w250" data-id="${task.id}">${promptOptionsHtml(currentPrompt)}</select>
                        <button type="button" class="btn outline small task-scan-prompt" data-id="${task.id}">🔍 Quét lại mục</button>
                    </span>
                </div>
                <div class="tip task-prompt-hint" data-id="${task.id}" style="display:none;margin-top:0;padding:6px 8px;font-size:11px;"></div>
                <div class="form-row">
                    <span class="form-label">Mục đầu ra</span>
                    <input class="task-output w250" data-id="${task.id}" value="${h(task.outputKey || '')}" placeholder="Từ khoá worldbook">
                </div>
                <div class="tip" style="margin-top:0;padding:6px 8px;font-size:11px;">
                    Đây là tên mục trong worldbook trò chuyện nơi ghi kết quả phân tích, đừng trùng với “Mục prompt”.
                </div>
                <div class="form-row" style="background:var(--ra-tone-ok);padding:8px 10px;border-radius:3px;">
                    <span class="form-label">📤 Biến đầu ra</span>
                    <code style="font-size:14px;font-weight:700;color:var(--ra-tone-info-text);">{{task_${task.id}_Output}}</code>
                    <span style="font-size:12px;color:var(--ra-text-2);margin-left:8px;">← Nhiệm vụ khác dùng biến này để tham chiếu đầu ra của nhiệm vụ này</span>
                </div>
                <div class="form-row">
                    <span class="form-label">Từ khoá thêm</span>
                    <input class="task-extrakeys w250" data-id="${task.id}" value="${h(task.extraKeys || '')}" placeholder="Tên nhân vật..., cách nhau bằng dấu phẩy">
                </div>
                <div class="form-row">
                    <span class="form-label">Lọc thẻ</span>
                    <span class="form-value" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                        <select class="task-readtag-mode w150" data-id="${task.id}" title="Cách xử lý thẻ trong chính văn khi đọc">
                            <option value="">Không lọc (nguyên văn)</option>
                            <option value="include" ${task.readTagMode === 'include' ? 'selected' : ''}>Chỉ đọc các thẻ đã liệt kê (lấy nội dung bên trong)</option>
                            <option value="exclude" ${task.readTagMode === 'exclude' ? 'selected' : ''}>Bỏ các thẻ đã liệt kê</option>
                        </select>
                        <input class="task-readtags w250" data-id="${task.id}" value="${h((task.readTags || []).join(','))}" placeholder="Tên thẻ, cách nhau bằng dấu phẩy, ví dụ: maintext">
                    </span>
                </div>
                <div class="form-row">
                    <span class="form-label">Cách kích hoạt</span>
                    <span class="form-value" style="display:flex;flex-direction:column;gap:8px;align-items:flex-start;">
                        <label class="inline"><input type="checkbox" class="task-manual-only" data-id="${task.id}" ${task.manualOnly ? 'checked' : ''}> Chỉ kích hoạt bằng tay (tách khỏi chu kỳ và đạo diễn, chỉ giữ lệnh/chạy tay từ giao diện và quét từ khoá)</label>
                        <span style="font-size:11px;color:var(--ra-text-3);">Hợp với nhiệm vụ gắn giao diện (tìm địch/cửa hàng/hợp đồng...): chỉ chạy khi mở giao diện hoặc bấm nút, AI không tự chạy</span>
                    </span>
                </div>
                <div class="form-row">
                    <span class="form-label">Quét chính văn</span>
                    <span class="form-value" style="display:flex;flex-direction:column;gap:8px;align-items:flex-start;">
                        <label class="inline"><input type="checkbox" class="task-keyword-scan-enabled" data-id="${task.id}" ${task.keywordScanEnabled ? 'checked' : ''}> Dùng cơ chế quét từ khoá</label>
                        <div class="task-keyword-scan-wrap ${task.keywordScanEnabled ? '' : 'hidden'}" data-id="${task.id}" style="width:100%;">
                            <div class="task-keyword-scan-list" data-id="${task.id}">${renderKeywordScanRows(task)}</div>
                            <button type="button" class="btn outline small task-keyword-add" data-id="${task.id}">Thêm từ khoá</button>
                            <div class="tip" style="margin-top:6px;padding:6px 8px;font-size:11px;">
                                Tích vào thì quét chính văn trước khi gửi API; chưa điền từ khoá thì đến chu kỳ vẫn phân tích như thường; điền nhiều từ khoá thì chỉ cần khớp một từ là gửi. Khớp theo trọn từ và có phân biệt dấu: “An” không khớp với “Lan”, “ma” không khớp với “mà”.
                            </div>
                        </div>
                    </span>
                </div>
                <div class="form-row">
                    <span class="form-label">Đọc biến</span>
                    <span class="form-value" style="display:flex;flex-direction:column;gap:6px;align-items:flex-start;">
                        <label class="inline"><input type="checkbox" class="task-read-chat-vars" data-id="${task.id}" ${task.readChatVars ? 'checked' : ''}> Đọc biến mới nhất</label>
                        <span class="tip" style="padding:4px 8px;font-size:11px;">Tích vào thì khi phân tích sẽ tiêm giá trị mới nhất của biến trò chuyện (gồm biến toàn cục) vào prompt làm tư liệu; chỉ đọc chính biến, không đọc lịch sử biến.</span>
                    </span>
                </div>
                <div class="form-row">
                    <span class="form-label">Thuộc tính đầu ra</span>
                    <span class="form-value" style="display:flex;gap:12px;flex-wrap:wrap;">
                        <label class="inline"><input type="checkbox" class="task-const output-mode-radio" data-id="${task.id}" data-group="task_${task.id}" ${task.outputConstant ? 'checked' : ''}> 🔵 Đèn xanh dương</label>
                        <label class="inline"><input type="checkbox" class="task-sel output-mode-radio" data-id="${task.id}" data-group="task_${task.id}" ${task.selective ? 'checked' : ''}> 🟢 Đèn xanh lá</label>
                        <label class="inline"><input type="checkbox" class="task-hide output-mode-radio" data-id="${task.id}" data-group="task_${task.id}" ${task.outputDisable ? 'checked' : ''}> ⚫ Tắt mục</label>
                        <span style="border-left:1px solid var(--ra-border-strong);padding-left:12px;margin-left:4px;">
                            <label class="inline"><input type="checkbox" class="task-no-recursion" data-id="${task.id}" ${task.noRecursion ? 'checked' : ''}> 🚫 Không đệ quy</label>
                        </span>
                    </span>
                </div>
                <div class="tip" style="margin-top:4px;margin-bottom:8px;padding:6px 8px;font-size:11px;">
                    🔵 Đèn xanh dương = luôn kích hoạt | 🟢 Đèn xanh lá = theo từ khoá | ⚫ Tắt mục = không tiêm vào truyện | 🚫 Không đệ quy = cấm kích hoạt đệ quy
                </div>
                <div class="form-row">
                    <span class="form-label">Từ khoá lọc</span>
                    <span class="form-value" style="display:flex;flex-direction:column;gap:6px;align-items:flex-start;">
                        <label class="inline"><input type="checkbox" class="task-selkeys-enabled" data-id="${task.id}" ${task.selectiveKeysEnabled ? 'checked' : ''}> Dùng từ khoá lọc tuỳ chọn</label>
                        <input class="task-selkeys-input w250" data-id="${task.id}" value="${h((Array.isArray(task.selectiveKeys) ? task.selectiveKeys : []).join(', '))}" placeholder="Cách nhau bằng dấu phẩy, ví dụ: nsfw" ${task.selectiveKeysEnabled ? '' : 'hidden'}>
                        <span class="tip" style="padding:4px 8px;font-size:11px;">Chỉ có hiệu lực với mục đầu ra 🟢 Đèn xanh lá: tích và điền nội dung thì mục cần khớp cùng lúc “từ khoá chính + từ khoá lọc” mới kích hoạt; không tích thì mục đầu ra không bao giờ mang từ khoá lọc (phần sót lại từ trước sẽ tự được dọn).</span>
                    </span>
                </div>
                <div class="form-row">
                    <span class="form-label">📍 Vị trí chèn</span>
                    <span class="form-value" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                        <select class="task-position w150" data-id="${task.id}">
                            <option value="0" ${(task.position ?? 0) === 0 ? 'selected' : ''}>Trước thiết lập nhân vật</option>
                            <option value="1" ${task.position === 1 ? 'selected' : ''}>Sau thiết lập nhân vật</option>
                            <option value="4" ${task.position === 4 ? 'selected' : ''}>Theo độ sâu @D</option>
                        </select>
                        <span class="task-depth-wrap ${task.position === 4 ? '' : 'hidden'}" data-id="${task.id}">
                            <label class="inline">Độ sâu<input class="task-depth w100" data-id="${task.id}" type="number" min="0" max="999" value="${task.depth ?? 4}" placeholder="4"></label>
                        </span>
                        <label class="inline">Thứ tự<input class="task-order w100" data-id="${task.id}" type="number" min="0" max="9999" value="${task.order ?? 100}" placeholder="100"></label>
                    </span>
                </div>
                <div class="form-row">
                    <span class="form-label">Tham chiếu kho tham khảo</span>
                    <div class="checkbox-group task-refs" data-id="${task.id}"></div>
                </div>
                <div class="form-row">
                    <span class="form-label">Tham chiếu đầu ra nhiệm vụ</span>
                    <div class="checkbox-group task-outputs" data-id="${task.id}"></div>
                </div>
            </div>
        </div>`;
    }).join('');

    container.querySelectorAll('.task-enabled').forEach((cb) => {
        on(cb, 'change', () => {
            const id = parseInt(cb.dataset.id, 10);
            const card = container.querySelector(`.task-card[data-id="${id}"]`);
            if (card) card.classList.toggle('disabled', !cb.checked);
            renderCycleInfo();
        });
    });

    container.querySelectorAll('.task-delete-btn').forEach((btn) => {
        on(btn, 'click', () => {
            const id = parseInt(btn.dataset.id, 10);
            const idx = ui.tasks.findIndex((t) => t.id === id);
            if (idx >= 0) {
                const name = ui.tasks[idx].displayName || `Nhiệm vụ #${id}`;
                if (window.confirm(`Xoá “${name}”?`)) {
                    ui.tasks = collectTasksFromUI();
                    const delIdx = ui.tasks.findIndex((t) => t.id === id);
                    if (delIdx >= 0) ui.tasks.splice(delIdx, 1);
                    renderTaskSlots();
                    renderCycleInfo();
                    window.toastr?.info?.(`Đã xoá ${name}`);
                }
            }
        });
    });

    container.querySelectorAll('.task-scan-prompt').forEach((btn) => {
        on(btn, 'click', async () => {
            const id = parseInt(btn.dataset.id, 10);
            if (isNaN(id)) return;
            try {
                btn.disabled = true;
                btn.textContent = 'Đang quét...';
                await reloadPromptEntries();
                window.toastr?.success?.(`✅ Đã đọc lại ${ui.promptEntries.length} mục`);
            } catch (e) {
                window.toastr?.error?.(`Quét thất bại: ${e.message}`);
            } finally {
                btn.textContent = '🔍 Quét lại mục';
                btn.disabled = false;
            }
        });
    });

    container.querySelectorAll('.task-floor').forEach((input) => {
        on(input, 'input', renderCycleInfo);
    });
    container.querySelectorAll('.task-name').forEach((input) => {
        on(input, 'input', renderCycleInfo);
    });
    container.querySelectorAll('.task-position').forEach((sel) => {
        on(sel, 'change', () => {
            const depthWrap = container.querySelector(`.task-depth-wrap[data-id="${sel.dataset.id}"]`);
            if (depthWrap) depthWrap.classList.toggle('hidden', sel.value !== '4');
        });
    });
    container.querySelectorAll('.output-mode-radio').forEach((cb) => {
        on(cb, 'change', () => {
            if (!cb.checked) return;
            const group = cb.dataset.group;
            if (!group) return;
            container.querySelectorAll(`.output-mode-radio[data-group="${group}"]`).forEach((other) => {
                if (other !== cb) other.checked = false;
            });
        });
    });
    container.querySelectorAll('.task-selkeys-enabled').forEach((cb) => {
        on(cb, 'change', () => {
            const input = container.querySelector(`.task-selkeys-input[data-id="${cb.dataset.id}"]`);
            if (input) input.hidden = !cb.checked;
        });
    });
    container.querySelectorAll('.task-keyword-scan-enabled').forEach((cb) => {
        on(cb, 'change', () => {
            const id = parseInt(cb.dataset.id, 10);
            const task = ui.tasks.find((t) => t.id === id);
            if (task) task.keywordScanEnabled = cb.checked;
            const wrap = container.querySelector(`.task-keyword-scan-wrap[data-id="${id}"]`);
            if (wrap) wrap.classList.toggle('hidden', !cb.checked);
        });
    });
    container.querySelectorAll('.task-keyword-add').forEach((btn) => {
        on(btn, 'click', () => {
            const id = parseInt(btn.dataset.id, 10);
            ui.tasks = collectTasksFromUI();
            const task = ui.tasks.find((t) => t.id === id);
            if (!task) return;
            task.keywordScanEnabled = true;
            task.keywordScanKeywords = [...(task.keywordScanKeywords || []).map(String), ''];
            renderTaskSlots();
        });
    });
    container.querySelectorAll('.task-keyword-remove').forEach((btn) => {
        on(btn, 'click', () => {
            const id = parseInt(btn.dataset.id, 10);
            const index = parseInt(btn.dataset.index, 10);
            ui.tasks = collectTasksFromUI();
            const task = ui.tasks.find((t) => t.id === id);
            if (!task || isNaN(index)) return;
            task.keywordScanKeywords = (task.keywordScanKeywords || []).filter((_, i) => i !== index);
            renderTaskSlots();
        });
    });
    container.querySelectorAll('.task-keyword-scan-input').forEach((input) => {
        on(input, 'input', () => {
            const id = parseInt(input.dataset.id, 10);
            const task = ui.tasks.find((t) => t.id === id);
            if (!task) return;
            task.keywordScanKeywords = [...container.querySelectorAll(`.task-keyword-scan-input[data-id="${id}"]`)].map((el) => el.value);
        });
    });

    container.querySelectorAll('.task-prompt-filter').forEach((input) => {
        const id = parseInt(input.dataset.id, 10);
        on(input, 'input', () => {
            ui.taskPromptFilters[id] = input.value;
            const select = container.querySelector(`.task-prompt-select[data-id="${id}"]`);
            if (select) applyPromptFilter(select, input.value);
        });
        const select = container.querySelector(`.task-prompt-select[data-id="${id}"]`);
        if (!select) return;
        applyPromptFilter(select, ui.taskPromptFilters[id] || '');
        renderPromptHint(id, select.value);
        on(select, 'change', () => renderPromptHint(id, select.value));
    });
    if (ui.promptEntries === null) {
        ui.promptEntries = undefined; // đang đọc, tránh gọi lặp
        reloadPromptEntries().catch((e) => log(`prompt entries not loaded: ${e?.message || e}`));
    }

    updateRefCheckboxes();
}

/**
 * 当前可勾选的内置参考条目：参考池中存在同关键词条目时该内置项被遮蔽（隐藏），
 * 此时勾选"约束库"勾的是创作者自己加入池中的条目；引擎侧始终世界书优先，
 * 无论面板状态如何都会正确解析（世界书有同名条目即使用户条目，读不到才用内置内容）。
 * 注意：只看已加入参考池的条目——扫描到但未加入参考池的同关键词条目不遮蔽
 * （那不是"已创造的参考条目"，隐藏会导致默认勾选丢失可勾复选框）。
 */
function activeBuiltinRefs() {
    const candidates = (ui.refs || []).map((r) => r.entryKey);
    return BUILTIN_REFERENCES.filter((b) => !findShadowingKey(b, candidates));
}

function updateRefCheckboxes() {
    const activeBuiltins = activeBuiltinRefs();
    document.querySelectorAll('.task-refs').forEach((el) => {
        const id = parseInt(el.dataset.id, 10);
        const task = ui.tasks.find((t) => t.id === id);
        const used = task?.useReferences || [];
        const items = [
            ...ui.refs.map((ref) => {
                const checked = used.includes(ref.varName) ? 'checked' : '';
                return `<label><input type="checkbox" class="ref-cb" data-id="${id}" data-var="${h(ref.varName)}" ${checked}> ${h(ref.label || ref.varName)}</label>`;
            }),
            ...activeBuiltins.map((b) => {
                const checked = used.includes(b.varName) ? 'checked' : '';
                return `<label title="Nội dung thư viện ràng buộc có sẵn trong tiện ích (chuẩn kiểm tra chống văn sáo). Nếu worldbook có mục trùng tên thì mục này tự ẩn, khi phân tích sẽ dùng mục của bạn."><input type="checkbox" class="ref-cb" data-id="${id}" data-var="${h(b.varName)}" ${checked}> ${h(b.label)} (có sẵn)</label>`;
            }),
        ];
        el.innerHTML = items.join('') || '<span style="color:var(--ra-text-2);font-size:13px;">không</span>';
    });

    const outputVars = ui.tasks.map((t) => ({ varName: t.outputVarName || `task_${t.id}_Output`, label: t.displayName || `Nhiệm vụ #${t.id}`, id: t.id }));
    document.querySelectorAll('.task-outputs').forEach((el) => {
        const currentId = parseInt(el.dataset.id, 10);
        const task = ui.tasks.find((t) => t.id === currentId);
        const used = task?.useOutputs || [];
        el.innerHTML = outputVars.map((o) => {
            const isSelf = o.id === currentId;
            const checked = used.includes(o.varName) ? 'checked' : '';
            const label = isSelf ? `${h(o.label)} (kết quả lần trước)` : h(o.label);
            const style = isSelf ? 'background:var(--ra-tone-ok);border-color:#4caf50;' : '';
            return `<label style="${style}"><input type="checkbox" class="output-cb" data-id="${currentId}" data-var="${h(o.varName)}" ${checked}> ${label}</label>`;
        }).join('') || '<span style="color:var(--ra-text-2);font-size:13px;">không</span>';
    });
}

function renderCycleInfo() {
    const lengthBadge = $('ra_cycle_length_badge');
    const counterBadge = $('ra_cycle_counter_badge');
    const timeline = $('ra_cycle_timeline');
    const taskList = $('ra_cycle_task_list');
    if (!lengthBadge || !timeline || !taskList) return;

    const c = ctx();
    const currentCounter = c ? countAiReplies(c.chat) : 0;

    // 导演模式：时间线动态跟随导演计划（绝对楼层），不再读静态周期位置
    const ds = engine.getEngineState()?.director;
    if (ds?.enabled) {
        renderDirectorCycle(ds, { lengthBadge, counterBadge, timeline, taskList, currentCounter });
        return;
    }

    const tasksFromUI = [];
    document.querySelectorAll('.task-card[data-id]').forEach((card) => {
        const taskId = parseInt(card.dataset.id, 10);
        if (isNaN(taskId)) return;
        const enabled = !!card.querySelector(`.task-enabled[data-id="${taskId}"]`)?.checked;
        const name = card.querySelector(`.task-name[data-id="${taskId}"]`)?.value || `Nhiệm vụ #${taskId}`;
        const positionsRaw = (card.querySelector(`.task-floor[data-id="${taskId}"]`)?.value || '')
            .split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n) && n > 0);
        if (enabled && positionsRaw.length > 0) {
            tasksFromUI.push({ id: taskId, name, positions: positionsRaw });
        }
    });

    if (tasksFromUI.length === 0) {
        lengthBadge.textContent = 'Độ dài chu kỳ: chưa cấu hình nhiệm vụ';
        counterBadge.textContent = `Phản hồi AI: ${currentCounter}`;
        timeline.innerHTML = `
            <div class="cycle-track"><div class="cycle-axis"></div></div>
            <div style="text-align:center;padding:16px;color:var(--ra-text-2);position:relative;z-index:1;">Hãy thêm nhiệm vụ phân tích</div>`;
        taskList.innerHTML = '';
        return;
    }

    let maxPosition = 0;
    for (const task of tasksFromUI) {
        const taskMax = Math.max(...task.positions);
        if (taskMax > maxPosition) maxPosition = taskMax;
    }
    const currentPosition = maxPosition > 0 ? ((currentCounter % maxPosition) || maxPosition) : 0;

    lengthBadge.textContent = `Độ dài chu kỳ: ${maxPosition} phản hồi AI`;
    counterBadge.textContent = `Phản hồi AI: ${currentCounter} (vị trí ${currentPosition})`;
    counterBadge.title = 'Số tầng phản hồi AI hiện tại (tính từ lịch sử chat, không cần đặt lại)';

    const allEvents = tasksFromUI
        .map((task) => ({
            position: Math.min(...task.positions),
            positionsDisplay: task.positions.join(','),
            name: task.name,
            allPositions: task.positions,
        }))
        .sort((a, b) => a.position - b.position);

    let prevLeftPercent = -100;
    allEvents.forEach((event) => {
        const leftPercent = 10 + (event.position / maxPosition) * 80;
        const gap = leftPercent - prevLeftPercent;
        if (gap >= 20) event._level = 'l1';
        else if (gap >= 11) event._level = 'l2';
        else event._level = 'l3';
        prevLeftPercent = leftPercent;
    });
    for (let i = 1; i < allEvents.length; i++) {
        if (allEvents[i]._level === 'l3' && allEvents[i - 1]._level === 'l3' && i % 2 === 0) {
            allEvents[i]._level = 'l2';
        }
    }

    let trackHtml = '<div class="cycle-track"><div class="cycle-axis"></div>';
    allEvents.forEach((event) => {
        const leftPercent = 10 + (event.position / maxPosition) * 80;
        trackHtml += `
            <div class="cycle-marker ${event._level || 'l1'}" style="left:${leftPercent}%;">
                <span class="marker-line task"></span>
                <span class="marker-dot task"></span>
                <span class="marker-floor">vị trí ${event.positionsDisplay}</span>
                <span class="marker-label">${h(event.name)}</span>
            </div>`;
    });
    trackHtml += `
        <div class="cycle-marker l1" style="left:96%;opacity:0.65;">
            <span class="marker-line" style="background:#8a8a8a;box-shadow:none;"></span>
            <span class="marker-dot end"></span>
            <span class="marker-floor">Hết chu kỳ</span>
            <span class="marker-label" style="font-size:10px;color:var(--ra-text-2);">🔁 Về vị trí 1</span>
        </div>`;
    trackHtml += '</div>';
    timeline.innerHTML = trackHtml;

    let listHtml = '<div style="font-size:12px;font-weight:600;color:var(--ra-text-2);margin-bottom:8px;">📋 Thứ tự chạy nhiệm vụ (theo vị trí chu kỳ):</div>';
    allEvents.forEach((event, i) => {
        const isCurrent = event.allPositions.includes(currentPosition);
        listHtml += `
            <div class="cycle-task-item" style="${isCurrent ? 'background:var(--ra-tone-info);border-color:#2196f3;' : ''}">
                <span class="floor-badge" style="${isCurrent ? 'box-shadow:0 0 0 2px #2196f3;' : ''}">vị trí ${event.positionsDisplay}</span>
                <span class="task-name">${i + 1}. ${h(event.name)}${isCurrent ? ' 👈 hiện tại' : ''}</span>
                <span class="output-var">{{task_${event.id}_Output}}</span>
            </div>`;
    });
    listHtml += `
        <div class="cycle-task-item" style="background:var(--ra-tone-plain);border-style:dashed;">
            <span class="floor-badge" style="background:#666;">Sau vị trí ${maxPosition}</span>
            <span class="task-name" style="color:var(--ra-text-2);">🔄 Bắt đầu chu kỳ mới, về vị trí 1</span>
            <span class="output-var" style="color:var(--ra-text-3);">Vòng lặp chu kỳ</span>
        </div>`;
    taskList.innerHTML = listHtml;
}

/** 导演计划图表构建（创作者时间线与玩家任务时间表共用）：🎬起点→任务点位（已触发✅）→▶当前→🎬下次导演 */
function buildDirectorCycleParts(ds, currentCounter) {
    const anchor = ds.anchor || 0;
    const nextFloor = ds.nextDirectorFloor || (anchor + ds.cycleLength);
    const span = Math.max(1, nextFloor - anchor);
    const nameOf = (taskId) => {
        const t = ui.tasks.find((x) => x.id === taskId);
        return t ? (t.displayName || `Nhiệm vụ #${t.id}`) : `Nhiệm vụ #${taskId}`;
    };
    const badge = ds.aggressive ? `Khoảng cách đạo diễn: do đạo diễn tự quyết (lần tới ở tầng ${nextFloor})` : `Độ dài chu kỳ: ${ds.cycleLength} phản hồi AI`;
    const counter = `Phản hồi AI: ${currentCounter} (lệch ${ds.offset})`;

    if (!ds.planReady) {
        return { waiting: true, waitNote: `Đang chờ đạo diễn xếp lịch (đạo diễn lần tới: tầng ${nextFloor})`, badge, counter };
    }

    const events = (ds.planAssignments || [])
        .map((a) => ({ floor: a.floor, taskId: a.taskId, name: nameOf(a.taskId) }))
        .sort((a, b) => a.floor - b.floor);

    // 标签错层（与静态时间线同规则）
    let prevLeft = -100;
    events.forEach((ev) => {
        const left = 10 + ((ev.floor - anchor) / span) * 80;
        const gap = left - prevLeft;
        ev._level = gap >= 20 ? 'l1' : gap >= 11 ? 'l2' : 'l3';
        prevLeft = left;
    });
    for (let i = 1; i < events.length; i++) {
        if (events[i]._level === 'l3' && events[i - 1]._level === 'l3' && i % 2 === 0) events[i]._level = 'l2';
    }

    let trackHtml = '<div class="cycle-track"><div class="cycle-axis"></div>';
    trackHtml += `
        <div class="cycle-marker l1" style="left:10%;">
            <span class="marker-line" style="background:#C41E3A;"></span>
            <span class="marker-dot director"></span>
            <span class="marker-floor">Tầng ${anchor}</span>
            <span class="marker-label" style="color:var(--ra-tone-danger-text);font-weight:600;">🎬 Đạo diễn</span>
        </div>`;
    events.forEach((ev) => {
        const left = 10 + ((ev.floor - anchor) / span) * 80;
        const done = ev.floor <= currentCounter;
        trackHtml += `
            <div class="cycle-marker ${ev._level}" style="left:${left}%;${done ? 'opacity:0.75;' : ''}">
                <span class="marker-line task"></span>
                <span class="marker-dot task"></span>
                <span class="marker-floor">Tầng ${ev.floor}${done ? ' ✅' : ''}</span>
                <span class="marker-label">${h(ev.name)}</span>
            </div>`;
    });
    if (currentCounter > anchor && currentCounter < nextFloor) {
        const left = 10 + ((currentCounter - anchor) / span) * 80;
        trackHtml += `
        <div class="cycle-marker l1" style="left:${left}%;">
            <span class="marker-line" style="background:#2196f3;"></span>
            <span class="marker-dot" style="background:#2196f3;"></span>
            <span class="marker-floor" style="color:var(--ra-tone-info-text);">Hiện tại</span>
            <span class="marker-label" style="font-size:10px;color:var(--ra-tone-info-text);">▶ Tầng ${currentCounter}</span>
        </div>`;
    }
    trackHtml += `
        <div class="cycle-marker l1" style="left:96%;opacity:0.85;">
            <span class="marker-line" style="background:#C41E3A;box-shadow:none;"></span>
            <span class="marker-dot director"></span>
            <span class="marker-floor">Tầng ${nextFloor}</span>
            <span class="marker-label" style="font-size:10px;color:var(--ra-tone-danger-text);">🎬 Đạo diễn lần tới${ds.aggressive ? ' (đạo diễn tự quyết)' : ''}</span>
        </div>`;
    trackHtml += '</div>';

    let listHtml = `<div style="font-size:12px;font-weight:600;color:var(--ra-text-2);margin-bottom:8px;">📋 Kế hoạch đạo diễn (lần chỉ đạo ${ds.runSeq}${ds.aggressive ? '· mạnh tay' : ''}, theo tầng):</div>`;
    events.forEach((ev, i) => {
        const done = ev.floor <= currentCounter;
        listHtml += `
            <div class="cycle-task-item" style="${done ? 'background:var(--ra-tone-ok);' : ''}">
                <span class="floor-badge" style="${done ? 'background:#2C5530;' : ''}">Tầng ${ev.floor}</span>
                <span class="task-name">${i + 1}. ${h(ev.name)}${done ? ' ✅ Đã kích hoạt' : ''}</span>
                <span class="output-var">{{task_${ev.taskId}_Output}}</span>
            </div>`;
    });
    listHtml += `
        <div class="cycle-task-item" style="background:var(--ra-tone-danger);border-style:dashed;">
            <span class="floor-badge" style="background:#C41E3A;">Tầng ${nextFloor}</span>
            <span class="task-name" style="color:var(--ra-tone-danger-text);">🎬 Đạo diễn lần tới${ds.aggressive ? ' (khoảng cách do đạo diễn tự quyết)' : `(chu kỳ ${ds.cycleLength})`}</span>
            <span class="output-var" style="color:var(--ra-text-3);">Đạo diễn xếp lịch</span>
        </div>`;

    return { waiting: false, badge, counter, track: trackHtml, list: listHtml };
}

/** 导演模式时间线（创作者面板任务页）：徽章 + 图表 + 任务列表分区渲染 */
function renderDirectorCycle(ds, els) {
    const { lengthBadge, counterBadge, timeline, taskList, currentCounter } = els;
    const parts = buildDirectorCycleParts(ds, currentCounter);
    lengthBadge.textContent = parts.badge;
    counterBadge.textContent = parts.counter;
    counterBadge.title = 'Số tầng phản hồi AI hiện tại; ở chế độ đạo diễn hiển thị theo “độ lệch tính từ lần đạo diễn trước”';
    if (parts.waiting) {
        timeline.innerHTML = `
            <div class="cycle-track"><div class="cycle-axis"></div></div>
            <div style="text-align:center;padding:16px;color:var(--ra-text-2);position:relative;z-index:1;">${parts.waitNote}</div>`;
        taskList.innerHTML = '<div style="font-size:12px;color:var(--ra-text-2);padding:8px;">Đạo diễn chưa tạo kế hoạch lần này — có thể chạy xếp lịch bằng tay ở trang đạo diễn</div>';
        return;
    }
    timeline.innerHTML = parts.track;
    taskList.innerHTML = parts.list;
}

async function saveCurrentSchemeFromUI() {
    const { data } = config.resolveConfig();
    const presets = data.presets;
    const idx = presets.findIndex((p) => p.id === ui.editingPresetId);
    if (idx < 0) return;

    const schemeName = $('ra_scheme_name_input')?.value.trim() || presets[idx].name || 'Chưa đặt tên';
    presets[idx] = {
        ...presets[idx],
        name: schemeName,
        referencePool: ui.refs,
        tasks: collectTasksFromUI(),
        nextTaskId: ui.nextTaskId,
        director: config.normalizePreset({ director: collectDirectorFromUI() }).director,
    };
    config.saveConfigData(data);
}

function loadSchemeToUI(presetId) {
    const { data } = config.resolveConfig();
    const preset = data.presets.find((p) => p.id === presetId);
    if (!preset) return;

    ui.editingPresetId = preset.id;
    $('ra_scheme_name_input').value = preset.name || 'Chưa đặt tên';

    const activateBtn = $('ra_scheme_activate_btn');
    if (activateBtn) {
        const isActive = preset.id === data.activePresetId;
        activateBtn.textContent = isActive ? '✅ Đã kích hoạt' : '🎯 Kích hoạt';
        activateBtn.disabled = isActive;
    }
    const deleteBtn = $('ra_scheme_delete_btn');
    if (deleteBtn) deleteBtn.disabled = data.presets.length <= 1;

    ui.refs = preset.referencePool ? [...preset.referencePool] : [];
    renderRefPool();

    ui.tasks = preset.tasks ? preset.tasks.map((t) => ({ ...t })) : [];
    ui.nextTaskId = preset.nextTaskId || (ui.tasks.length > 0 ? Math.max(...ui.tasks.map((t) => t.id || 0)) + 1 : 1);
    ui.director = preset.director ? config.normalizePreset({ director: preset.director }).director : config.normalizePreset({}).director;
    renderTaskSlots();
    renderCycleInfo();
    if (ui.directorViewActive) renderDirectorView();
}

// ---------- 导演模式视图 ----------

function renderDirectorRefs(dir) {
    const refs = ui.refs || [];
    if (refs.length === 0) {
        return '<span style="color:var(--ra-text-2);font-size:13px;">Kho mục tham khảo đang trống — hãy quét và thêm mục ở trang “Kho tham khảo” trước, rồi quay lại đây tích cho đạo diễn đọc.</span>';
    }
    const selected = new Set(dir.useReferences || []);
    return refs.map((ref) => `
        <label><input type="checkbox" class="director-ref-cb" data-var="${h(ref.varName)}" ${selected.has(ref.varName) ? 'checked' : ''}> ${h(ref.label || ref.entryKey)}</label>
    `).join('');
}

function renderDirectorTasks(tasks) {
    return tasks.map((t) => `
        <div class="director-task-row" style="display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap;">
            <span style="min-width:110px;font-weight:600;font-size:13px;">#${t.id} ${h(t.displayName || '')}</span>
            <label style="font-size:12px;color:var(--ra-text-2);display:flex;align-items:center;gap:4px;">Ưu tiên
                <input type="number" class="director-priority w80" data-id="${t.id}" value="${Number(t.directorPriority) || 0}" min="0" max="99">
            </label>
            <input type="text" class="director-summary w250" data-id="${t.id}" value="${h(t.directorSummary || '')}" placeholder="Giới thiệu nhiệm vụ (để trống thì tự lấy từ mục prompt)">
            <button type="button" class="btn outline small director-brief-preview" data-id="${t.id}" title="Xem trước giới thiệu nhiệm vụ mà đạo diễn sẽ nhận">👁 Xem trước</button>
        </div>
    `).join('');
}

function updateDirectorStatus() {
    const el = $('ra_director_status');
    if (!el) return;
    const ds = engine.getEngineState()?.director;
    if (!ds?.enabled) {
        el.innerHTML = '⚪ Chưa bật chu kỳ đạo diễn. Tích “Bật chu kỳ đạo diễn” rồi lưu, đạo diễn sẽ tự xếp lịch ở phản hồi AI kế tiếp (vị trí chu kỳ 1).';
        return;
    }
    const lines = [];
    if (ds.planReady) {
        const planText = (ds.planAssignments || []).map((a) => `tầng ${a.floor}→task${a.taskId}`).join(', ');
        lines.push(`✅ Kế hoạch lần chỉ đạo ${ds.runSeq} đã sẵn sàng (${ds.planCount} nhiệm vụ)${planText ? `: ${planText}` : ''}`);
    } else {
        lines.push(`⚠️ Lần chỉ đạo ${ds.runSeq} chưa có kế hoạch — chờ đạo diễn chạy${ds.lastRunOk === false ? ' (lần chạy trước thất bại, có thể chạy lại bằng tay)' : ''}`);
    }
    lines.push(`Hiện tại: lệch ${ds.offset} (số phản hồi AI từ lần đạo diễn trước) | Đạo diễn lần tới: tầng ${ds.nextDirectorFloor}${ds.aggressive ? '(chế độ mạnh tay, khoảng cách do đạo diễn tự quyết)' : `(chu kỳ ${ds.cycleLength})`} | Đã kích hoạt ${ds.wokenCount || 0} | Chạy tay trong chu kỳ này ${ds.manualRuns || 0} lần`);
    lines.push(ds.apiOverride
        ? `API đạo diễn: riêng (model=${ds.apiOverride.model || 'theo mô hình'}|url${ds.apiOverride.urlSet ? 'đã ghi đè' : 'đi theo'}|key${ds.apiOverride.keySet ? 'đã ghi đè' : 'đi theo'})`
        : 'API đạo diễn: theo API cơ bản của RUBY (chưa tích API đạo diễn riêng)');
    if (ds.lastRunOk === false && ds.lastRunReason) lines.push(`Lý do thất bại lần trước: ${h(ds.lastRunReason)}`);
    el.innerHTML = lines.join('<br>');
}

function renderDirectorView() {
    const container = $('ra_director_view');
    if (!container) return;
    const dir = ui.director || config.normalizePreset({}).director;
    ui.director = dir;
    const enabledTasks = ui.tasks.filter((t) => t.enabled);

    container.innerHTML = `
        <div class="form-section">
            <div class="form-header blue">■ Trạng thái đạo diễn <span class="director-help" data-help="Mỗi chu kỳ đạo diễn chạy một lần ở vị trí 1 và tạo bảng lịch; sau đó đến vị trí nào thì tự gọi nhiệm vụ tương ứng. Khung trạng thái hiển thị trực tiếp chu kỳ, vị trí hiện tại và mức phủ của kế hoạch.">?</span></div>
            <div class="form-body">
                <div id="ra_director_status" class="status-box">Đang tải...</div>
                <div style="display:flex;gap:10px;margin-top:10px;flex-wrap:wrap;">
                    <button id="ra_director_run" class="btn red">🎬 Chạy đạo diễn xếp lịch ngay</button>
                </div>
                <div class="tip" style="margin-top:8px;">Chạy tay sẽ khiến đạo diễn lập lại ngay chu kỳ này (đọc lại chính văn, tạo bảng lịch mới), không ảnh hưởng tham số chu kỳ đã lưu.</div>
            </div>
        </div>
        <div class="form-section">
            <div class="form-header blue">■ Tham số chu kỳ</div>
            <div class="form-body">
                <div class="form-row">
                    <span class="form-label">Bật chu kỳ đạo diễn <span class="director-help" data-help="Tích và lưu thì đạo diễn nắm việc xếp lịch: vị trí chu kỳ tĩnh của mọi nhiệm vụ thường bị bỏ qua, đạo diễn xếp vị trí kích hoạt ở vị trí 1 mỗi chu kỳ; nhiệm vụ không được xếp thì chu kỳ này không chạy. Tắt đi thì về lịch vị trí tĩnh (dấu đọc được giữ, không mất dữ liệu).">?</span></span>
                    <input type="checkbox" id="ra_director_enabled" class="director-enabled" ${dir.enabled ? 'checked' : ''}>
                </div>
                <div class="form-row">
                    <span class="form-label">Độ dài chu kỳ <span class="director-help" data-help="Một chu kỳ gồm bao nhiêu phản hồi AI. Đạo diễn luôn ở vị trí 1 (bật xong thì chạy lần đầu ở một hai phản hồi AI kế tiếp), nhiệm vụ được xếp trong khoảng vị trí 2 ~ độ dài chu kỳ. Sửa độ dài thì chu kỳ sau mới có hiệu lực.">?</span></span>
                    <input type="number" id="ra_director_cycle" class="director-cycle w120" min="2" max="200" value="${dir.cycleLength}">
                    <span style="font-size:12px;color:var(--ra-text-2);">phản hồi AI</span>
                </div>
                <div class="form-row">
                    <span class="form-label">Đạo diễn đọc lướt <span class="director-help" data-help="Mặc định tích: khi xếp lịch, mỗi tầng chính văn chỉ đọc một đoạn ở đầu và cuối (danh sách nhiệm vụ/mục tham khảo/tóm tắt vẫn đọc như thường). Nạp toàn văn làm loãng kỷ luật định dạng đầu ra, là nguyên nhân chính của lỗi đạo diễn “không bọc yaml/không đọc được vị trí, nhiệm vụ”; chất lượng xếp lịch chủ yếu dựa vào danh sách nhiệm vụ và tham khảo, không cần toàn văn. Với tiếng Việt nên để khoảng 300 ký tự mỗi đầu.">?</span></span>
                    <input type="checkbox" id="ra_director_focus_read" class="director-focus-read" ${dir.focusRead !== false ? 'checked' : ''}>
                    <span style="font-size:12px;color:var(--ra-text-2);">đầu </span>
                    <input type="number" class="director-skim-head w120" min="0" max="2000" value="${Number.isFinite(Number(dir.skimHead)) ? Number(dir.skimHead) : 300}">
                    <span style="font-size:12px;color:var(--ra-text-2);"> ký tự + cuối </span>
                    <input type="number" class="director-skim-tail w120" min="0" max="2000" value="${Number.isFinite(Number(dir.skimTail)) ? Number(dir.skimTail) : 300}">
                    <span style="font-size:12px;color:var(--ra-text-2);"> ký tự</span>
                </div>
                <div class="form-row">
                    <span class="form-label">Chế độ mạnh tay <span class="director-help" data-help="Tích vào thì đạo diễn tự quyết lần xuất hiện kế tiếp: mỗi lần xếp lịch xuất thêm “Khoảng cách đạo diễn tiếp theo” (sau bao nhiêu phản hồi AI thì chỉ đạo lại), không còn bị bó vào độ dài chu kỳ cố định — đoạn truyện dồn dập thì chỉ đạo dày, đoạn dạo đầu thì giãn ra. Đạo diễn cũng nhận số liệu thực tế của chu kỳ trước (số kế hoạch/số kích hoạt/số lần chạy tay) để tham khảo (không bật chế độ này vẫn nhận).">?</span></span>
                    <input type="checkbox" id="ra_director_aggressive" class="director-aggressive" ${dir.aggressive ? 'checked' : ''}>
                </div>
                <div class="form-row">
                    <span class="form-label">Khoảng cách tối thiểu giữa nhiệm vụ <span class="director-help" data-help="Hai lần kích hoạt liền nhau (gồm cả vị trí 1 của đạo diễn) phải cách ít nhất bao nhiêu phản hồi AI. Điền 0 = AI tự quyết theo nhịp truyện; điền N = ràng buộc cứng ghi vào prompt đạo diễn, vi phạm thì chỉ cảnh báo chứ không chặn.">?</span></span>
                    <input type="number" id="ra_director_spacing" class="director-spacing w120" min="0" max="50" value="${dir.minSpacing}">
                    <span style="font-size:12px;color:var(--ra-text-2);">0 = AI tự quyết</span>
                </div>
                <div class="form-row">
                    <span class="form-label">Tự thử lại khi lỗi <span class="director-help" data-help="Số lần tự thử lại khi đầu ra của đạo diễn sai định dạng hoặc thiếu nội dung (chỉ lỗi loại này mới thử lại; bản thân API lỗi thì không). Hết lượt thử sẽ hiện cảnh báo đỏ, chu kỳ này bỏ trống chờ chu kỳ sau, bạn có thể bấm nút ở trên để chạy lại bất cứ lúc nào.">?</span></span>
                    <input type="number" id="ra_director_retry" class="director-retry w120" min="0" max="10" value="${dir.retryLimit}">
                    <span style="font-size:12px;color:var(--ra-text-2);">lần</span>
                </div>
                <div class="form-row">
                    <span class="form-label">Mục kế hoạch <span class="director-help" data-help="Bảng lịch của đạo diễn được ghi vào mục này trong worldbook trò chuyện; mục luôn ở trạng thái đóng, không tiêm vào hội thoại, chỉ để bộ máy đọc và để kiểm tra lỗi. Để trống thì không ghi mục (lịch vẫn lưu trong metadata trò chuyện, chức năng không bị ảnh hưởng).">?</span></span>
                    <input type="text" id="ra_director_plankey" class="director-plankey w250" value="${h(dir.planKey || '')}" placeholder="ruby导演计划">
                </div>
            </div>
        </div>
        <div class="form-section">
            <div class="form-header blue">■ Mục tham khảo <span class="director-help" data-help="Tích các mục worldbook cho đạo diễn đọc — nội dung người viết cho là quan trọng với việc xếp lịch (thế giới quan, quan hệ nhân vật...) sẽ được gửi cùng prompt xếp lịch. Dùng chung các mục với kho tham khảo của nhiệm vụ phân tích, tích ở đây chỉ ảnh hưởng đạo diễn. API đạo diễn cấu hình ở trang con API của trang Người chơi.">?</span></div>
            <div class="form-body">
                <div id="ra_director_refs" class="checkbox-group">${renderDirectorRefs(dir)}</div>
            </div>
        </div>
        <div class="form-section">
            <div class="form-header blue">■ Ưu tiên và giới thiệu nhiệm vụ <span class="director-help" data-help="Ưu tiên: số càng lớn càng được ưu tiên (bằng số thì ngang cấp, 0 là bình thường), trong cùng điều kiện đạo diễn xếp nhiệm vụ số lớn trước. Giới thiệu: một câu mô tả nhiệm vụ cho đạo diễn xem, để trống thì tự lấy đoạn quanh các dấu “Mục đích nhiệm vụ / Mô tả nhiệm vụ / 该任务是为了” trong mục prompt làm giới thiệu. Bấm nút xem trước để thấy nội dung lấy được.">?</span></div>
            <div class="form-body">
                <div id="ra_director_tasks">${renderDirectorTasks(enabledTasks)}</div>
                ${enabledTasks.length === 0 ? '<div class="tip" style="margin-top:8px;">Chưa có nhiệm vụ nào bật — hãy thêm và bật nhiệm vụ ở trang cấu hình nhiệm vụ trước, đạo diễn mới có việc để xếp.</div>' : ''}
            </div>
        </div>
        <div class="btn-row" style="margin-top:12px;">
            <button id="ra_director_save" class="btn blue">💾 Lưu cấu hình đạo diễn</button>
        </div>`;
    updateDirectorStatus();
    wireDirectorViewInputs(container);
}

function collectDirectorFromUI() {
    const base = ui.director || config.normalizePreset({}).director;
    const container = $('ra_director_view');
    // 视图尚未渲染（或已切回任务页且内容被重建）时保留现有值
    if (!container || !container.innerHTML.trim()) return base;
    const num = (sel, def, min) => {
        const v = parseInt(container.querySelector(sel)?.value, 10);
        return Number.isFinite(v) ? Math.max(min, v) : def;
    };
    return {
        ...base,
        enabled: !!container.querySelector('.director-enabled')?.checked,
        cycleLength: num('.director-cycle', base.cycleLength, 2),
        aggressive: !!container.querySelector('.director-aggressive')?.checked,
        minSpacing: num('.director-spacing', base.minSpacing, 0),
        retryLimit: num('.director-retry', base.retryLimit, 0),
        focusRead: !!container.querySelector('.director-focus-read')?.checked,
        skimHead: num('.director-skim-head', 300, 0),
        skimTail: num('.director-skim-tail', 300, 0),
        planKey: container.querySelector('.director-plankey')?.value.trim() || '',
        useReferences: [...container.querySelectorAll('.director-ref-cb:checked')].map((el) => el.dataset.var),
    };
}

function wireDirectorViewInputs(container) {
    on(container.querySelector('.director-enabled'), 'change', (e) => {
        ui.director.enabled = e.target.checked;
        triggerAutoSave();
        engine.reinit();
        updateDirectorStatus();
    });
    on(container.querySelector('.director-cycle'), 'change', (e) => {
        ui.director.cycleLength = Math.max(2, parseInt(e.target.value, 10) || 20);
        e.target.value = ui.director.cycleLength;
        triggerAutoSave();
        engine.reinit();
    });
    on(container.querySelector('.director-aggressive'), 'change', (e) => {
        ui.director.aggressive = e.target.checked;
        triggerAutoSave();
    });
    on(container.querySelector('.director-spacing'), 'change', (e) => {
        ui.director.minSpacing = Math.max(0, parseInt(e.target.value, 10) || 0);
        e.target.value = ui.director.minSpacing;
        triggerAutoSave();
    });
    on(container.querySelector('.director-retry'), 'change', (e) => {
        ui.director.retryLimit = Math.max(0, parseInt(e.target.value, 10) || 0);
        e.target.value = ui.director.retryLimit;
        triggerAutoSave();
    });
    on(container.querySelector('.director-plankey'), 'change', (e) => {
        ui.director.planKey = e.target.value.trim();
        triggerAutoSave();
    });
    container.querySelectorAll('.director-ref-cb').forEach((cb) => on(cb, 'change', () => {
        ui.director.useReferences = [...container.querySelectorAll('.director-ref-cb:checked')].map((el) => el.dataset.var);
        triggerAutoSave();
    }));
    container.querySelectorAll('.director-priority').forEach((input) => on(input, 'change', () => {
        const t = ui.tasks.find((x) => x.id === parseInt(input.dataset.id, 10));
        if (t) t.directorPriority = Math.max(0, Math.round(Number(input.value) || 0));
        triggerAutoSave();
    }));
    container.querySelectorAll('.director-summary').forEach((input) => on(input, 'change', () => {
        const t = ui.tasks.find((x) => x.id === parseInt(input.dataset.id, 10));
        if (t) t.directorSummary = input.value;
        triggerAutoSave();
    }));
    on($('ra_director_run'), 'click', async () => {
        try {
            ui.director = collectDirectorFromUI();
            await saveCurrentSchemeFromUI();
            await engine.forceRun('director');
        } catch (e) {
            window.toastr?.error?.(e.message);
        }
        updateDirectorStatus();
    });
    on($('ra_director_save'), 'click', async () => {
        try {
            if (!config.getCharacterIdentity()) {
                window.toastr?.warning?.('⚠️ Chưa mở thẻ nhân vật: cấu hình đạo diễn lưu ở tầng toàn cục, không xuất theo thẻ');
            }
            ui.director = collectDirectorFromUI();
            await saveCurrentSchemeFromUI();
            config.flushCardPersistNow().catch(() => { /* flush 内部已上报错误 */ });
            engine.reinit();
            window.toastr?.success?.('Đã lưu cấu hình đạo diễn');
        } catch (e) {
            window.toastr?.error?.('Lưu thất bại: ' + e.message);
        }
        updateDirectorStatus();
    });
    container.querySelectorAll('.director-brief-preview').forEach((btn) => on(btn, 'click', async (e) => {
        e.stopPropagation();
        const task = ui.tasks.find((x) => x.id === parseInt(btn.dataset.id, 10));
        if (!task) return;
        let title = '';
        let text = '';
        if (String(task.directorSummary || '').trim()) {
            title = '✍️ Giới thiệu tự viết (ưu tiên dùng)';
            text = task.directorSummary;
        } else {
            try {
                const charBook = await worldbook.getCharBookName();
                const chatBook = await worldbook.getChatBookName();
                const content = task.promptKey ? await worldbook.readEntry(charBook, chatBook, task.promptKey, true) : '';
                const brief = director.extractTaskBrief(content);
                if (brief) {
                    title = '🔍 Tự lấy giới thiệu';
                    text = brief;
                } else {
                    title = '⚠️ Không lấy được giới thiệu';
                    text = task.promptKey
                        ? 'Mục prompt rỗng, hoặc không có dấu như “Mục đích nhiệm vụ / Mô tả nhiệm vụ” — đạo diễn sẽ chỉ nhận tên nhiệm vụ.'
                        : 'Nhiệm vụ này chưa cấu hình mục prompt — đạo diễn sẽ chỉ nhận tên nhiệm vụ.';
                }
            } catch (err) {
                title = '⚠️ Lấy thất bại';
                text = String(err?.message || err);
            }
        }
        showBriefPopup(btn, `#${task.id} ${task.displayName || ''}`, title, text);
    }));
}

/** 简介预览小窗：显示导演实际会收到的简介内容，点击别处关闭 */
function showBriefPopup(anchor, taskLabel, title, text) {
    document.getElementById('ra_director_brief_pop')?.remove();
    const pop = document.createElement('div');
    pop.id = 'ra_director_brief_pop';
    pop.innerHTML = `
        <div class="brief-pop-title">${h(taskLabel)} · xem trước giới thiệu</div>
        <div class="brief-pop-sub">${h(title)}</div>
        <div class="brief-pop-body"></div>`;
    pop.querySelector('.brief-pop-body').textContent = text;
    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 340))}px`;
    pop.style.top = `${Math.min(r.bottom + 6, Math.max(8, window.innerHeight - 260))}px`;
    const close = (e) => {
        if (pop.contains(e.target)) return;
        pop.remove();
        document.removeEventListener('click', close);
    };
    setTimeout(() => document.addEventListener('click', close), 0);
}

function setDirectorView(active) {
    ui.directorViewActive = active;
    const tasksView = $('ra_tasks_view');
    const dirView = $('ra_director_view');
    const flipBtn = $('ra_director_flip');
    if (!tasksView || !dirView) return;
    tasksView.style.display = active ? 'none' : '';
    dirView.style.display = active ? '' : 'none';
    if (flipBtn) {
        flipBtn.textContent = active ? '⬅ Quay lại cấu hình nhiệm vụ' : '🎬 Chế độ đạo diễn';
        // 脉冲动画只在"进入导演模式"状态下播放，返回按钮保持安静
        flipBtn.classList.toggle('director-enter', !active);
    }
    if (active) renderDirectorView();
}

/** 导演模式一次性接线：翻转按钮、?帮助弹窗（点击弹出/点别处关闭）、引擎状态联动刷新 */
function wireDirectorControls() {
    on($('ra_director_flip'), 'click', () => setDirectorView(!ui.directorViewActive));
    document.addEventListener('click', (e) => {
        const tip = e.target?.closest?.('.director-help');
        const existing = $('ra_director_help_pop');
        if (!tip) {
            if (existing) existing.remove();
            return;
        }
        e.stopPropagation();
        if (existing) existing.remove();
        const pop = document.createElement('div');
        pop.id = 'ra_director_help_pop';
        pop.textContent = tip.dataset.help || '';
        document.body.appendChild(pop);
        const r = tip.getBoundingClientRect();
        pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 300))}px`;
        pop.style.top = `${Math.min(r.bottom + 6, window.innerHeight - 140)}px`;
    });
    engine.onStateChange((es) => {
        renderStatusCounter(es);
        if (ui.directorViewActive) updateDirectorStatus();
        // 创作者时间线 + 玩家任务时间表都动态跟随导演计划
        renderCycleInfo();
        renderScheduleFromState();
        updateDirectorApiHighlight();
    });
}

/** 玩家主面板任务触发时间表按当前配置状态重渲染（引擎状态变化时联动） */
function renderScheduleFromState() {
    const { data, layer } = config.resolveConfig();
    renderSchedule(data, layer);
}

function renderSchemeTabs() {
    const container = $('ra_scheme_tabs');
    if (!container) return;
    const { data } = config.resolveConfig();
    const presets = data.presets || [];
    const activeId = data.activePresetId;

    let html = '';
    for (const preset of presets) {
        const isEditing = preset.id === ui.editingPresetId;
        const isActive = preset.id === activeId;
        html += `
            <div class="scheme-tab ${isEditing ? 'active' : ''}" data-id="${h(preset.id)}">
                <span class="scheme-name">${h(preset.name || 'Chưa đặt tên')}</span>
                ${isActive ? '<span class="scheme-badge">Hiện tại</span>' : ''}
            </div>`;
    }
    html += '<button class="scheme-tab-add" id="ra_add_scheme_tab_btn" title="Thêm phương án mới">➕</button>';
    container.innerHTML = html;

    container.querySelectorAll('.scheme-tab').forEach((tab) => {
        on(tab, 'click', async () => {
            const presetId = tab.dataset.id;
            if (presetId === ui.editingPresetId) return;
            await saveCurrentSchemeFromUI();
            loadSchemeToUI(presetId);
            renderSchemeTabs();
        });
    });

    on($('ra_add_scheme_tab_btn'), 'click', async () => {
        await saveCurrentSchemeFromUI();
        const { data: currentData } = config.resolveConfig();
        const existingCount = currentData.presets?.length || 0;
        const chineseNumbers = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'];
        const newName = existingCount < 10 ? `Phương án ${chineseNumbers[existingCount]}` : `Phương án ${existingCount + 1}`;
        const newId = `preset_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const newPreset = config.makeDefaultPreset();
        newPreset.id = newId;
        newPreset.name = newName;

        currentData.presets = [...currentData.presets, newPreset];
        config.saveConfigData(currentData);

        ui.editingPresetId = newId;
        loadSchemeToUI(newId);
        renderSchemeTabs();
        window.toastr?.success?.(`Đã tạo phương án mới: ${newName}`);
    });
}

let autoSaveTimer = null;
let lastSaveTime = 0;
let uiFullyInitialized = false;
const AUTO_SAVE_DELAY = 800;
const MIN_SAVE_INTERVAL = 3000;

function triggerAutoSave() {
    if (!uiFullyInitialized) return;
    const now = Date.now();
    if (now - lastSaveTime < MIN_SAVE_INTERVAL) return;
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(async () => {
        try {
            if (!uiFullyInitialized) return;
            const taskCards = document.querySelectorAll('.task-card[data-id]');
            if (ui.tasks.length > 0 && taskCards.length === 0) return;
            await saveCurrentSchemeFromUI();
            lastSaveTime = Date.now();
        } catch (e) {
            log('auto save failed:', e);
        }
    }, AUTO_SAVE_DELAY);
}

function wireTaskControls() {
    on($('ra_add_task_area'), 'click', () => {
        if (!config.getCharacterIdentity()) {
            window.toastr?.warning?.('⚠️ Chưa mở thẻ nhân vật: nhiệm vụ được lưu tạm ở tầng toàn cục, không xuất theo thẻ. Nên mở thẻ rồi mới cấu hình');
        }
        ui.tasks = collectTasksFromUI();
        // 新建任务默认勾选内置约束库；同关键词用户条目存在时（内置被遮蔽）默认勾选用户的条目
        const defaultRefVars = [];
        for (const b of BUILTIN_REFERENCES) {
            const shadowKey = findShadowingKey(b, (ui.refs || []).map((r) => r.entryKey));
            const shadowRef = shadowKey ? (ui.refs || []).find((r) => String(r.entryKey || '') === shadowKey) : null;
            const varName = shadowRef?.varName || b.varName;
            if (varName && !defaultRefVars.includes(varName)) defaultRefVars.push(varName);
        }
        const newTask = config.normalizeTask({
            id: ui.nextTaskId++,
            enabled: true,
            displayName: `Nhiệm vụ ${ui.tasks.length + 1}`,
            cyclePositions: [10],
            outputVarName: `task_${ui.nextTaskId - 1}_Output`,
            useReferences: defaultRefVars,
        });
        ui.tasks.push(newTask);
        ui.expandedTasks.add(newTask.id);
        renderTaskSlots();
        renderCycleInfo();
        requestAnimationFrame(() => {
            const card = $('ra_task_slots')?.querySelector(`.task-card[data-id="${newTask.id}"]`);
            if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
        window.toastr?.success?.(`Đã thêm nhiệm vụ #${newTask.id} (nội dung đã điền ở nhiệm vụ khác được giữ lại)`);
    });

    on($('ra_tasks_save'), 'click', async () => {
        try {
            if (!config.getCharacterIdentity()) {
                window.toastr?.warning?.('⚠️ Chưa mở thẻ nhân vật: cấu hình lưu ở tầng toàn cục, không xuất theo thẻ');
            }
            await saveCurrentSchemeFromUI();
            config.flushCardPersistNow().catch(() => { /* flush 内部已上报错误 */ });
            window.toastr?.success?.('Đã lưu phương án hiện tại');
            reinitEngineIfNeeded();
            refreshAll();
        } catch (e) {
            window.toastr?.error?.('Lưu thất bại: ' + e.message);
        }
    });

    on($('ra_tasks_reset'), 'click', () => {
        if (!window.confirm('Xoá hết nhiệm vụ? Thao tác này không khôi phục được.')) return;
        ui.tasks = [];
        ui.nextTaskId = 1;
        renderTaskSlots();
        renderCycleInfo();
        window.toastr?.info?.('Đã xoá hết nhiệm vụ');
    });

    on($('ra_scheme_name_input'), 'change', async () => {
        const newName = $('ra_scheme_name_input')?.value.trim();
        if (!newName) return;
        await saveCurrentSchemeFromUI();
        renderSchemeTabs();
    });

    on($('ra_scheme_activate_btn'), 'click', async () => {
        const { data } = config.resolveConfig();
        if (ui.editingPresetId === data.activePresetId) {
            window.toastr?.info?.('Phương án này đang được kích hoạt rồi');
            return;
        }
        const preset = data.presets.find((p) => p.id === ui.editingPresetId);
        if (!window.confirm(`Đặt “${preset?.name || ui.editingPresetId}” làm phương án đang dùng?`)) return;
        withConfigData((d) => { d.activePresetId = ui.editingPresetId; });
        window.toastr?.success?.('Đã kích hoạt phương án này');
        reinitEngineIfNeeded();
        renderSchemeTabs();
        loadSchemeToUI(ui.editingPresetId);
        refreshAll();
    });

    on($('ra_scheme_delete_btn'), 'click', async () => {
        const { data } = config.resolveConfig();
        if (data.presets.length <= 1) {
            window.toastr?.warning?.('Phải giữ lại ít nhất một phương án');
            return;
        }
        const preset = data.presets.find((p) => p.id === ui.editingPresetId);
        if (!window.confirm(`Xoá phương án “${preset?.name || ui.editingPresetId}”? Thao tác này không khôi phục được.`)) return;
        await saveCurrentSchemeFromUI();
        const { data: fresh } = config.resolveConfig();
        const newPresets = fresh.presets.filter((p) => p.id !== ui.editingPresetId);
        let newActiveId = fresh.activePresetId;
        if (ui.editingPresetId === fresh.activePresetId) {
            newActiveId = newPresets[0]?.id || 'default';
        }
        fresh.presets = newPresets;
        fresh.activePresetId = newActiveId;
        config.saveConfigData(fresh);

        ui.editingPresetId = newPresets[0]?.id || 'default';
        loadSchemeToUI(ui.editingPresetId);
        renderSchemeTabs();
        window.toastr?.info?.('Đã xoá phương án');
        reinitEngineIfNeeded();
        refreshAll();
    });

    const schemeArea = $('ra_scheme_area');
    if (schemeArea) {
        schemeArea.addEventListener('focusout', () => triggerAutoSave());
        schemeArea.addEventListener('change', (e) => {
            if (e.target.type === 'checkbox' || e.target.tagName === 'SELECT') {
                triggerAutoSave();
            }
        });
    }
    setTimeout(() => { uiFullyInitialized = true; }, 1200);
}

function renderBindingTab(layer) {
    const statusEl = $('ra_binding_status');
    const listEl = $('ra_bound_list');
    if (!statusEl) return;

    const identity = config.getCharacterIdentity();
    if (!identity) {
        statusEl.innerHTML = '<span class="status-warn">⚠ Hãy mở một cuộc trò chuyện nhân vật (thẻ nhân vật) trước — cấu hình RUBY lưu trong thẻ, chưa mở thẻ thì không gắn được</span>';
    } else {
        const { source } = config.resolveConfig();
        const bound = layer === 'character';
        const layerLabel = !bound
            ? '<span class="status-warn">Toàn cục (chưa gắn thẻ nhân vật ⚠️) — lưu thay đổi sẽ tự gắn vào thẻ hiện tại, hoặc bấm nút bên dưới để gắn ngay</span>'
            : (source === 'card'
                ? '<span class="status-ok">Nhúng trong thẻ ✓ (cấu hình đã ghi vào data.extensions của thẻ, xuất/chia sẻ theo thẻ)</span>'
                : '<span class="status-warn">Kiểu lưu cũ trên máy (chỉ có trong settings.json máy này) — lưu thay đổi sẽ tự chuyển vào thẻ nhân vật</span>');
        statusEl.innerHTML = `
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                <span style="font-size:22px;">${bound ? (source === 'card' ? '📇' : '🔗') : '🌍'}</span>
                <div>
                    <div style="font-weight:700;font-size:15px;">Nhân vật hiện tại: ${h(identity.name)}</div>
                    <div style="font-size:13px;margin-top:4px;">
                        Tầng cấu hình:<strong>${layerLabel}</strong>
                    </div>
                </div>
            </div>`;
    }

    if (listEl) {
        const boundChars = config.getBoundCharacters();
        listEl.innerHTML = boundChars.length > 0
            ? boundChars.map((c) => `<div style="padding:6px 0;border-bottom:1px dashed var(--ra-border);">${c.source === 'card' ? '📇' : '💾'} ${h(c.name)} <span style="color:var(--ra-text-3);font-size:12px;">(${c.source === 'card' ? 'Nhúng trong thẻ' : 'Bản cũ trên máy'})</span></div>`).join('')
            : '<span style="color:var(--ra-text-2);">Chưa gắn nhân vật nào, mọi nhân vật dùng cấu hình toàn cục</span>';
    }
}

function wireBindingControls() {
    on($('ra_bind_btn'), 'click', () => {
        if (!config.getCharacterIdentity()) {
            window.toastr?.warning?.('Hãy mở một cuộc trò chuyện nhân vật (thẻ nhân vật) trước');
            return;
        }
        if (config.bindToCharacter()) {
            window.toastr?.success?.('Đã ghi cấu hình hiện tại vào thẻ nhân vật và gắn lại (xuất theo thẻ)');
            reinitEngineIfNeeded();
            refreshAll();
        }
    });
}

function renderPresetSummary() {
    const el = $('ra_preset_summary');
    if (!el) return;
    const { data } = config.resolveConfig();
    const presets = data.presets || [];
    const tagCount = (data.customContentTags || []).length;

    let totalTasks = 0;
    let totalRefs = 0;
    for (const preset of presets) {
        totalTasks += (preset.tasks || []).length;
        totalRefs += (preset.referencePool || []).length;
    }

    let html = `
        <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-bottom:12px;">
            <div>📦 Phương án: <strong>${presets.length}</strong> </div>
            <div>🏷️ Thẻ tuỳ chỉnh: <strong>${tagCount}</strong> </div>
            <div>📋 Tổng số nhiệm vụ: <strong>${totalTasks}</strong> </div>
            <div>📚 Tổng số mục tham khảo: <strong>${totalRefs}</strong> </div>
        </div>
        <div style="border-top:1px dashed var(--ra-border-strong);padding-top:12px;">
        <div style="font-weight:700;margin-bottom:8px;">📋 Danh sách phương án:</div>`;

    for (const preset of presets) {
        const isActive = preset.id === data.activePresetId;
        const taskCount = (preset.tasks || []).length;
        const enabledTasks = (preset.tasks || []).filter((t) => t.enabled).length;
        const refCount = (preset.referencePool || []).length;
        html += `
            <div class="preset-summary-card ${isActive ? 'active' : ''}">
                <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
                    <span style="font-weight:700;font-size:14px;">${h(preset.name || 'Chưa đặt tên')}</span>
                    ${isActive ? '<span style="background:#2C5530;color:#fff;padding:2px 8px;border-radius:10px;font-size:10px;">Đang kích hoạt</span>' : ''}
                </div>
                <div class="preset-summary-meta">📋 ${taskCount} nhiệm vụ (${enabledTasks} bật) · 📚 ${refCount} mục tham khảo</div>
            </div>`;
    }
    html += '</div>';
    el.innerHTML = html;
}

/** 导出前密钥擦除（纵深防御）：递归剔除一切密钥类字段，即使未来配置误含密钥也绝不随模板导出 */
function scrubSecretsForExport(value, keyName = '') {
    if (Array.isArray(value)) return value.map((v) => scrubSecretsForExport(v));
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (/^(key|apikey|api_key|proxy_password|password|token|secret)$/i.test(k)) continue;
            out[k] = scrubSecretsForExport(v, k);
        }
        return out;
    }
    return value;
}

function generateExportData() {
    const { data } = config.resolveConfig();
    return {
        _meta: {
            type: 'RUBY_ANALYZER_PRESET',
            version: '3.0.0',
            exportTime: new Date().toISOString(),
            description: 'Mẫu cấu hình xuất từ hệ thống phân tích RUBY (nhiều phương án; các trường khoá bí mật đã được xoá trước khi xuất)',
            presetCount: (data.presets || []).length,
        },
        charName: data.charName || '',
        customContentTags: data.customContentTags || [],
        summaryProvider: data.summaryProvider || '',
        unlimitedInputChars: data.unlimitedInputChars === true,
        formatMarks: data.formatMarks || [],
        yuzukiIncludePlot: data.yuzukiIncludePlot !== false,
        jailbreak: jailbreak.normalizeJailbreakConfig(config.getUi().jailbreak || data.jailbreak),
        gen: data.gen || {},
        activePresetId: data.activePresetId,
        presets: scrubSecretsForExport(data.presets),
    };
}

function wirePresetIoControls() {
    on($('ra_preset_export'), 'click', () => {
        try {
            const exportData = generateExportData();
            const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `ruby_analyzer_config_${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            URL.revokeObjectURL(url);
            window.toastr?.success?.('Đã xuất mẫu cấu hình');
        } catch (e) {
            window.toastr?.error?.('Xuất thất bại: ' + e.message);
        }
    });

    on($('ra_preset_import'), 'click', () => {
        $('ra_preset_file_input')?.click();
    });

    on($('ra_preset_file_input'), 'change', async (e) => {
        const file = e.target?.files?.[0];
        if (!file) return;
        if (!config.getCharacterIdentity()) {
            window.toastr?.warning?.('Hãy mở thẻ nhân vật trước: cấu hình nhập vào sẽ tự gắn vào thẻ hiện tại');
            e.target.value = '';
            return;
        }
        try {
            const text = await file.text();
            const raw = JSON.parse(text);
            const parsed = config.parseImportTemplate(raw);
            if (!window.confirm(`Nhập “${file.name}”? (phiên bản nguồn ${parsed.sourceVersion}, gồm ${parsed.presetCount} phương án, ${parsed.taskCount} nhiệm vụ) Nhập xong cấu hình sẽ tự gắn vào thẻ hiện tại, phương án đã có trong thẻ sẽ bị ghi đè.`)) return;

            withConfigData((d) => {
                d.charName = parsed.charName;
                d.customContentTags = parsed.customContentTags;
                d.summaryProvider = parsed.summaryProvider;
                d.unlimitedInputChars = parsed.unlimitedInputChars === true;
                d.formatMarks = parsed.formatMarks || [];
                d.yuzukiIncludePlot = parsed.yuzukiIncludePlot !== false;
                // 破限为全局设置，导入模板时不覆盖——保留用户已保存的全局破限
                d.gen = parsed.gen;
                d.presets = parsed.presets;
                d.activePresetId = parsed.activePresetId;
            });
            config.flushCardPersistNow().catch(() => { /* flush 内部已上报错误 */ });

            ui.importedTemplateName = file.name;
            $('ra_template_info').innerHTML = `
                <div style="font-weight:700;margin-bottom:6px;">📄 ${h(file.name)}</div>
                <div style="font-size:12px;color:var(--ra-text-2);">
                    Phiên bản nguồn: ${h(parsed.sourceVersion)} · Thời gian xuất: ${h(parsed.sourceTime || 'Không rõ')}<br>
                    Đã nhập: ${parsed.presetCount} phương án · ${parsed.taskCount} nhiệm vụ
                </div>`;
            window.toastr?.success?.(`Đã nhập mẫu cấu hình (${parsed.presetCount} phương án, ${parsed.taskCount} nhiệm vụ)`);
            reinitEngineIfNeeded();
            refreshAll();
        } catch (err) {
            window.toastr?.error?.('Nhập thất bại: ' + err.message);
        } finally {
            e.target.value = '';
        }
    });

    on($('ra_preset_validate'), 'click', async () => {
        const resultEl = $('ra_validate_result');
        if (!resultEl) return;
        try {
            const { data } = config.resolveConfig();
            const preset = config.getActivePreset(data);
            const entries = [];
            for (const ref of preset.referencePool || []) {
                if (ref.entryKey) entries.push({ key: ref.entryKey, label: ref.label || ref.varName, type: 'Tham khảo' });
            }
            for (const task of preset.tasks || []) {
                if (task.promptKey) entries.push({ key: task.promptKey, label: `Prompt ${task.displayName || `Nhiệm vụ #${task.id}`}`, type: 'Prompt' });
                if (task.outputKey) entries.push({ key: task.outputKey, label: `${task.displayName || `Nhiệm vụ #${task.id}`} - đầu ra`, type: 'Đầu ra' });
            }

            if (entries.length === 0) {
                resultEl.style.display = 'block';
                resultEl.innerHTML = '<span class="status-warn">Phương án hiện tại không cấu hình phụ thuộc mục nào</span>';
                return;
            }

            const charBook = await worldbook.getCharBookName();
            const chatBook = await worldbook.getChatBookName();
            if (!charBook) {
                resultEl.style.display = 'block';
                resultEl.innerHTML = '<span class="status-err">Không tìm thấy worldbook nhân vật</span>';
                return;
            }

            const lines = [];
            for (const e of entries) {
                let found = false;
                try {
                    found = await worldbook.entryExists(charBook, e.key);
                    if (!found && chatBook) found = await worldbook.entryExists(chatBook, e.key);
                } catch { /* treat as missing */ }
                const isOutput = e.type === 'Đầu ra';
                const cls = found ? 'status-ok' : (isOutput ? 'status-warn' : 'status-err');
                const mark = found ? '✓' : (isOutput ? '⚠ (sẽ tự tạo khi phân tích)' : '✕ thiếu');
                lines.push(`<span class="${cls}">${mark} [${e.type}] ${h(e.label)}</span>`);
            }
            resultEl.style.display = 'block';
            resultEl.innerHTML = lines.join('<br>');
        } catch (err) {
            resultEl.style.display = 'block';
            resultEl.innerHTML = `<span class="status-err">Kiểm tra thất bại: ${h(err.message)}</span>`;
        }
    });
}

// ---------- 写卡模式页签 ----------

const cwLogLines = [];

function cwPushLog(text) {
    const time = new Date().toTimeString().slice(0, 8);
    cwLogLines.unshift(`[${time}] ${text}`);
    if (cwLogLines.length > 60) cwLogLines.pop();
    const el = $('ra_cw_log');
    if (el) el.innerHTML = cwLogLines.map((l) => h(l)).join('<br>');
}

function renderCardWriterTab() {
    const s = cardwriter.getState();
    const statusEl = $('ra_cw_status');
    if (statusEl) {
        const stepLine = s.active
            ? `Bước hiện tại: <strong>${h(s.stepId || '—')}</strong> ${s.stepId ? ` (${h(s.stepName)})` : ''}`
            : 'chưa bật';
        statusEl.innerHTML = `
            <div>${s.active ? '<span class="status-ok">🟢 Phiên viết thẻ đang chạy</span>' : '<span class="status-warn">⚪ Chưa bật</span>'} · 📦 chế độ bản ghi</div>
            <div style="margin-top:6px;">${stepLine}</div>
            <div style="margin-top:6px;font-size:12px;color:var(--ra-text-2);">
                Số bản ghi: ${s.draftCount} · Thao tác gần nhất: ${h(s.lastAction || 'không')}${s.lastError ? `<br><span class="status-err">Lỗi: ${h(s.lastError)}</span>` : ''}
            </div>`;
    }

    const stepsEl = $('ra_cw_steps');
    if (stepsEl) {
        const steps = cardwriter.getSteps();
        const main = steps.filter((st) => !st.special);
        const special = steps.filter((st) => st.special);
        const stepBtn = (st) => {
            const isCur = s.active && s.stepId === st.id;
            const cls = isCur ? 'cw-step cur' : 'cw-step';
            const tag = st.id === 'Overview' ? '🏁 Kết' : (st.special ? '📦 Chỉ bằng tay' : (st.tool ? '🔧 Công cụ' : (st.optional ? '◇ Tuỳ chọn' : '')));
            return `<button class="${cls}" data-step="${h(st.id)}" title="Chuyển tới ${h(st.id)} ${h(st.name)}${st.special ? ' (chỉ vào bằng tay; bấm lại để kiểm kê lại)' : ''}">${isCur ? '✦ ' : ''}${h(st.id === 'Overview' ? '' : st.id + ' ')}${h(st.name)}${tag ? ` <span class="cw-tag">${tag}</span>` : ''}</button>`;
        };
        stepsEl.innerHTML = main.map(stepBtn).join('')
            + (special.length ? `<div class="cw-steps-divider">Bước đặc biệt (chỉ vào bằng tay · bấm lại để kiểm kê lại)</div>` + special.map(stepBtn).join('') : '');
        stepsEl.querySelectorAll('.cw-step').forEach((btn) => {
            btn.addEventListener('click', async () => {
                if (!cardwriter.getState().active) {
                    window.toastr?.warning?.('Hãy bắt đầu phiên viết thẻ trước');
                    return;
                }
                const ok = await cardwriter.switchStep(btn.dataset.step, { manual: true });
                if (ok) {
                    cwPushLog(`Chuyển bước bằng tay → ${btn.dataset.step}`);
                    renderCardWriterTab();
                }
            });
        });
    }
}

function wireCardWriterControls() {
    const agentRoot = $('ra_agent_controls');
    agentPanelCleanup = renderAgentControls(agentRoot, agentController);
    const toggleStepControls = (state) => {
        for (const section of agentRoot?.parentElement?.children || []) {
            if (section !== agentRoot && section.classList.contains('form-section')) section.hidden = state.mode === 'agent';
        }
    };
    toggleStepControls(agentController.getState());
    agentModeCleanup = agentController.onStateChange(toggleStepControls);
    const settings = cardwriter.getSettings();
    const draftEl = $('ra_cw_draft');
    const guideEl = $('ra_cw_guide');
    if (draftEl) draftEl.checked = settings.draftToBook;
    if (guideEl) guideEl.checked = settings.showGuide;

    on($('ra_cw_start'), 'click', async () => {
        if (await cardwriter.startSession('StepW')) {
            cwPushLog('Bắt đầu phiên viết thẻ → StepW Bàn về thế giới quan');
            renderCardWriterTab();
        }
    });
    on($('ra_cw_end'), 'click', async () => {
        if (await cardwriter.endSession({ keepDrafts: true })) {
            cwPushLog('Kết thúc phiên (giữ bản nháp)');
            renderCardWriterTab();
        }
    });
    on($('ra_cw_end_clear'), 'click', async () => {
        if (!window.confirm('Xoá các mục viết thẻ? Sẽ xoá mục bước và bản nháp do RUBY tạo trong worldbook trò chuyện (các mục khác giữ nguyên).')) return;
        if (await cardwriter.endSession({ keepDrafts: false })) {
            cwPushLog('Kết thúc phiên (đã xoá các mục)');
            renderCardWriterTab();
        }
    });
    on($('ra_cw_open_book'), 'click', async () => {
        await cardwriter.openDraftBook();
        cwPushLog('Mở worldbook 《ruby写卡初稿》');
    });
    on($('ra_cw_compose'), 'click', async () => {
        cwPushLog('Hợp thành bằng tay: đang tìm danh sách <ruby合成> trong cuộc trò chuyện…');
        const res = await cardwriter.composeFromChat();
        cwPushLog(`Hợp thành bằng tay → ${res}`);
        window.toastr?.[String(res).includes('Hợp thành xong') ? 'success' : 'warning']?.(String(res));
        renderCardWriterTab();
    });
    on(draftEl, 'change', () => {
        cardwriter.saveSettings({ draftToBook: !!draftEl.checked });
        cwPushLog(`Ghi bản ghi: ${draftEl.checked ? 'bật' : 'tắt'}`);
    });
    on(guideEl, 'change', () => {
        cardwriter.saveSettings({ showGuide: !!guideEl.checked });
        cwPushLog(`Tiêm hướng dẫn bước: ${guideEl.checked ? 'bật' : 'tắt'}`);
    });

    cardwriter.onStateChange((s) => {
        cwPushLog(s.lastAction || s.stepId || 'Cập nhật trạng thái');
        renderCardWriterTab();
    });
    window.addEventListener('ruby:cardwriter-draft', (e) => {
        cwPushLog(`Bản ghi ${e.detail?.action === 'update' ? 'Cập nhật' : 'Ghi mới'}: ${e.detail?.stepId} → ${e.detail?.key}`);
    });

    renderCardWriterTab();
}
