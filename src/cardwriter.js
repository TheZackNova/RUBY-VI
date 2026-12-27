// RUBY 写卡模式 v2：记录制引擎。
// 监听原生对话通道，捕捉 <ruby新条目>/<ruby更新条目 编号="X"> 标记入库；
// <ruby合成> 触发合成角色卡：整理干净条目 + 生成 RubyAnalyzer 方案 + 下载 v3 JSON。
// 完全不干预生成——创作者用自己的预设/API 对话，RUBY 只监听并操作世界书。
import { clipStart, namesSimilar, nfc } from './vi-text.js';
import { LANGUAGE_RULE, STEP_LABELS } from './cardwriter-labels.js';
import { ctx, st, q, log, warn } from './env.js';
import { isAgentMode } from './agent-mode.js';
import * as config from './config.js';
import { CARDWRITER_DATA } from './cardwriter-data.js';

const DRAFT_BOOK = CARDWRITER_DATA.draftBook;
const DEEP_DEPTH = 0;
const DEEP_ORDER = 999;
const GUIDE_ORDER = 500;
const REGISTRY_ORDER = 460;

const RULES_KEY = 'RUBY写卡规则';
const PERSONA_KEY = 'Ruby写卡助手';
const APPENDIX_KEY = 'RUBY分析器原理附录';
const STEP_PREFIX = 'RUBY写卡';
const ROADMAP_KEY = 'RUBY写卡_路线图';
const REGISTRY_KEY = 'RUBY写卡_编号知识';
const INVENTORY_KEY = 'RUBY写卡_世界书现状';
const HOLD_KEY = 'RUBY写卡_继续聊聊';
const RECORD_PREFIX = 'ruby记录_';
const LEGACY_DRAFT_PREFIX = 'ruby草稿_';
const LEGACY_STEP_IDS = ['Step6.5', 'Step8'];

const state = {
    enabled: false,
    active: false,
    stepId: null,
    lastStepId: null,
    lastHandledMessage: -1,
    busy: false,
    lastError: null,
    lastAction: '',
    draftCount: 0,
    startedAt: null,
};

const listeners = new Set();
let initialized = false;
let captureTimer = null;
let capturePending = false;
let cancelBuildConfirm = null;
const capturedRecords = new WeakMap();

function sessionGuard() {
    const initial = ctx();
    const chatId = initial?.getCurrentChatId?.();
    const current = () => {
        const c = ctx();
        return c?.chat === initial?.chat && c?.chatMetadata === initial?.chatMetadata
            && c?.characterId === initial?.characterId && c?.groupId === initial?.groupId
            && c?.getCurrentChatId?.() === chatId;
    };
    const guard = () => { if (!current()) throw new Error('Cuộc trò chuyện viết thẻ hoặc nhân vật đã đổi, đã huỷ thao tác cũ'); };
    guard.isCurrent = current;
    return guard;
}

export function onStateChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

function emitState() {
    for (const fn of listeners) {
        try { fn(getState()); } catch { /* ignore */ }
    }
}

export function getState() {
    return { ...state, stepName: getStep(state.stepId)?.name || '' };
}

export function getStep(stepId) {
    const step = CARDWRITER_DATA.steps.find((s) => s.id === stepId);
    return step ? { ...step, ...STEP_LABELS[stepId] } : null;
}

export function getSteps() {
    return CARDWRITER_DATA.steps.map(({ id, name, optional, tool, special }) => ({ id, name: STEP_LABELS[id]?.name || name, optional, tool, special: !!special }));
}

function isScanStep(stepId) {
    return stepId === 'ScanChar' || stepId === 'ScanChat';
}

function notify(kind, message) {
    if (!config.getUi().notify) return;
    const fn = window.toastr?.[kind];
    if (typeof fn === 'function') fn(message, '', { timeOut: 4500 });
}

// ---------- 配置（写卡开关存 UI 偏好，随聊天元数据存步骤进度） ----------

function uiKey() {
    return 'cardwriter';
}

export function getSettings() {
    const ui = config.getUi() || {};
    return {
        enabled: !!ui[uiKey()]?.enabled,
        draftToBook: ui[uiKey()]?.draftToBook !== false,
        showGuide: ui[uiKey()]?.showGuide !== false,
    };
}

export function saveSettings(patch) {
    const ui = config.getUi() || {};
    const cur = { enabled: false, draftToBook: true, showGuide: true, ...(ui[uiKey()] || {}) };
    const next = { ...cur, ...patch };
    config.saveUi({ [uiKey()]: next });
    window.dispatchEvent(new CustomEvent('ruby:cardwriter-changed'));
    return next;
}

function chatMetaKey() { return 'ruby_cardwriter'; }

function readProgress() {
    const c = ctx();
    const raw = c?.chatMetadata?.[chatMetaKey()];
    return (raw && typeof raw === 'object') ? raw : null;
}

async function writeProgress(patch) {
    const c = ctx();
    if (!c?.chatMetadata) return;
    const cur = readProgress() || {};
    c.chatMetadata[chatMetaKey()] = { ...cur, ...patch, updatedAt: Date.now() };
    try {
        if (typeof c.saveMetadata === 'function') await c.saveMetadata();
    } catch (e) {
        warn(`saveMetadata failed: ${e.message}`);
    }
}

function clearProgress() {
    const c = ctx();
    if (!c?.chatMetadata) return;
    delete c.chatMetadata[chatMetaKey()];
    try { if (typeof c.saveMetadata === 'function') c.saveMetadata(); } catch { /* ignore */ }
}

// ---------- 世界书条目操作（直接 API，绕过斜杠命令解析器） ----------

const ROLE_SYSTEM = 0;
const POS_AT_DEPTH = 4;

function stepKey(step) {
    return `${STEP_PREFIX}_${step.id.replace('.', '_')}`;
}

async function ensureDraftBook() {
    const c = ctx();
    const mainBook = String(c?.characters?.[c.characterId]?.data?.extensions?.world || '').trim();
    let book = '';
    try {
        book = String(await st(`/getchatbook create=true name=${q(DRAFT_BOOK)}`)).trim();
    } catch (e) {
        warn(`[cardwriter] named chat book unavailable (${e.message}), falling back to auto name`);
    }
    if (!book) book = String(await st('/getchatbook create=true')).trim();
    if (!book) throw new Error('Không lấy được worldbook nháp của cuộc trò chuyện');
    if (mainBook && book === mainBook) throw new Error('Worldbook chính và worldbook trò chuyện đang là cùng một sách. Hãy gắn một sách nháp riêng cho cuộc trò chuyện trước, tránh việc viết thẻ sửa vào sách chính của nhân vật');
    return book;
}

function findEntryIn(entries, key) {
    for (const e of Object.values(entries)) {
        if (Array.isArray(e?.key) && e.key[0] === key) return e;
    }
    return null;
}

async function ensureEntryIn(book, entries, key) {
    const found = findEntryIn(entries, key);
    if (found) return found;
    const uidRaw = await st(`/createentry file=${q(book)} key=${q(key)} ""`);
    const uid = parseInt(uidRaw, 10);
    if (isNaN(uid)) throw new Error(`create entry failed: ${key}`);
    const c = ctx();
    const fresh = await c.loadWorldInfo(book);
    const e = fresh?.entries?.[uid];
    if (!e) throw new Error(`entry missing after create: ${key}`);
    if (!entries[uid]) entries[uid] = e;
    return e;
}

function normalizeManagedEntries(entries) {
    for (const entry of Object.values(entries)) {
        const key = entry?.key?.[0];
        if (!isRubyProcessEntry(String(key || ''))) continue;
        Object.assign(entry, { role: ROLE_SYSTEM, useProbability: false, probability: 100, ignoreBudget: key !== INVENTORY_KEY,
            keysecondary: [], selective: false, triggers: [], excludeRecursion: true, preventRecursion: true,
            delayUntilRecursion: 0, group: '', groupOverride: false, vectorized: false, sticky: null, cooldown: null, delay: null });
        delete entry.characterFilter;
    }
}

async function saveBook(book, data) {
    const c = ctx();
    normalizeManagedEntries(data.entries);
    await c.saveWorldInfo(book, data, true);
    if (typeof c.getRequestHeaders === 'function') {
        const response = await fetch('/api/worldinfo/get', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ name: book }) });
        if (!response.ok) throw new Error(`Đọc lại sau khi lưu worldbook thất bại: HTTP ${response.status}`);
        const saved = await response.json();
        if (JSON.stringify(saved?.entries) !== JSON.stringify(data.entries)) {
            const cached = await c.loadWorldInfo(book);
            if (cached && saved?.entries) Object.assign(cached, saved);
            throw new Error('Kiểm tra lưu worldbook thất bại, nội dung trên máy chủ không khớp nội dung cần lưu');
        }
    }
}

async function loadBookData(book) {
    const c = ctx();
    const data = await c.loadWorldInfo(book);
    if (!data?.entries) throw new Error(`world book not found: ${book}`);
    return data;
}

async function setupBaseEntries(book) {
    const data = await loadBookData(book);
    const entries = data.entries;

    const rules = await ensureEntryIn(book, entries, RULES_KEY);
    Object.assign(rules, {
        content: `${CARDWRITER_DATA.rules}\n\n${LANGUAGE_RULE}`,
        comment: 'RUBY viết thẻ · Quy tắc bước (luôn bật)',
        position: POS_AT_DEPTH, depth: DEEP_DEPTH, order: DEEP_ORDER,
        role: ROLE_SYSTEM, constant: true, disable: false,
    });

    const persona = await ensureEntryIn(book, entries, PERSONA_KEY);
    Object.assign(persona, {
        content: CARDWRITER_DATA.persona,
        comment: 'RUBY viết thẻ · Nhân cách (luôn bật)',
        position: POS_AT_DEPTH, depth: DEEP_DEPTH, order: DEEP_ORDER - 1,
        role: ROLE_SYSTEM, constant: true, disable: false,
    });

    const appendix = await ensureEntryIn(book, entries, APPENDIX_KEY);
    Object.assign(appendix, {
        content: CARDWRITER_DATA.appendix,
        comment: 'RUBY viết thẻ · Phụ lục nguyên lý bộ phân tích (khi cần)',
        position: POS_AT_DEPTH, depth: 4, order: 100,
        role: ROLE_SYSTEM, constant: true, disable: true,
    });

    await saveBook(book, data);
    log('[cardwriter] base entries ready');
}

// ---------- 记录系统 ----------

/** 各步骤记录的默认条目形态（草稿书内） */
function recordDefaults(stepId) {
    switch (stepId) {
        case 'StepW': return { position: 0, order: 10, constant: false, disable: false };
        case 'Step0': return { position: 0, order: 11, constant: false, disable: false };
        case 'Step1': return { position: 0, order: 12, constant: false, disable: false };
        case 'StepL': return { position: 0, order: 13, constant: false, disable: false };
        case 'Step2': return { position: 0, order: 14, constant: false, disable: false };
        case 'Step3': return { position: 0, order: 105, constant: false, disable: false };
        case 'Step4': return { position: 0, order: 15, constant: false, disable: false };
        case 'Step5': return { position: 0, order: 50, constant: false, disable: false };
        case 'Step6': return { position: 0, order: 40, constant: true, disable: false };
        case 'Step7': return { position: 0, order: 200, constant: false, disable: true };
        default: return { position: 0, order: 90, constant: false, disable: false };
    }
}

function recordKey(stepId, num) {
    const safe = String(num || '').replace(/[^\w-]/g, '').slice(0, 12) || '000';
    return `${RECORD_PREFIX}${stepId}_${safe}`;
}

// Tên tiếng Việt dài hơn tiếng Trung nhiều, 24 ký tự là không đủ
const LABEL_MAX_CHARS = 60;

/** 从记录 yaml 提取展示名：character: 行 → 任务名: 行 → 顶层首键 → 兜底 */
function extractRecordLabel(yamlText) {
    const s = nfc(yamlText);
    let m = s.match(/^\s*(?:character|nhân vật):\s*(.+)$/im);
    if (m) return m[1].trim().replace(/^["']|["']$/g, '').slice(0, LABEL_MAX_CHARS);
    m = s.match(/^\s*(?:任务名|Tên nhiệm vụ):\s*(.+)$/im);
    if (m) return clipStart(m[1].trim(), LABEL_MAX_CHARS);
    m = s.match(/^\s*(?:任务|Nhiệm vụ):\s*(.+)$/im);
    if (m) return clipStart(m[1].trim().replace(/^(?:生成|Tạo\s+)/i, ''), LABEL_MAX_CHARS);
    m = s.match(/^[^\s#:'"][^:]{0,60}?:(?=[ \t]|$)/m);
    if (m) return m[0].replace(/:$/, '').trim();
    return '';
}

/** 记录的身份名（相似度合并用） */
function extractRecordNames(yamlText) {
    const s = nfc(yamlText);
    const names = [];
    let m = s.match(/^\s*(?:character|nhân vật):\s*(.+)$/im);
    if (m) names.push(m[1].trim().replace(/^["']|["']$/g, ''));
    m = s.match(/生成(.+?)的【/);
    if (m) names.push(m[1].trim());
    if (names.length === 0) {
        m = s.match(/^[^\s#:'"][^:]{0,60}?:(?=[ \t]|$)/m);
        if (m) names.push(m[0].replace(/:$/, '').trim());
    }
    return names.filter((n) => n && n.length <= LABEL_MAX_CHARS);
}

/** 提取消息中的全部记录标记。返回 [{action:'new'|'update', num, yaml}] */
export function extractRecords(text) {
    const out = [];
    for (const m of String(text || '').matchAll(/<ruby(新条目|更新条目)([^>]*)>\s*((?:`{3,}|~{3,})[ \t]*(?:yaml|yml)[ \t]*\r?\n[\s\S]*?)<\/ruby\1\s*>/gi)) {
        const yaml = fencedBody(m[3], /^(yaml|yml)$/i);
        if (!yaml) continue;
        const attr = m[2].match(/编号\s*=\s*(?:"([\w-]+)"|'([\w-]+)'|([\w-]+))/);
        out.push({ action: m[1] === '新条目' ? 'new' : 'update', num: attr ? attr[1] || attr[2] || attr[3] : '', yaml });
    }
    return out;
}

function fencedBody(text, language) {
    const m = String(text || '').trim().match(/^(`{3,}|~{3,})[ \t]*([a-z]+)[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1[ \t]*$/i);
    return m && language.test(m[2]) ? m[3].trim() : '';
}

/** 合成标记：提取 <ruby合成> 内的 JSON manifest */
export function extractManifest(text) {
    const m = String(text || '').match(/<ruby合成\s*>\s*((?:`{3,}|~{3,})[ \t]*json[ \t]*\r?\n[\s\S]*?)<\/ruby合成\s*>/i);
    if (!m) return null;
    try {
        const parsed = JSON.parse(fencedBody(m[1], /^json$/i));
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.条目)) return null;
        return parsed;
    } catch {
        return null;
    }
}

/** 切换标记：创作者表示可以进入下一步时 AI 输出 <ruby切换/>（可带 步骤="StepX"）。返回 {target} 或 null */
export function extractSwitch(text) {
    const s = String(text || '');
    let m = s.match(/<ruby切换(?:\s+步骤\s*=\s*["']([^"']+)["'])?\s*\/>/);
    if (!m) m = s.match(/<ruby切换(?:\s+步骤\s*=\s*["']([^"']+)["'])?\s*>\s*<\/ruby切换>/);
    if (!m) return null;
    return { target: m[1] || '' };
}

/** 主链上的下一步（跳过工具/特殊步骤：StepX、Overview、ScanChar、ScanChat） */
function nextStepOf(stepId) {
    const main = CARDWRITER_DATA.steps.filter((s) => !s.tool);
    const i = main.findIndex((s) => s.id === stepId);
    if (i < 0 || i === main.length - 1) return null;
    return main[i + 1].id;
}

/** 从世界书 entries 收集记录清单：[{stepId, num, label, key}] */
function collectRecords(entries) {
    const out = [];
    for (const e of Object.values(entries)) {
        const primary = String(Array.isArray(e?.key) ? e.key[0] : '');
        if (!primary.startsWith(RECORD_PREFIX)) continue;
        const rest = primary.slice(RECORD_PREFIX.length); // StepId_num
        const m = rest.match(/^([^_]+)_(.+)$/);
        if (!m) continue;
        const comment = String(e.comment || '');
        const cm = comment.match(/·([^·]+)·([^·]*)$/);
        out.push({
            stepId: m[1],
            num: m[2],
            label: cm ? (cm[2] || cm[1]) : (extractRecordLabel(String(e.content || '')) || m[2]),
            key: primary,
        });
    }
    return out.sort((a, b) => a.stepId.localeCompare(b.stepId) || a.num.localeCompare(b.num));
}

/** 编号知识注入：当前步骤的记录清单（Overview=全部步骤），告知AI该更新哪条 */
function buildRegistryContent(stepId, records) {
    const allSteps = ['Overview', 'Step3', 'ScanChar', 'ScanChat'].includes(stepId);
    const list = allSteps ? records : records.filter((r) => r.stepId === stepId);
    const lines = ['【RUBY viết thẻ · Bảng số hiệu】 (mục này do RUBY tự duy trì, cấm nhắc lại trong câu trả lời)'];
    if (list.length === 0) {
        lines.push(stepId === 'Overview' ? 'Toàn bộ các bước chưa có bản ghi nào.' : `Bước hiện tại (${stepId}) chưa có bản ghi nào — lần đầu ra sản phẩm hãy dùng <ruby新条目>.`);
    } else {
        const scope = allSteps ? 'Bản ghi có thể tham chiếu của toàn bộ các bước' : `Bản ghi của bước hiện tại (${stepId})`;
        lines.push(`${scope}:`);
        for (const r of list) lines.push(`  ${r.stepId}_${r.num} · ${r.label || '(chưa đặt tên)'}`);
        lines.push('');
        lines.push(allSteps ? 'Cập nhật sang bước khác phải dùng số hiệu đầy đủ, ví dụ <ruby更新条目 编号="Step1_001">; chỉ ghi 001 thì cập nhật bước hiện tại.' : 'Cập nhật nội dung đã có → <ruby更新条目 编号="编号"> (số hiệu lấy phần sau dấu gạch dưới, ví dụ 001)');
        lines.push('Sản phẩm hoàn toàn mới → <ruby新条目> (không chắc thuộc bản ghi nào thì mở mục mới)');
        if (stepId === 'Overview') {
            lines.push('Trường "记录" trong danh sách hợp thành tham chiếu bước_số hiệu ở trên (ví dụ Step3_001).');
        }
    }
    lines.push('Chỉ xuất thẻ bản ghi khi người viết đã duyệt bản chốt; khi thảo luận bình thường tuyệt đối không dùng.');
    return lines.join('\n');
}

async function refreshRegistryEntry(book, entries, stepId) {
    const records = collectRecords(entries);
    const entry = await ensureEntryIn(book, entries, REGISTRY_KEY);
    const sources = stepId === 'Step3' ? records.filter((r) => ['Step1', 'StepL', 'Step2'].includes(r.stepId)).map((r) => `${r.stepId}_${r.num}:\n${String(findEntryIn(entries, r.key)?.content || '')}`).join('\n\n') : '';
    const sourceText = sources ? '\n\n【Nội dung nguồn để hợp nhất】\n' + sources.slice(0, 24000) + (sources.length > 24000 ? '\n【Nguồn quá dài nên đã cắt; phần thiếu phải đọc theo số hiệu, không được đoán】' : '') : '';
    Object.assign(entry, {
        content: buildRegistryContent(stepId, records) + sourceText,
        comment: 'RUBY viết thẻ · Bảng số hiệu (tự duy trì)',
        position: POS_AT_DEPTH, depth: 1, order: REGISTRY_ORDER,
        role: ROLE_SYSTEM, constant: true, disable: false,
    });
    return records;
}

/** 写入一条记录（新/更新）。返回 {key, label, action} */
async function writeRecord(record, stepId, guard = sessionGuard()) {
    if (!getSettings().draftToBook) return null;
    guard();
    const qualified = record.num.match(/^([^_]+)_(.+)$/);
    if (qualified && getStep(qualified[1])) {
        stepId = qualified[1];
        record = { ...record, num: qualified[2] };
    }
    const book = await ensureDraftBook();
    guard();
    const data = await loadBookData(book);
    guard();
    const entries = data.entries;
    const step = getStep(stepId);
    const label = extractRecordLabel(record.yaml) || 'Chưa đặt tên';
    const names = extractRecordNames(record.yaml);
    const defaults = recordDefaults(stepId);

    let target = null;
    let action = record.action;

    if (record.action === 'update') {
        // 优先按编号精确命中；编号为空或没中，按身份相似度兜底
        const exact = record.num ? findEntryIn(entries, recordKey(stepId, record.num)) : null;
        if (exact) {
            target = exact;
        } else {
            const sameStep = collectRecords(entries).filter((r) => r.stepId === stepId);
            for (const r of sameStep) {
                const e = findEntryIn(entries, r.key);
                const storedNames = Array.isArray(e?.key) ? e.key.slice(1) : [];
                if (names.some((n) => storedNames.some((s) => namesSimilar(s, n)))) {
                    target = e;
                    log(`[cardwriter] record update: matched ${r.key} by name similarity (số hiệu ${record.num || '(trống)'} không khớp)`);
                    break;
                }
            }
            if (!target) {
                const num = record.num || nextRecordNum(entries, stepId);
                target = await ensureEntryIn(book, entries, recordKey(stepId, num));
                action = 'new';
            }
        }
    } else {
        // 新条目：编号撞已有记录时按更新处理（AI复用了编号）
        const num = record.num || nextRecordNum(entries, stepId);
        const exists = findEntryIn(entries, recordKey(stepId, num));
        if (exists) {
            target = exists;
            action = 'update';
            log(`[cardwriter] record new: số hiệu ${num} đã tồn tại, xử lý như cập nhật`);
        } else {
            target = await ensureEntryIn(book, entries, recordKey(stepId, num));
        }
    }

    const primary = String(target.key?.[0] || '');
    if (!record.num) record.num = primary.slice(RECORD_PREFIX.length + stepId.length + 1);
    const oldExtras = Array.isArray(target.key) ? target.key.slice(1) : [];
    target.key = [...new Set([primary, ...oldExtras, ...names])];
    target.comment = `RUBY bản ghi viết thẻ · ${stepId} · ${primary.slice(RECORD_PREFIX.length + stepId.length + 1)} · ${label}`;
    target.content = record.yaml;
    target.position = defaults.position;
    target.order = defaults.order;
    target.constant = defaults.constant;
    target.disable = defaults.disable;
    target.excludeRecursion = true;
    target.preventRecursion = true;

    await refreshRegistryEntry(book, entries, state.stepId || stepId);
    // 清点步骤中落库：聊天书清单同步刷新，Ruby 看到的 uid 始终最新
    if (isScanStep(stepId)) {
        await refreshInventoryEntry(book, entries, stepId === 'ScanChar' ? 'char' : 'chat');
    }
    guard();
    await saveBook(book, data);
    guard();
    state.draftCount += 1;
    log(`[cardwriter] record ${action === 'new' ? 'created' : 'updated'}: ${primary} (${label}) -> ${book}`);
    return { key: primary, label, action };
}

/** 给当前步骤分配下一个可用编号（三位数字递增） */
function nextRecordNum(entries, stepId) {
    const nums = collectRecords(entries)
        .filter((r) => r.stepId === stepId)
        .map((r) => parseInt(r.num, 10))
        .filter((n) => !isNaN(n));
    const next = (nums.length ? Math.max(...nums) : 0) + 1;
    return String(next).padStart(3, '0');
}

// ---------- 步骤条目管理 ----------

/** 世界书编辑器当前正显示该书时，重渲染为最新落盘状态。 */
function reloadEditorIfShowing(book) {
    try {
        const sel = $('#world_editor_select');
        if (!sel?.length) return;
        const selected = sel.find('option:selected')?.[0];
        if (!selected || selected.textContent !== book) return;
        sel.trigger('change');
    } catch { /* 编辑器未打开或不可用 */ }
}

function deleteEntriesByKeys(entries, keys) {
    const keySet = new Set(keys);
    let removed = 0;
    for (const [uid, e] of Object.entries(entries)) {
        if (Array.isArray(e?.key) && keySet.has(e.key[0])) {
            delete entries[uid];
            removed++;
        }
    }
    return removed;
}

async function setStepEntries(book, stepId) {
    const data = await loadBookData(book);
    const entries = data.entries;

    // 清理遗留：旧会话的临时注入、已移除步骤（Step6.5/Step8）工件、v1 草稿条目
    const legacyKeys = [
        HOLD_KEY,
        ...LEGACY_STEP_IDS.flatMap((id) => {
            const sk = `RUBY写卡_${id.replace('.', '_')}`;
            return [sk, `${sk}_说明`, `${RECORD_PREFIX}${id}_`, `${LEGACY_DRAFT_PREFIX}${id}`];
        }),
    ];
    deleteEntriesByKeys(entries, legacyKeys);
    let legacyDraftRemoved = 0;
    for (const [uid, e] of Object.entries(entries)) {
        const primary = String(Array.isArray(e?.key) ? e.key[0] : '');
        if (primary.startsWith(LEGACY_DRAFT_PREFIX)) {
            delete entries[uid];
            legacyDraftRemoved++;
        }
    }

    // 关闭全部步骤条目（含说明条目）
    for (const s of CARDWRITER_DATA.steps) {
        const key = stepKey(s);
        for (const k of [key, `${key}_说明`]) {
            const e = findEntryIn(entries, k);
            if (e) e.disable = true;
        }
    }

    if (stepId) {
        const step = getStep(stepId);
        if (step) {
            const key = stepKey(step);
            const entry = await ensureEntryIn(book, entries, key);
            Object.assign(entry, {
                content: step.instruction,
                comment: `RUBY viết thẻ · ${step.id} ${step.name}`,
                position: POS_AT_DEPTH, depth: 1, order: 600,
                role: ROLE_SYSTEM, constant: true, disable: false,
            });

            if (getSettings().showGuide && step.guide) {
                const gEntry = await ensureEntryIn(book, entries, `${key}_说明`);
                Object.assign(gEntry, {
                    content: step.guide,
                    comment: `RUBY viết thẻ · ${step.id} Hướng dẫn (đồng bộ với bong bóng)`,
                    position: POS_AT_DEPTH, depth: 1, order: GUIDE_ORDER,
                    role: ROLE_SYSTEM, constant: true, disable: false,
                });
            }
        }
    }

    // 流程路线图 + 编号知识：常驻注入，随当前状态刷新
    await refreshRoadmapEntry(book, entries, stepId);
    await refreshRegistryEntry(book, entries, stepId);

    // 特殊步骤（ScanChar/ScanChat）：代码清点对应世界书 → 【世界书现状】常驻知识
    if (isScanStep(stepId)) {
        await refreshInventoryEntry(book, entries, stepId === 'ScanChar' ? 'char' : 'chat');
    } else {
        const inventory = findEntryIn(entries, INVENTORY_KEY);
        if (inventory) inventory.disable = true;
    }

    // ★ 第二段原子提交：开启目标步骤的最终状态
    await saveBook(book, data);
    reloadEditorIfShowing(book);

    if (legacyDraftRemoved) {
        log(`[cardwriter] removed ${legacyDraftRemoved} legacy v1 draft entries`);
    }

    // 验证日志
    const verify = [];
    for (const e of Object.values(data.entries)) {
        if (Array.isArray(e?.key) && e.key.some((k) => String(k).startsWith(STEP_PREFIX) || k === RULES_KEY || k === PERSONA_KEY || k === REGISTRY_KEY || k === ROADMAP_KEY || k === INVENTORY_KEY)) {
            if (!e.disable) verify.push(`${e.key[0]}(${String(e.content || '').length}ch)`);
        }
    }
    log(`[cardwriter] step entries active: ${stepId || 'none'} | injecting: ${verify.join(' | ') || 'nothing'}`);
}

// ---------- 路线图 ----------

function buildRoadmapContent(stepId) {
    const mainSteps = CARDWRITER_DATA.steps.filter((s) => !s.tool);
    const overview = CARDWRITER_DATA.steps.find((s) => s.id === 'Overview');
    const lines = ['【RUBY viết thẻ · Lộ trình】 (mục này do RUBY tự duy trì, cấm nhắc lại toàn bộ lộ trình trong câu trả lời)', 'Quy trình viết thẻ đầy đủ:'];
    mainSteps.forEach((s, i) => {
        lines.push(`${i + 1}. ${s.id} ${s.name}——${s.brief}`);
    });
    lines.push(`Cuối. ${overview.id} ${overview.name} — ${overview.brief} (người viết tự vào)`, '');
    const cur = getStep(stepId);
    if (!cur) {
        lines.push('Hiện tại: không có bước nào đang chạy.');
    } else {
        const idx = mainSteps.findIndex((s) => s.id === stepId);
        const total = mainSteps.length;
        if (cur.id === 'Overview') {
            lines.push(`Hiện tại: giai đoạn hợp thành (${overview.name}). ${overview.brief}.`);
        } else if (idx >= 0) {
            lines.push(`Hiện tại: bước ${idx + 1}/${total} — ${cur.id} ${cur.name}, ${cur.brief}.`);
            lines.push('Mỗi bước đều có thể làm đi làm lại: sản phẩm nhập kho theo bản ghi, RUBY không tự chuyển bước. Khi người viết bảo chuyển thì xuất <ruby切换/>; khi nhảy bước rõ ràng thì dùng mục tiêu thật, ví dụ <ruby切换 步骤="Step3"/>. StepX là công cụ tự kiểm, không phải chỗ giữ chỗ; chỉ có hai bước Scan phải vào bằng tay.');
        } else {
            lines.push(`Hiện tại: ${cur.id} ${cur.name} — ${cur.brief} (${cur.special ? 'bước đặc biệt, chỉ vào bằng tay; bấm lại thẻ bước để kiểm kê lại' : 'bước công cụ, không nằm trong quy trình chính'}).`);
        }
    }
    return lines.join('\n');
}

async function refreshRoadmapEntry(book, entries, stepId) {
    const entry = await ensureEntryIn(book, entries, ROADMAP_KEY);
    Object.assign(entry, {
        content: buildRoadmapContent(stepId),
        comment: 'RUBY viết thẻ · Lộ trình (tự duy trì)',
        position: POS_AT_DEPTH, depth: 1, order: 450,
        role: ROLE_SYSTEM, constant: true, disable: false,
    });
}

// ---------- 世界书现状清点（特殊步骤 ScanChar / ScanChat） ----------

const POS_LABELS = { 0: '角色前', 1: '角色后', 4: 'D0' };
const ROLE_NAMES = ['system', 'user', 'assistant'];

function posLabelOf(entry) {
    const pos = entry?.position;
    const name = pos === 4 ? `@D${entry.depth ?? 4}` : (POS_LABELS[pos] ?? `vị trí ${pos ?? '?'}`);
    if (pos === 4 && typeof entry?.role === 'number' && entry.role > 0) {
        return `${name}·${ROLE_NAMES[entry.role] || entry.role}`;
    }
    return name;
}

function isRubyProcessEntry(primary) {
    return primary === RULES_KEY || primary === PERSONA_KEY || primary === APPENDIX_KEY || primary === HOLD_KEY ||
        primary === ROADMAP_KEY || primary === REGISTRY_KEY || primary === INVENTORY_KEY ||
        primary.startsWith(STEP_PREFIX);
}

/** 把一本书的 entries 清点成人话清单（uid/条目名/关键词/位置/灯位/概率/预览） */
function buildInventoryContent(scope, bookName, entries) {
    const scopeName = scope === 'char' ? '主世界书' : '聊天世界书';
    const lines = [
        '【RUBY viết thẻ · Hiện trạng worldbook】 (mục này do code RUBY tự duy trì, cấm nhắc lại nguyên khối trong câu trả lời)',
        `Phạm vi kiểm kê: 《${bookName}》 (${scopeName}) · tổng ${Object.keys(entries).length} mục`,
        '',
    ];
    const sorted = Object.entries(entries)
        .map(([uid, e]) => ({ uid: parseInt(uid, 10), e }))
        .sort((a, b) => a.uid - b.uid);
    for (const { uid, e } of sorted) {
        const keys = (Array.isArray(e?.key) ? e.key : []).map(String).filter(Boolean);
        const sec = (Array.isArray(e?.keysecondary) ? e.keysecondary : []).map(String).filter(Boolean);
        const comment = String(e?.comment || '').trim();
        const primary = keys[0] || '';
        const content = String(e?.content || '');
        const preview = content.replace(/\s+/g, ' ').trim().slice(0, 60);
        const light = e?.disable ? '关闭' : (e?.constant ? '蓝灯' : (e?.vectorized ? '向量灯' : '绿灯'));
        const prob = e?.useProbability && typeof e?.probability === 'number' && e.probability < 100 ? ` · xác suất ${e.probability}%` : '';
        const sel = sec.length ? ` · từ phụ ${e?.selective ? ['AND ANY', 'NOT ALL', 'NOT ANY', 'AND ALL'][e.selectiveLogic ?? 0] || 'logic chưa rõ' : 'chưa có hiệu lực'}` : '';
        lines.push(`uid=${uid} · ${comment || primary || '(chưa đặt tên)'}${isRubyProcessEntry(primary) ? ' · (mục quy trình của RUBY, danh sách hợp thành cấm tham chiếu)' : ''}`);
        lines.push(`  từ khoá [${keys.join(', ')}]${sec.length ? ` · từ khoá phụ [${sec.join(', ')}]` : ''} · ${posLabelOf(e)} · thứ tự ${e?.order ?? '?'} · ${light}${sel}${prob}${content.length ? ` · nội dung ${content.length} ký tự` : ' · không có nội dung'}`);
        if (preview) lines.push(`  xem trước: ${preview}…`);
    }
    lines.push('');
    lines.push('灯位 (chế độ đèn) chỉ là trạng thái cấu hình, không có nghĩa prompt lần này chắc chắn được kích hoạt. Mục trong danh sách hợp thành phải là đối tượng: {"书":"主世界书","uid":5} hoặc {"记录":"主世界书:N"}/{"记录":"聊天世界书:N"}; trường bỏ trống thì theo nguồn. Giữ nguyên văn các khoá và giá trị tiếng Trung này.');
    const content = lines.join('\n');
    return content.length > 24000 ? content.slice(0, 24000) + '\n【Bản kiểm kê quá dài nên đã cắt; mục còn thiếu hãy tra theo tên sách và uid thật, không được đoán】' : content;
}

/**
 * 清点并写入【世界书现状】常驻知识条目。
 * scope='char' 扫当前卡主世界书；scope='chat' 扫当前聊天世界书（写卡会话即草稿书）。
 * 条目创建后常驻注入（不随离开步骤关闭），重新进入扫描步骤即刷新。
 */
async function refreshInventoryEntry(book, entries, scope) {
    let scanName = '';
    let scanEntries = null;
    let error = '';
    if (scope === 'char') {
        try { scanName = String(await st('/getcharbook')).trim(); } catch { /* 无主世界书 */ }
        if (!scanName) {
            error = 'Thẻ nhân vật hiện tại chưa gắn worldbook chính (hoặc không đọc được) — không có mục sẵn để kiểm kê. Nếu người viết có tệp thiết lập, hãy đi theo các bước thường để lưu bản ghi.';
        } else {
            try {
                const d = await loadBookData(scanName);
                scanEntries = d.entries;
            } catch (e) {
                error = `Đọc worldbook chính thất bại: ${e.message}`;
            }
        }
    } else {
        scanName = book;
        scanEntries = entries;
    }
    const content = error || buildInventoryContent(scope, scanName || '(không có)', scanEntries || {});
    const entry = await ensureEntryIn(book, entries, INVENTORY_KEY);
    Object.assign(entry, {
        content,
        comment: `RUBY viết thẻ · Hiện trạng worldbook (kiểm kê ${scope === 'char' ? '主世界书' : '聊天世界书'}, tự duy trì)`,
        position: POS_AT_DEPTH, depth: 1, order: 470,
        role: ROLE_SYSTEM, constant: true, disable: false,
    });
    log(`[cardwriter] inventory refreshed: ${scope === 'char' ? 'char' : 'chat'} book "${scanName}" (${error ? 'error' : Object.keys(scanEntries || {}).length + ' entries'})`);
    return entry;
}

// ---------- 步骤切换与会话 ----------

/** 内部切换核心（无 busy 守卫）：供 handleGenerationEnded 在记录落库后执行切换标记 */
async function applyStepSwitch(stepId) {
    const guard = sessionGuard();
    const book = await ensureDraftBook();
    guard();
    await setStepEntries(book, stepId);
    guard();
    state.stepId = stepId;
    state.lastStepId = stepId;
    state.lastAction = `Thẻ chuyển bước → ${stepId} ${getStep(stepId)?.name || ''}`;
    await writeProgress({ stepId, stepName: getStep(stepId)?.name || '' });
    notify('info', `RUBY viết thẻ: đã tự chuyển tới ${stepId} ${getStep(stepId)?.name || ''}`);
}

export async function switchStep(stepId, { manual = false } = {}) {
    if (state.busy) return false;
    if (!state.active) {
        state.lastError = 'Phiên viết thẻ chưa bật';
        emitState();
        return false;
    }
    const step = getStep(stepId);
    if (stepId && !step) {
        state.lastError = `Bước không xác định: ${stepId}`;
        emitState();
        return false;
    }
    const guard = sessionGuard();
    state.busy = true;
    try {
        const book = await ensureDraftBook();
        guard();
        await setStepEntries(book, stepId);
        guard();
        state.stepId = stepId;
        state.lastStepId = stepId;
        state.lastAction = `Chuyển ${manual ? 'Tay' : 'Tự động'} → ${stepId || 'kết thúc'}`;
        await writeProgress({ stepId, stepName: step?.name || '' });
        emitState();
        notify('info', `RUBY viết thẻ: đã chuyển tới ${stepId ? `${stepId} ${step?.name}` : 'nghỉ'}`);
        return true;
    } catch (e) {
        if (!guard.isCurrent()) return false;
        state.lastError = e.message;
        warn(`[cardwriter] switchStep failed: ${e.message}`);
        emitState();
        return false;
    } finally {
        state.busy = false;
        if (capturePending && state.active) scheduleCapture();
    }
}

export async function startSession(stepId = 'StepW') {
    if (isAgentMode()) { state.lastError = 'Hãy chuyển sang chế độ viết thẻ theo bước trước'; emitState(); return false; }
    if (state.busy) return false;
    if (!getStep(stepId)) { state.lastError = `Bước không xác định: ${stepId}`; emitState(); return false; }
    if (!ctx()?.chat) {
        state.lastError = 'Hãy mở một cuộc trò chuyện trước';
        emitState();
        return false;
    }
    const guard = sessionGuard();
    state.busy = true;
    try {
        const book = await ensureDraftBook();
        guard();
        await setupBaseEntries(book);
        guard();
        await setStepEntries(book, stepId);
        guard();
        const c = ctx();
        Object.assign(state, {
            active: true,
            stepId,
            lastStepId: stepId,
            // 楼层游标从当前聊天末尾起算：只捕捉会话开始后的新楼层，历史楼层不重放
            // （历史里的合成清单由 scanAndPromptManifest 按 manifestPrompted 水位补扫）
            lastHandledMessage: Array.isArray(c?.chat) ? c.chat.length - 1 : -1,
            lastError: null,
            lastAction: `Bắt đầu phiên → ${stepId}`,
            draftCount: 0,
            startedAt: Date.now(),
        });
        await writeProgress({ stepId, stepName: getStep(stepId)?.name || '', book });
        emitState();
        notify('success', `Đã bắt đầu phiên RUBY viết thẻ (${stepId} ${getStep(stepId)?.name || ''}), quy tắc và lộ trình đã được tiêm`);
        setTimeout(() => { scanAndPromptManifest().catch(() => { }); }, 0);
        return true;
    } catch (e) {
        if (!guard.isCurrent()) return false;
        state.lastError = e.message;
        warn(`[cardwriter] startSession failed: ${e.message}`);
        emitState();
        return false;
    } finally {
        state.busy = false;
        if (capturePending && state.active) scheduleCapture();
    }
}

export async function endSession({ keepDrafts = true } = {}) {
    if (state.busy) return false;
    const guard = sessionGuard();
    state.busy = true;
    try {
        const book = await ensureDraftBook();
        const data = await loadBookData(book);
        guard();
        if (!keepDrafts) {
            for (const [uid, e] of Object.entries(data.entries)) {
                const k = Array.isArray(e?.key) ? e.key[0] : '';
                if (k === RULES_KEY || k === PERSONA_KEY || k === APPENDIX_KEY || k === HOLD_KEY || k === ROADMAP_KEY || k === REGISTRY_KEY || k === INVENTORY_KEY ||
                    k.startsWith(STEP_PREFIX) || k.startsWith(RECORD_PREFIX) || k.startsWith(LEGACY_DRAFT_PREFIX)) {
                    delete data.entries[uid];
                }
            }
        } else {
            const offKeys = new Set([RULES_KEY, PERSONA_KEY, APPENDIX_KEY, ROADMAP_KEY, REGISTRY_KEY, INVENTORY_KEY]);
            for (const s of CARDWRITER_DATA.steps) {
                offKeys.add(stepKey(s));
                offKeys.add(`${stepKey(s)}_说明`);
            }
            for (const e of Object.values(data.entries)) {
                if (Array.isArray(e?.key) && offKeys.has(e.key[0])) e.disable = true;
            }
        }
        await saveBook(book, data);
        guard();
        reloadEditorIfShowing(book);
        Object.assign(state, {
            active: false,
            stepId: null,
            lastStepId: null,
            lastHandledMessage: -1,
            lastAction: keepDrafts ? 'Kết thúc phiên (giữ bản ghi)' : 'Kết thúc phiên (đã xoá các mục)',
        });
        clearProgress();
        emitState();
        notify('info', keepDrafts ? 'Phiên RUBY viết thẻ đã kết thúc, bản ghi được giữ trong worldbook trò chuyện' : 'Phiên RUBY viết thẻ đã kết thúc, các mục viết thẻ đã được xoá');
        return true;
    } catch (e) {
        if (!guard.isCurrent()) return false;
        state.lastError = e.message;
        warn(`[cardwriter] endSession failed: ${e.message}`);
        emitState();
        return false;
    } finally {
        state.busy = false;
        if (capturePending && state.active) scheduleCapture();
    }
}

// ---------- 合成角色卡 ----------

const POS_MAP = { '角色前': 0, '角色后': 1, 'D0': 4 };
const positionOf = (entry) => Number.isInteger(entry.位置) ? entry.位置 : (POS_MAP[entry.位置 || '角色前'] ?? 0);

function sanitizeDownloadName(name) {
    return String(name || 'Thẻ nhân vật').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
}

function validateManifest(manifest) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || !Array.isArray(manifest.条目)) throw new Error('Danh sách hợp thành phải có mảng "条目" (mục)');
    if (manifest.卡名 != null && typeof manifest.卡名 !== 'string') throw new Error('"卡名" (tên thẻ) phải là chuỗi');
    if (manifest.分析任务 != null && !Array.isArray(manifest.分析任务)) throw new Error('"分析任务" (nhiệm vụ phân tích) phải là mảng');
    const stringList = (value, label) => {
        if (value != null && (!Array.isArray(value) || value.some((s) => typeof s !== 'string'))) throw new Error(`${label} phải là mảng chuỗi`);
    };
    for (const entry of manifest.条目) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Mỗi phần tử của mảng "条目" phải là đối tượng, hãy dùng {书, uid} hoặc {记录:"tên sách:uid"}');
        if (entry.条目名 != null && typeof entry.条目名 !== 'string') throw new Error('"条目名" (tên mục) phải là chuỗi');
        if (entry.启用 != null && typeof entry.启用 !== 'boolean') throw new Error('"启用" (bật) phải là giá trị boolean');
        stringList(entry.关键词, '关键词'); stringList(entry.副关键词, '副关键词');
        if (entry.位置 != null && !Object.hasOwn(POS_MAP, entry.位置) && !(Number.isInteger(entry.位置) && entry.位置 >= 0 && entry.位置 <= 8)) throw new Error(`Vị trí mục không được hỗ trợ: ${entry.位置}`);
        if (entry.灯位 != null && !['蓝灯', '绿灯', '关闭'].includes(entry.灯位)) throw new Error(`Chế độ đèn không được hỗ trợ: ${entry.灯位}`);
        for (const key of ['顺序', '深度']) if (entry[key] != null && (!Number.isInteger(entry[key]) || entry[key] < 0)) throw new Error(`${key} phải là số nguyên không âm`);
    }
    for (const task of manifest.分析任务 || []) {
        if (!task || typeof task !== 'object' || typeof task.任务名 !== 'string' || !task.任务名.trim() || typeof task.提示词条目名 !== 'string' || !task.提示词条目名.trim()) throw new Error('Nhiệm vụ phân tích phải có "任务名" (tên nhiệm vụ) và "提示词条目名" (tên mục prompt) dạng chuỗi');
        if (task.输出条目名 != null && typeof task.输出条目名 !== 'string') throw new Error('"输出条目名" (tên mục đầu ra) phải là chuỗi');
        stringList(task.参考条目, '参考条目'); stringList(task.捕捉关键词, '捕捉关键词');
        if (task.周期位置 != null && (!Number.isInteger(task.周期位置) || task.周期位置 < 1)) throw new Error('"周期位置" (vị trí chu kỳ) phải là số nguyên dương');
    }
    if (!manifest.条目.length && !manifest.分析任务?.length) throw new Error('Danh sách hợp thành không có mục hay nhiệm vụ phân tích nào');
}

function manifestSummary(manifest) {
    const entries = manifest.条目 || [];
    const tasks = manifest.分析任务 || [];
    const nameOf = (e) => e.条目名 || (e.uid != null ? `${e.书 || '书'}:${e.uid}` : (e.记录 || 'Chưa đặt tên'));
    return [
        `Tên thẻ: ${manifest.卡名 || '(chưa đặt tên)'}`,
        `Mục: ${entries.length} (${entries.map((e) => `${nameOf(e)}[${(e.关键词 || []).join('/')}]·${e.位置 || '角色前'}${e.顺序 != null ? '#' + e.顺序 : ''}·${e.灯位 || '蓝灯'}`).join('; ') || '(không có)'})`,
        `Nhiệm vụ phân tích: ${tasks.length} (${tasks.map((t) => `${t.任务名} (bắt từ khoá: ${(t.捕捉关键词 || []).join('/')})`).join('; ') || '(không có)'})`,
    ].join('\n');
}

/** 合成确认弹窗：检测到合成清单 → 现在下载 / 再改改。返回 Promise<'build'|'chat'> */
function showBuildConfirm(manifest) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.id = 'ruby_cw_confirm';
        overlay.innerHTML = `
            <div class="cw-confirm-card">
                <div class="cw-confirm-title">📦 Thẻ đã viết xong: ${sanitizeDownloadName(manifest.卡名)}</div>
                <div class="cw-confirm-body"><pre style="white-space:pre-wrap;font-size:12px;margin:0;">${String(manifestSummary(manifest)).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))}</pre></div>
                <div class="cw-confirm-body">Phát hiện danh sách hợp thành — hợp thành và tải xuống ngay bây giờ?<br>Sau khi xác nhận: worldbook trò chuyện được dọn thành các mục sạch · ghi phương án RubyAnalyzer · tải JSON thẻ nhân vật v3.</div>
                <div class="cw-confirm-actions">
                    <button class="cw-btn cw-btn-green" data-choice="build">📦 Tải ngay</button>
                    <button class="cw-btn cw-btn-outline" data-choice="chat">💬 Sửa thêm</button>
                </div>
            </div>`;
        document.body.appendChild(overlay);
        const done = (choice) => {
            cancelBuildConfirm = null;
            overlay.remove();
            document.removeEventListener('keydown', onKey);
            resolve(choice);
        };
        cancelBuildConfirm = () => done('chat');
        const onKey = (e) => {
            if (e.key === 'Escape') done('chat');
        };
        document.addEventListener('keydown', onKey);
        overlay.querySelector('[data-choice="build"]')?.addEventListener('click', () => done('build'));
        overlay.querySelector('[data-choice="chat"]')?.addEventListener('click', () => done('chat'));
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) done('chat');
        });
    });
}

/** 由记录条目构建 v3 卡条目（与 build-card.js 的 v3 形状一致）；引用既有条目时未覆盖字段沿用来源现状 */
function buildCardEntry(index, mEntry) {
    const position = positionOf(mEntry);
    const positionStr = position === 4 ? 'at_depth' : (position === 1 ? 'after_char' : 'before_char');
    const light = mEntry.灯位 === '蓝灯';
    const disabled = mEntry.灯位 === '关闭' || mEntry.启用 === false;
    const keys = [...new Set(mEntry._source ? (mEntry.关键词 || []) : [mEntry.条目名, ...(mEntry.关键词 || [])])].filter(Boolean);
    const depth = typeof mEntry.深度 === 'number' ? mEntry.深度 : (mEntry.位置 === 'D0' ? 0 : 4);
    const src = mEntry._source || null;
    const ROLE_MAP = { system: 0, user: 1, assistant: 2 };
    const role = typeof mEntry.角色 === 'number' ? mEntry.角色
        : (ROLE_MAP[mEntry.角色] ?? (src && typeof src.role === 'number' ? src.role : 0));
    const selective = src ? (mEntry._hasExplicitSec || !!src.selective) : true;
    const result = {
        id: index,
        keys,
        secondary_keys: (mEntry.副关键词 || []).filter(Boolean),
        comment: mEntry.条目名,
        content: mEntry._content,
        constant: light,
        selective,
        use_regex: true,
        enabled: !disabled,
        position: positionStr,
        insertion_order: typeof mEntry.顺序 === 'number' ? mEntry.顺序 : 100,
        extensions: {
            ...src?.extensions,
            position,
            exclude_recursion: src ? !!src.excludeRecursion : true,
            display_index: index,
            probability: src && typeof src.probability === 'number' ? src.probability : 100,
            useProbability: src ? !!src.useProbability : true,
            depth,
            selectiveLogic: src && typeof src.selectiveLogic === 'number' ? src.selectiveLogic : 0,
            prevent_recursion: src ? !!src.preventRecursion : true,
            delay_until_recursion: src?.delayUntilRecursion ?? false,
            role,
            vectorized: src ? !!src.vectorized : false,
        },
    };
    if (src) for (const field of ['outletName', 'group', 'groupOverride', 'groupWeight', 'scanDepth', 'caseSensitive', 'matchWholeWords', 'useGroupScoring', 'automationId', 'sticky', 'cooldown', 'delay', 'triggers', 'ignoreBudget', 'matchPersonaDescription', 'matchCharacterDescription', 'matchCharacterPersonality', 'matchCharacterDepthPrompt', 'matchScenario', 'matchCreatorNotes']) {
        if (src[field] !== undefined) result.extensions[field.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())] = src[field];
    }
    return result;
}

/** 由 manifest.分析任务 构建 RubyAnalyzer preset */
function buildRubyAnalyzer(manifest) {
    const tasksSrc = manifest.分析任务 || [];
    const pool = [];
    const poolVarOf = new Map();
    for (const t of tasksSrc) {
        for (const ref of (t.参考条目 || [])) {
            if (!poolVarOf.has(ref)) {
                poolVarOf.set(ref, `ref_item_${pool.length}${Math.random().toString(36).slice(2, 5)}`);
                pool.push({ entryKey: ref, varName: poolVarOf.get(ref), label: ref });
            }
        }
    }
    const tasks = tasksSrc.map((t, i) => {
        const id = i + 1;
        const refs = [...(t.参考条目 || []).map((r) => poolVarOf.get(r)).filter(Boolean), 'constraintLibrary'];
        return {
            id,
            displayName: String(t.任务名 || `Nhiệm vụ ${id}`),
            triggerFloors: [],
            cyclePositions: [typeof t.周期位置 === 'number' ? t.周期位置 : (i + 1) * 2],
            promptKey: String(t.提示词条目名 || ''),
            outputKey: String(t.输出条目名 || `${t.任务名} - đầu ra`),
            extraKeys: String((t.捕捉关键词 || [])[0] || ''),
            outputVarName: `task_${id}_Output`,
            enableJailbreak: true,
            outputConstant: false,
            outputDisable: 0,
            selective: false,
            selectiveKeysEnabled: false,
            selectiveKeys: [],
            noRecursion: false,
            position: 1,
            depth: 4,
            order: 9 + id,
            useReferences: refs,
            useOutputs: [`task_${id}_Output`],
            keywordScanEnabled: (t.捕捉关键词 || []).length > 0,
            keywordScanKeywords: (t.捕捉关键词 || []).map(String),
            characters: [],
            enabled: true,
        };
    });
    return {
        charName: String(manifest.卡名 || ''),
        summaryProvider: null,
        yuzukiIncludePlot: false,
        activePresetId: 'preset_generated_1',
        jailbreak: null,
        gen: null,
        customContentTags: null,
        presets: [{
            id: 'preset_generated_1',
            name: 'Phương án 1',
            tasks,
            referencePool: pool,
            startupTask: {
                enabled: false,
                displayName: 'Phân tích mở đầu',
                triggerFloors: [1, 2],
                cyclePositions: [1, 2],
                promptKey: '',
                outputKey: '',
                extraKeys: '',
                outputVarName: 'startupOutput',
                enableJailbreak: true,
                outputConstant: false,
                outputDisable: 0,
                selective: false,
                selectiveKeysEnabled: false,
                selectiveKeys: [],
                noRecursion: false,
                position: 0,
                depth: 4,
                order: 100,
                useReferences: [],
                useOutputs: [],
                keywordScanEnabled: false,
                keywordScanKeywords: [],
                characters: [],
            },
            director: {
                enabled: false,
                displayName: 'Chế độ đạo diễn',
                cycleLength: 2,
                aggressive: true,
                minSpacing: 0,
                retryLimit: 2,
                planKey: 'ruby导演计划',
                useReferences: [],
            },
        }],
    };
}

/** 下载文本文件 */
function downloadJson(fileName, text) {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/**
 * 合成结果框：自动下载可能被环境吞掉（移动端浏览器/沙箱iframe/无手势上下文），
 * 弹出带真实下载链接的结果框兜底——用户点链接即手动保存。
 * 同时说明世界书整理是合成的一部分（设计行为），避免"书变了没拿到卡"的困惑。
 */
function showComposeResult(fileName, text, stats) {
    try {
        const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        const overlay = document.createElement('div');
        overlay.id = 'ruby_cw_confirm';
        const safe = sanitizeDownloadName(fileName).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        overlay.innerHTML = `
            <div class="cw-confirm-card">
                <div class="cw-confirm-title">✅ Đã hợp thành thẻ nhân vật: ${safe}</div>
                <div class="cw-confirm-body">Hợp thành xong: ${stats.entryCount} mục · ${stats.taskCount} nhiệm vụ phân tích.<br>Worldbook trò chuyện đã được dọn thành các mục sạch (đúng thiết kế của bước hợp thành).<br>Tệp JSON lẽ ra đã tự tải xuống — nếu trình duyệt không phản ứng (hay gặp trên điện thoại), hãy bấm nút bên dưới để lưu tay.</div>
                <div class="cw-confirm-actions">
                    <a class="cw-btn cw-btn-green" href="${url}" download="${safe}.json" style="text-decoration:none;text-align:center;display:flex;align-items:center;justify-content:center;">💾 Lưu ${safe}.json</a>
                    <button class="cw-btn cw-btn-outline" data-choice="close">Đóng</button>
                </div>
            </div>`;
        document.body.appendChild(overlay);
        const close = () => {
            overlay.remove();
            setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
        };
        overlay.querySelector('[data-choice="close"]')?.addEventListener('click', close);
        setTimeout(close, 10 * 60 * 1000);
    } catch { /* 结果框失败不影响主流程 */ }
}

/**
 * 合成角色卡：按 manifest 把记录整理为成品。
 * ① 聊天世界书 → 干净条目（正规名称/关键词/位置/灯位），未引用的记录与过程条目清除
 * ② RubyAnalyzer preset 按分析任务生成
 * ③ 下载 v3 角色 JSON
 */
async function buildCharacterCardFromManifest(manifest, guard = sessionGuard()) {
    guard();
    validateManifest(manifest);
    manifest = JSON.parse(JSON.stringify(manifest));
    const book = await ensureDraftBook();
    const data = await loadBookData(book);
    const records = collectRecords(data.entries);
    const recordOf = (ref) => {
        const m = String(ref || '').match(/^([^_]+)_(.+)$/);
        if (!m) return null;
        const key = `${RECORD_PREFIX}${m[1]}_${m[2]}`;
        const rec = records.find((r) => r.key === key);
        return rec ? findEntryIn(data.entries, key) : null;
    };
    const contentOf = (entry) => String(entry?.content ?? '');

    // ---- 既有条目引用：主世界书 / 聊天世界书 / 任意书名（全局导入的书）的 "书:uid" ----
    let charBookName = '';
    try { charBookName = String(await st('/getcharbook')).trim(); } catch { /* 无主世界书 */ }
    const bookDataCache = new Map([['聊天世界书', data]]);
    const getBookData = async (scope) => {
        guard();
        if (bookDataCache.has(scope)) return bookDataCache.get(scope);
        let d = null;
        try {
            if (scope === '主世界书') {
                if (charBookName) d = await loadBookData(charBookName);
            } else {
                d = await loadBookData(scope); // 任意书名：全局导入的世界书，无需绑定
            }
            if (d && (!d.entries || Object.keys(d.entries).length === 0)) d = null; // 不存在/空书一律视为无此书
        } catch { guard(); d = null; }
        guard();
        bookDataCache.set(scope, d);
        return d;
    };
    const normalizeScope = (raw) => {
        if (raw === book || raw === '聊天世界书' || /^chat\s*book$/i.test(raw)) return '聊天世界书';
        if (raw === charBookName || raw === '主世界书' || /^(char|character)\s*book$/i.test(raw)) return '主世界书';
        return raw;
    };
    const parseBookRef = (ref) => {
        if (ref && typeof ref === 'object' && ref.uid != null) {
            const raw = String(ref.书 || ref.book || ref.source || '').trim();
            const uid = Number(ref.uid);
            if (!raw || !/^\d+$/.test(String(ref.uid)) || !Number.isSafeInteger(uid)) return null;
            return { scope: normalizeScope(raw), uid };
        }
        const m = String(ref || '').match(/^(.+?)\s*[:：]\s*#?(\d+)\s*$/);
        if (!m || !m[1].trim()) return null;
        return { scope: normalizeScope(m[1].trim()), uid: Number(m[2]) };
    };
    /** 统一解析（异步）：记录引用 → 草稿记录内容；书:uid 引用 → 既有条目内容 + 来源数据（供默认值沿用） */
    const resolveRef = async (ref) => {
        const pr = parseBookRef(ref);
        if (pr) {
            const d = await getBookData(pr.scope);
            if (!d) return { notFoundBook: pr };
            const hit = d.entries[pr.uid];
            if (!hit) return { notFoundUid: pr };
            return { content: String(hit.content ?? ''), source: hit, bookRef: pr };
        }
        const rec = recordOf(ref);
        if (!rec) return null;
        return { content: contentOf(rec), source: null, bookRef: null, recordUid: rec.uid };
    };
    const refDisplay = (ref) => {
        if (ref && typeof ref === 'object') return `${ref.书 || '书'}:${ref.uid}`;
        return String(ref ?? '');
    };
    const resolveInto = async (holder, refField, required = false) => {
        const ref = refField ? holder[refField] : (holder.uid != null ? { 书: holder.书, uid: holder.uid } : holder.记录);
        if (ref == null || ref === '') {
            if (required) missing.push(`${refField || '条目'} chưa chỉ định nguồn`);
            return !required;
        }
        const r = await resolveRef(ref);
        guard();
        if (!r) { missing.push(refDisplay(ref)); return false; }
        if (r.notFoundBook) { missing.push(`${r.notFoundBook.scope}:${r.notFoundBook.uid} (worldbook 《${r.notFoundBook.scope}》 không tồn tại hoặc rỗng)`); return false; }
        if (r.notFoundUid) { missing.push(`${r.notFoundUid.scope}:${r.notFoundUid.uid} (sách này không có uid đó)`); return false; }
        // 聊天书引用命中 RUBY 流程条目（规则/人设/路线图等）→ 拒绝，防止绑错书时静默合成垃圾卡
        if (r.bookRef?.scope === '聊天世界书') {
            const primary = String(Array.isArray(r.source?.key) ? r.source.key[0] : '');
            if (isRubyProcessEntry(primary)) {
                missing.push(`聊天世界书:${r.bookRef.uid} (mục quy trình của RUBY, cấm tham chiếu)`);
                return false;
            }
        }
        holder._content = r.content;
        holder._source = r.source;
        holder._bookRef = r.bookRef;
        holder._recordUid = r.recordUid;
        return true;
    };

    // 引用解析 + 缺失检查（条目 / 分析任务 / 角色描述来源 / 开场白来源）
    const missing = [];
    for (const mEntry of (manifest.条目 || [])) await resolveInto(mEntry, null, true);
    for (const t of (manifest.分析任务 || [])) await resolveInto(t, '记录', true);
    await resolveInto(manifest, '角色描述来源');
    const description = manifest._content || '';
    manifest._content = undefined;
    await resolveInto(manifest, '开场白来源');
    const first_mes = manifest._content || '';
    manifest._content = undefined;
    if (missing.length) {
        const chatCount = Object.keys(data.entries).length;
        const charData = await getBookData('主世界书');
        const charCount = charData ? Object.keys(charData.entries).length : 0;
        throw new Error(`Danh sách tham chiếu mục không hợp lệ hoặc không tồn tại: ${[...new Set(missing)].join(', ')}. Worldbook trò chuyện hiện tại 《${book}》 có ${chatCount} mục${charBookName ? `, worldbook chính 《${charBookName}》 có ${charCount} mục` : ', chưa gắn worldbook chính'} — tham chiếu uid hỗ trợ "主世界书:N" / "聊天世界书:N" / "tên sách bất kỳ:N" (sách nhập toàn cục không cần gắn). Tra uid thật bằng /ruby read all=true json=true book=tên_sách`);
    }

    // 既有条目默认值：清单省略的字段沿用来源条目现状（位置/顺序/深度/灯位/关键词等）
    const keysOf = (src) => (Array.isArray(src?.key) ? src.key.map(String).filter(Boolean) : []);
    for (const mEntry of (manifest.条目 || [])) {
        const src = mEntry._source;
        if (!src) continue;
        const hasLight = mEntry.灯位 != null;
        mEntry._hasExplicitSec = Array.isArray(mEntry.副关键词) && mEntry.副关键词.length > 0;
        if (mEntry.条目名 == null) mEntry.条目名 = String(src.comment || '').trim() || keysOf(src)[0] || 'Mục chưa đặt tên';
        if (!Array.isArray(mEntry.关键词) || mEntry.关键词.length === 0) mEntry.关键词 = keysOf(src);
        if (!Array.isArray(mEntry.副关键词)) mEntry.副关键词 = (Array.isArray(src.keysecondary) ? src.keysecondary.map(String).filter(Boolean) : []);
        if (mEntry.位置 == null) mEntry.位置 = POS_LABELS[src.position] ?? src.position ?? 0;
        if (mEntry.顺序 == null) mEntry.顺序 = typeof src.order === 'number' ? src.order : 100;
        if (mEntry.深度 == null) mEntry.深度 = typeof src.depth === 'number' ? src.depth : (mEntry.位置 === 'D0' ? 0 : 4);
        if (mEntry.灯位 == null) mEntry.灯位 = src.disable ? '关闭' : (src.constant ? '蓝灯' : '绿灯');
        if (mEntry.启用 == null) mEntry.启用 = hasLight ? mEntry.灯位 !== '关闭' : !src.disable;
    }

    // 分析任务缺提示词条目时自动补挂（关闭条目，角色前 999）
    const entryNames = new Set((manifest.条目 || []).flatMap((e) => e._source ? (e.关键词 || []) : [e.条目名, ...(e.关键词 || [])]));
    for (const t of (manifest.分析任务 || [])) {
        if (t.提示词条目名 && !entryNames.has(t.提示词条目名)) {
            manifest.条目.push({
                记录: t.记录,
                条目名: t.提示词条目名,
                关键词: [t.提示词条目名],
                位置: '角色前',
                顺序: 999,
                灯位: '关闭',
                深度: 4,
                副关键词: [],
                启用: false,
                _content: t._content,
                _recordUid: t._recordUid,
                _bookRef: t._bookRef,
                _source: t._source,
            });
            entryNames.add(t.提示词条目名);
            log(`[cardwriter] manifest: auto-appended prompt entry ${t.提示词条目名}`);
        }
    }

    for (const task of manifest.分析任务 || []) for (const reference of task.参考条目 || []) {
        if (!entryNames.has(reference)) throw new Error(`Mục tham khảo của nhiệm vụ phân tích “${task.任务名}” không có trong thẻ: ${reference}`);
    }

    // ---- 构建卡 JSON（v3，与 build-card.js 同形） ----
    const cardEntries = (manifest.条目 || []).map((e, i) => buildCardEntry(i, e));
    const cardName = String(manifest.卡名 || 'Thẻ nhân vật');
    const extensions = {
        talkativeness: '0.5',
        fav: false,
        world: cardName,
        depth_prompt: { prompt: '', depth: 4, role: 'system' },
        regex_scripts: [],
        RubyAnalyzer: buildRubyAnalyzer(manifest),
    };
    const cardData = {
        name: cardName,
        description,
        personality: '',
        scenario: '',
        first_mes,
        mes_example: '',
        creator_notes: '',
        system_prompt: '',
        post_history_instructions: '',
        tags: [],
        creator: '',
        character_version: '1.0',
        alternate_greetings: [],
        extensions,
        group_only_greetings: [],
        character_book: { entries: cardEntries, name: cardName },
    };
    const card = {
        name: cardName,
        description,
        personality: '',
        scenario: '',
        first_mes,
        mes_example: '',
        creatorcomment: '',
        avatar: 'none',
        talkativeness: '0.5',
        fav: false,
        tags: [],
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: cardData,
        create_date: new Date().toISOString(),
    };

    // ---- 重写聊天世界书：引用的记录/聊天书条目转干净条目，其余 RUBY 条目清除 ----
    const referencedKeys = new Set();
    const chatRefByUid = new Map();
    for (const mEntry of (manifest.条目 || [])) {
        if (mEntry._bookRef) {
            if (mEntry._bookRef.scope === '聊天世界书') chatRefByUid.set(mEntry._bookRef.uid, mEntry);
        } else if (mEntry.记录) {
            referencedKeys.add(`${RECORD_PREFIX}${mEntry.记录}`);
        }
    }
    for (const [uid, e] of Object.entries(data.entries)) {
        const primary = String(Array.isArray(e?.key) ? e.key[0] : '');
        const isRuby = primary === RULES_KEY || primary === PERSONA_KEY || primary === APPENDIX_KEY || primary === HOLD_KEY ||
            primary === ROADMAP_KEY || primary === REGISTRY_KEY || primary === INVENTORY_KEY ||
            primary.startsWith(STEP_PREFIX) || primary.startsWith(RECORD_PREFIX) || primary.startsWith(LEGACY_DRAFT_PREFIX);
        if (!isRuby) continue;
        if (!referencedKeys.has(primary) && !chatRefByUid.has(parseInt(uid, 10))) {
            delete data.entries[uid];
        }
    }
    const rewritten = new Set();
    (manifest.条目 || []).forEach((mEntry, index) => {
        let e = null;
        let sourceUid;
        if (mEntry._bookRef) {
            if (mEntry._bookRef.scope !== '聊天世界书') return; // 主世界书条目不动原书，只进卡JSON
            sourceUid = mEntry._bookRef.uid;
        } else if (mEntry.记录) {
            sourceUid = mEntry._recordUid;
        }
        e = data.entries[sourceUid];
        if (!e) return;
        if (rewritten.has(sourceUid)) {
            const uid = Math.max(-1, ...Object.keys(data.entries).map(Number)) + 1;
            e = data.entries[uid] = { ...e, uid };
        }
        rewritten.add(sourceUid);
        const disabled = mEntry.灯位 === '关闭' || mEntry.启用 === false;
        Object.assign(e, {
            key: cardEntries[index].keys,
            comment: mEntry.条目名,
            content: mEntry._content,
            position: positionOf(mEntry),
            depth: typeof mEntry.深度 === 'number' ? mEntry.深度 : (mEntry.位置 === 'D0' ? 0 : 4),
            order: typeof mEntry.顺序 === 'number' ? mEntry.顺序 : 100,
            constant: mEntry.灯位 === '蓝灯',
            disable: disabled,
            excludeRecursion: mEntry._source ? !!mEntry._source.excludeRecursion : true,
            preventRecursion: mEntry._source ? !!mEntry._source.preventRecursion : true,
            keysecondary: cardEntries[index].secondary_keys,
            selective: cardEntries[index].selective,
            selectiveLogic: cardEntries[index].extensions.selectiveLogic,
            role: cardEntries[index].extensions.role,
        });
        if (mEntry.位置 === 'D0' && typeof mEntry.角色 === 'number') e.role = mEntry.角色;
    });
    guard();
    await saveBook(book, data);
    reloadEditorIfShowing(book);

    guard();
    // ---- 下载 JSON ----
    const entryCount = (manifest.条目 || []).length;
    const taskCount = (manifest.分析任务 || []).length;
    const jsonText = JSON.stringify(card, null, 4);
    downloadJson(`${sanitizeDownloadName(cardName)}.json`, jsonText);
    showComposeResult(cardName, jsonText, { entryCount, taskCount });
    log(`[cardwriter] card composed: ${cardName} | entries=${entryCount} | tasks=${taskCount}`);
    return { cardName, entryCount, taskCount };
}

// ---------- 合成清单补扫（历史楼层） ----------

function manifestWatermark() {
    const v = readProgress()?.manifestPrompted;
    return typeof v === 'number' ? v : -1;
}

function findLatestManifestInChat(chat, fromIndex = 0, { includeUser = false } = {}) {
    for (let i = chat.length - 1; i >= fromIndex; i--) {
        const m = chat[i];
        if (m?.is_user !== false && !(includeUser && m?.is_user === true)) continue;
        const manifest = extractManifest(String(m.mes || ''));
        if (manifest) return { manifest, index: i };
    }
    return null;
}

async function promptManifestChoice(manifest, stepId, messageIndex) {
    const guard = sessionGuard();
    try { await writeProgress({ manifestPrompted: messageIndex }); } catch { /* ignore */ }
    try {
        guard();
        validateManifest(manifest);
        const choice = await showBuildConfirm(manifest);
        guard();
        if (choice !== 'build') {
            state.lastAction = `${stepId} phát hiện danh sách hợp thành → người viết chọn sửa thêm`;
            return null;
        }
        const result = await buildCharacterCardFromManifest(manifest, guard);
        guard();
        Object.assign(state, {
            active: false,
            stepId: null,
            lastStepId: null,
            lastHandledMessage: -1,
            lastAction: `Hợp thành xong → ${result.cardName} (${result.entryCount} mục · ${result.taskCount} nhiệm vụ)`,
        });
        clearProgress();
        // 保留清单水位：同聊天再次开始会话/重载时，这条已合成的清单不会被补扫重弹
        try { await writeProgress({ manifestPrompted: messageIndex }); } catch { /* ignore */ }
        notify('success', `RUBY viết thẻ: ${result.cardName} đã hợp thành xong! JSON thẻ nhân vật đang được tải xuống, worldbook trò chuyện đã dọn thành các mục sạch`, { timeOut: 8000 });
        return result;
    } catch (e) {
        if (!guard.isCurrent()) return null;
        state.lastError = e.message;
        warn(`[cardwriter] build failed: ${e.message}`);
        notify('error', `RUBY viết thẻ: hợp thành thất bại (danh sách ở tầng ${messageIndex + 1}: ${e.message})`, { timeOut: 10000 });
        try { await writeProgress({ manifestPrompted: -1 }); } catch { /* 失败后同楼可重试 */ }
        return null;
    }
}

async function scanAndPromptManifest({ ignoreWatermark = false, includeUser = false } = {}) {
    if (!state.active || state.busy || !state.stepId) return null;
    const c = ctx();
    if (!Array.isArray(c?.chat)) return null;
    const from = ignoreWatermark ? 0 : manifestWatermark() + 1;
    const scanChat = ignoreWatermark ? c.chat : c.chat.slice(0, state.lastHandledMessage + 1);
    const hit = findLatestManifestInChat(scanChat, from, { includeUser });
    if (!hit) return null;
    state.busy = true;
    try {
        const result = await promptManifestChoice(hit.manifest, state.stepId, hit.index);
        return result ? 'built' : state.lastError ? 'failed' : 'declined';
    } finally {
        state.busy = false;
        emitState();
        if (capturePending && state.active) scheduleCapture();
    }
}

export async function composeFromChat() {
    if (!state.active) return 'Phiên viết thẻ chưa bật: hãy bắt đầu phiên trước (/ruby cw action=start), hoặc bảo Ruby xuất lại danh sách <ruby合成> (danh sách)';
    // 手动合成接受任意楼层的清单：AI 楼层（Ruby 输出）与用户楼层（创作者手动粘贴测试）均可
    const res = await scanAndPromptManifest({ ignoreWatermark: true, includeUser: true });
    if (!res) return 'Không tìm thấy danh sách <ruby合成> dùng được trong cuộc trò chuyện (cần JSON hợp lệ, đầy đủ trong khối ```json — chú ý dấu phẩy và dấu ngoặc kép)';
    if (res === 'failed') return `Hợp thành thất bại: ${state.lastError}`;
    return res === 'built' ? `Hợp thành xong: ${state.lastAction}` : 'Đã hiện hộp xác nhận, người viết chọn sửa thêm';
}

// ---------- 消息监听 ----------

async function handleGenerationEnded() {
    if (isAgentMode()) return;
    if (!state.active) return;
    if (state.busy) { capturePending = true; return; }
    const c = ctx();
    const chat = c?.chat;
    if (!Array.isArray(chat)) return;
    const guard = sessionGuard();
    state.busy = true;
    try {
        for (let index = Math.max(state.lastHandledMessage + 1, 0); index < chat.length && state.active; index++) {
            guard();
            state.lastError = null;
            const message = chat[index];
            if (message?.is_user !== false || message.is_system || message.extra?.ruby_agent || !String(message.mes || '').trim()) continue;
            const text = String(message.mes);
            let receipt = capturedRecords.get(message);
            if (!receipt || receipt.text !== text) {
                const previous = receipt;
                receipt = { text, stepId: previous?.stepId || state.stepId, records: extractRecords(text), completed: new Set() };
                const reused = new Set();
                for (let i = 0; i < receipt.records.length; i++) {
                    const record = receipt.records[i];
                    const oldIndex = previous?.records.findIndex((old, j) => !reused.has(j) && old.action === record.action && old.yaml === record.yaml && (!record.num || old.num === record.num)) ?? -1;
                    const old = previous?.records[oldIndex >= 0 ? oldIndex : i];
                    if (oldIndex >= 0) reused.add(oldIndex);
                    if (!record.num && old?.action === record.action && (oldIndex >= 0 || !previous.completed.has(i))) record.num = old.num;
                    if (oldIndex >= 0 && previous.completed.has(oldIndex)) receipt.completed.add(i);
                }
                capturedRecords.set(message, receipt);
            }
            const stepId = receipt.stepId;
            const records = receipt.records;
            const attempts = text.match(/<ruby(?:新条目|更新条目)[^>]*>\s*(?:`{3,}|~{3,})/gi)?.length || 0;
            if (attempts !== records.length) throw new Error('Thẻ bản ghi hoặc khối YAML không đầy đủ. Hãy dùng cặp thẻ mục ruby đóng mở đủ và khối yaml/yml rồi thử lại');
            const limit = stepId === 'Step7' ? 1 : 3;
            if (records.length > limit) throw new Error(`${stepId} chỉ ghi tối đa ${limit} bản ghi mỗi tầng, tầng này có ${records.length}; hãy tách ra rồi thử lại. Tầng này chưa được xử lý`);
            const parsedManifest = extractManifest(text);
            if (!parsedManifest && /<ruby合成\s*>\s*(?:`{3,}|~{3,})/i.test(text)) throw new Error('JSON, khối bao hoặc thẻ đóng ruby合成 của danh sách hợp thành không đầy đủ, hãy sửa rồi thử lại');
            const manifest = index > manifestWatermark() ? parsedManifest : null;
            const switchMark = manifest ? null : extractSwitch(text);
            const results = [];
            for (let i = 0; i < records.length; i++) {
                if (receipt.completed.has(i)) continue;
                const r = await writeRecord(records[i], stepId, guard);
                guard();
                if (r) { receipt.completed.add(i); results.push(r); }
            }
            if (results.length) {
                state.lastAction = `${stepId} đã nhập kho ${results.length} bản ghi`;
                await writeProgress({ stepId, stepName: getStep(stepId)?.name || '' });
                guard();
                for (const r of results) window.dispatchEvent(new CustomEvent('ruby:cardwriter-draft', { detail: { stepId, key: r.key, action: r.action } }));
            } else if (!switchMark && !manifest) {
                state.lastAction = `Đã nhận phản hồi (${stepId} không có thẻ bản ghi mới, coi như thảo luận)`;
            }
            if (manifest) {
                await promptManifestChoice(manifest, stepId, index);
                guard();
                if (state.active) state.lastHandledMessage = index;
                if (state.lastError) continue;
            } else if (switchMark) {
                const target = switchMark.target || nextStepOf(stepId);
                if (getStep(target)?.manualOnly || !getStep(target)) {
                    state.lastAction = `${stepId} mục tiêu chuyển không hợp lệ (bước đặc biệt chỉ vào bằng tay): ${target || 'quy trình chính đã kết thúc'}`;
                    notify('warning', state.lastAction);
                } else {
                    await applyStepSwitch(target);
                    guard();
                }
            }
            if (state.active) state.lastHandledMessage = index;
            state.lastError = null;
        }
    } catch (e) {
        if (guard.isCurrent()) {
            state.lastError = e.message;
            warn(`[cardwriter] handleGenerationEnded failed: ${e.message}`);
            notify('error', `RUBY viết thẻ: xử lý bản ghi thất bại (${e.message})`);
        }
    } finally {
        state.busy = false;
        emitState();
        if (capturePending && state.active) scheduleCapture();
    }
}

function scheduleCapture() {
    capturePending = true;
    if (captureTimer !== null) return;
    captureTimer = setTimeout(() => {
        captureTimer = null;
        capturePending = false;
        return handleGenerationEnded().catch((e) => warn(`[cardwriter] ${e.message}`));
    }, 800);
}

// ---------- 初始化 ----------

export function initCardWriter() {
    if (initialized) return;

    const c = ctx();
    if (!c?.eventSource || !c?.eventTypes) {
        warn('[cardwriter] event system unavailable');
        return;
    }
    initialized = true;

    c.eventSource.on(c.eventTypes.CHAT_CHANGED, () => {
            cancelBuildConfirm?.();
            if (captureTimer !== null) clearTimeout(captureTimer);
            captureTimer = null;
            capturePending = false;
            state.active = false;
            state.stepId = null;
            state.lastStepId = null;
            state.lastHandledMessage = -1;
            state.lastError = null;
            state.draftCount = 0;
            const progress = readProgress();
            if (progress?.stepId && getStep(progress.stepId)) {
                state.active = true;
                state.stepId = progress.stepId;
                state.lastStepId = progress.stepId;
                // 游标跳到当前聊天末尾：重载/切聊天不重放历史楼层（合成清单仍按水位补扫）
                const cur = ctx();
                state.lastHandledMessage = Array.isArray(cur?.chat) ? cur.chat.length - 1 : -1;
                state.lastAction = `Khôi phục từ tiến độ trò chuyện (${progress.stepId})`;
                notify('info', `RUBY viết thẻ: phát hiện tiến độ viết thẻ của cuộc trò chuyện này (${progress.stepId}), đã khôi phục`);
            }
            emitState();
            if (state.active) scanAndPromptManifest().catch(() => { });
    });

    for (const name of ['GENERATION_ENDED', 'MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED']) {
        if (c.eventTypes[name]) c.eventSource.on(c.eventTypes[name], scheduleCapture);
    }
    for (const name of ['MESSAGE_UPDATED', 'MESSAGE_SWIPED']) {
        if (c.eventTypes[name]) c.eventSource.on(c.eventTypes[name], (messageId) => {
            const chat = ctx()?.chat;
            const index = Number(messageId);
            const receipt = capturedRecords.get(chat?.[index]);
            if (index === chat?.length - 1 && receipt && !receipt.completed.size && !extractSwitch(receipt.text) && !extractManifest(receipt.text)) {
                state.lastHandledMessage = Math.min(state.lastHandledMessage, index - 1);
            }
            scheduleCapture();
        });
    }
    if (c.eventTypes.MESSAGE_DELETED) c.eventSource.on(c.eventTypes.MESSAGE_DELETED, () => {
        state.lastHandledMessage = Math.min(state.lastHandledMessage, (ctx()?.chat?.length || 0) - 1);
    });

    log('[cardwriter] v2 record engine initialized, listening to generation events');
}

export function openDraftBook() {
    try {
        $('#WIDrawerIcon')?.trigger?.('click');
        const sel = $('#world_editor_select');
        if (sel?.length) {
            const opt = sel.find('option').toArray().find((o) => o.textContent === DRAFT_BOOK);
            if (opt) {
                sel.val(opt.value).trigger('change');
                return true;
            }
            warn('[cardwriter] draft book not found in world list (is a chat open?)');
            return false;
        }
        warn('[cardwriter] world editor select not found');
        return false;
    } catch (e) {
        warn(`[cardwriter] open draft book failed: ${e.message}`);
        return false;
    }
}
