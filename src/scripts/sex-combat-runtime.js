import { ctx, warn } from '../env.js';
import { isAgentMode } from '../agent-mode.js';
import { resolveConfig } from '../config.js';
import { readVerifiedEntries, writeVerifiedEntry } from '../worldbook.js';
import { extractSexCombatBlocks, isSexCombatRegexMetadataReady, normalizeSexCombatConfig, parseSexCombatScene, syncSexCombatMarkers } from './sex-combat.js';
import { renderSexCombatContent } from './sex-combat-view.js';

const PREFIX = 'RUBY_UniversalSexCombat_';
const KEYS = { state: PREFIX + '当局', exp: PREFIX + '经验总档', level: PREFIX + '等级_', judgment: PREFIX + '默认判断', report: PREFIX + '战况', protocol: PREFIX + 'report协议', guidance: PREFIX + '扮演约束', open: PREFIX + '开局', stage: PREFIX + '阶段状态', end: PREFIX + '收场_' };
const ENDINGS = ['user高潮', '女方反应指南', '对手高潮', '疲软收场', 'user胜利终局', '不应期指南'];
const PLACEMENTS = new Map([
    [KEYS.judgment, { position: 4, depth: 0, order: 991 }],
    [KEYS.report, { position: 4, depth: 1, order: 899 }],
    [KEYS.protocol, { position: 4, depth: 0, order: 990 }],
    [KEYS.guidance, { position: 4, depth: 0, order: 989 }],
    [KEYS.open, { position: 4, depth: 1, order: 900 }],
    [KEYS.stage, { position: 4, depth: 1, order: 898 }],
    ...ENDINGS.map((name, i) => [KEYS.end + name, { position: 4, depth: 1, order: [894, 890, 895, 893, 892, 891][i] }]),
]);
export const SEX_COMBAT_LEVELS = [
    { name: 'Lần đầu', floor: 0, min: 0, charge: 5 },
    { name: 'Tập sự', floor: 10, min: 12, charge: 4 },
    { name: 'Có kinh nghiệm', floor: 25, min: 25, charge: 3 },
    { name: 'Lão luyện', floor: 50, min: 37, charge: 2 },
    { name: 'Mị ma', floor: 100, min: 50, charge: 1 },
];
const levelIndex = (count) => SEX_COMBAT_LEVELS.reduce((index, level, i) => count >= level.floor ? i : index, 0);
const stageOf = (ex) => Math.max(1, Math.min(5, 1 + Math.floor(ex / 20)));
const nameKey = (name) => String(name || '').normalize('NFKC').trim().replace(/^(['"])([\s\S]*)\1$/, '$2').replace(/[\s（）()·・.。－-]/g, '').toLocaleLowerCase();
const nameEq = (a, b) => nameKey(a) === nameKey(b);
const isPlayerName = (name, aliases = []) => ['user', '{{user}}', ...aliases].some((alias) => nameKey(alias) && nameEq(name, alias));
const esc = (text) => String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clone = (value) => JSON.parse(JSON.stringify(value));

/** ST 的 emitter 会 await 监听器、Generate 又 await emit；emit 内的等待加上限，
 *  超时后不再等（队列任务仍在后台继续，结算与存档不丢），绝不中止宿主生成。 */
const EMIT_TIMEOUT_MS = 10000;
function withTimeout(task, ms, label) {
    let timer;
    const bounded = new Promise((resolve) => {
        timer = setTimeout(() => {
            warn(`script runtime: ${label} quá ${ms}ms, không chờ nữa (không chặn việc gửi, vẫn chạy tiếp ở nền)`);
            Promise.resolve(task).catch((e) => warn(`script runtime: ${label} chạy nền thất bại (không ảnh hưởng SillyTavern):`, e?.message || e));
            resolve(null);
        }, ms);
    });
    return Promise.race([Promise.resolve(task).finally(() => clearTimeout(timer)), bounded]);
}

/** Same bounded YAML action grammar as the repaired county implementation. */
export function parseSexCombatReport(text, tag = 'report', playerNames = []) {
    for (const block of extractSexCombatBlocks(String(text || ''), tag).reverse()) {
        const report = parseReportBody(block.content, playerNames);
        if (report) return report;
    }
    return null;
}

function parseReportBody(body, playerNames) {
    const out = Object.create(null);
    let current, seen;
    let actions = 0;
    for (const raw of body.split(/\r?\n/)) {
        if (!raw.trim() || /^\s*#/.test(raw)) continue;
        const indent = raw.length - raw.trimStart().length;
        const pair = raw.trim().match(/^([^:：]+)[:：]\s*(.*)$/);
        if (!pair) return null;
        if (indent === 0) {
            current = pair[1].trim();
            if (isPlayerName(current, playerNames)) current = 'user';
            if (pair[2].trim() || Object.keys(out).some((name) => nameEq(name, current))) return null;
            out[current] = { 单向: 0, 双向: 0, targets: [] };
            seen = new Set();
        } else {
            if (!current || indent < 2 || !/^\d+$/.test(pair[2])) return null;
            const action = pair[1].normalize('NFC').trim()
                .replace(/^(một|hai)[ _]chiều/i, (label) => /^m/i.test(label) ? '单向' : '双向')
                .match(/^(单向|双向)(?:\s*->\s*(.+))?$/);
            if (!action) return null;
            actions++;
            const target = isPlayerName(action[2], playerNames) ? 'user' : action[2]?.trim();
            const key = action[1] + ':' + nameKey(target);
            if (seen.has(key)) return null;
            seen.add(key);
            const count = Math.min(Number(pair[2]), action[1] === '单向' ? 3 : 2);
            if (target) out[current].targets.push({ kind: action[1], name: target, count });
            else out[current][action[1]] = count;
        }
    }
    return actions && Object.keys(out).length ? out : null;
}

/** Dependency injection keeps the real host lifecycle testable without iframe/UI. */
export function createScriptRuntime(dependencies = {}) {
    const getContext = dependencies.getContext || ctx;
    const getConfig = dependencies.getConfig || resolveConfig;
    const read = dependencies.read || readVerifiedEntries;
    const write = dependencies.write || writeVerifiedEntry;
    const host = dependencies.host || globalThis.window;
    const random = dependencies.random || Math.random;
    const sessions = new Map();
    let queue = Promise.resolve(), initialized = false, timer, activeSession;
    const bindings = [];
    const subscribedEvents = new Set();
    const enqueue = (fn) => { const task = queue.then(fn); queue = task.catch(() => {}); return task; };
    const die = (faces) => 1 + Math.floor(random() * faces);
    const dice = (count, faces) => { let total = 0; for (let i = 0; i < count; i++) total += die(faces); return total; };
    function playerNames() {
        const c = getContext(), names = [c?.name1];
        try { names.push(c?.substituteParams?.('{{user}}')); } catch { /* name1 remains available if macro expansion fails. */ }
        return names.filter((name) => typeof name === 'string' && name.trim());
    }
    function identity(c) { return c?.chatId == null || c.chatId === '' ? null : JSON.stringify([c.characterId, c.groupId, String(c.chatId)]); }
    function reportError(error) { (dependencies.onError || warn)('script runtime:', error?.message || String(error)); }
    function configForCard() {
        const result = getConfig();
        const raw = result?.data?.cardScripts?.['sex-combat'];
        return { exists: result?.layer === 'character' && raw != null, config: normalizeSexCombatConfig(raw) };
    }
    function hasInstalledRegex(c, config) {
        const character = c?.characters?.[c.characterId];
        const scripts = character?.data?.extensions?.regex_scripts;
        if (!character?.avatar || !Array.isArray(scripts) || !isSexCombatRegexMetadataReady(character, c.extensionSettings, config)) return false;
        const escapedMarker = String(config.marker).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = `/<\\/${escapedMarker}\\s*>/gi`;
        const prompt = scripts.find((entry) => entry?.id === 'ruby-sex-combat-v1');
        const render = scripts.find((entry) => entry?.id === 'ruby-sex-combat-render-v1');
        return prompt?.scriptName === 'RUBY 性斗标记（prompt 剥除）'
            && prompt.findRegex === pattern && prompt.replaceString === ''
            && prompt.markdownOnly === false && prompt.promptOnly === true
            && JSON.stringify(prompt.placement) === '[2]'
            && render?.id === 'ruby-sex-combat-render-v1'
            && render.findRegex === pattern && render.markdownOnly === true
            && render.promptOnly === false
            && typeof render.replaceString === 'string'
            && render.replaceString.startsWith('```html\n<!doctype html>')
            && render.replaceString.includes('data-ruby-sex-combat="true"')
            && render.replaceString.includes('sc-board')
            && render.replaceString.includes('sc-pairs')
            && render.replaceString.includes('sc-gauges')
            && render.replaceString.includes('sc-fatigue')
            && render.replaceString.includes('ruby-sex-combat-view-request')
            && render.replaceString.includes('</html>\n```')
            && JSON.stringify(render.placement) === '[2]';
    }
    function canRun(c, card = configForCard()) {
        return Boolean(c && card.exists && hasInstalledRegex(c, card.config));
    }
    function sessionFor(c) {
        const key = identity(c);
        if (!key) return null;
        let session = sessions.get(key);
        if (!session || session.origin.chatMetadata !== c.chatMetadata) {
            session = makeSession(c, key);
            sessions.set(key, session);
        }
        activeSession = session;
        return session;
    }
    function makeSession(origin, key) {
        const s = { origin, state: null, levels: Object.create(null), ready: false, dirty: false, known: new Set(), published: new Map(), receipts: {}, lockedThrough: -1, scan: 0, config: null, error: '', generating: false, epoch: 0 };
        const guard = () => {
            const current = getContext();
            if (identity(current) !== key || current.chatMetadata !== origin.chatMetadata || current.characterId !== origin.characterId || current.groupId !== origin.groupId) throw new Error('chat or character changed');
        };
        const io = { origin, guard };
        async function records(exactKey, all = false) {
            guard();
            const found = await read('chat', exactKey, { all, primaryOnly: !all }, io);
            guard();
            if (!Array.isArray(found)) throw new Error('invalid worldbook read');
            return all ? found : found.filter((record) => record.keys?.[0] === exactKey);
        }
        async function put(entryKey, content, placement = {}, constant = false) {
            guard();
            const result = await write('chat', { key: entryKey, content, constant, disable: !constant, position: 1, depth: 1, order: 100, ...placement, primaryOnly: true, syncPlacement: true, normalizeActivation: true }, io);
            guard();
            if (!result || !Number.isInteger(result.uid) || !result.book) throw new Error('worldbook write failed: ' + entryKey);
            if (PLACEMENTS.has(entryKey) || entryKey.startsWith(KEYS.end + '对手高潮_')) s.known.add(entryKey);
        }
        function count(name) {
            if (Object.hasOwn(s.levels, name)) return s.levels[name];
            const configured = s.config.characters.find((entry) => nameEq(entry.name, name));
            return configured?.experience ?? (name === 'user' ? 0 : s.config.defaultExperience);
        }
        async function hydrate(names) {
            for (const name of new Set(['user', ...names])) {
                if (Object.hasOwn(s.levels, name)) continue;
                const [record] = await records(KEYS.level + name);
                const match = record?.content?.match(/(?:经验|次数)[:：]\s*(\d+)/);
                s.levels[name] = match ? Math.min(100, Number(match[1])) : count(name);
            }
        }
        async function restore() {
            const all = await records(PREFIX, true);
            for (const record of all) {
                const primary = record.keys?.[0];
                if (PLACEMENTS.has(primary) || primary?.startsWith(KEYS.end + '对手高潮_')) s.known.add(primary);
            }
            const [exp] = await records(KEYS.exp);
            for (const line of String(exp?.content || '').split(/\r?\n/)) {
                const match = line.trim().match(/^([^:：]+)[:：]\s*(\d+)\s*$/);
                if (match) s.levels[match[1].trim()] = Math.min(100, Number(match[2]));
            }
            const [record] = await records(KEYS.state);
            let saved;
            try { saved = record?.content?.trim() ? JSON.parse(record.content) : null; } catch { /* XP snapshot remains recoverable. */ }
            if (saved?.version === 2 || saved?.version === 3) {
                const st = saved.state;
                if (!st || (st.user && Array.isArray(st.opps) && st.opps.length <= 6 && Number.isFinite(st.p))) {
                    s.state = st;
                    for (const [name, value] of Object.entries(saved.levels || {})) if (Number.isFinite(value) && value >= 0) s.levels[name] = Math.min(100, Math.floor(value));
                    s.lockedThrough = saved.lockedThrough ?? st?.lastSettledFloor ?? -1;
                    s.receipts = saved.receipts || {};
                    s.scan = saved.scan ?? Math.max(0, st?.scanFloor ?? st?.startFloor ?? 0);
                }
            } else if (saved?.user && Array.isArray(saved.opps) && Number.isFinite(saved.p) && !saved.cleared) {
                s.state = saved;
                if (saved.ended) saved.xpApplied = true;
                s.lockedThrough = saved.lastSettledFloor ?? -1;
                s.scan = saved.scanFloor ?? saved.startFloor ?? 0;
            }
            if (s.state) {
                s.state.nsfwhFloors ??= Object.keys(s.state.participation || {}).map(Number);
                for (const opponent of s.state.opps) opponent.p ??= s.state.p;
            }
            s.ready = true;
            s.dirty = Boolean(s.state || s.known.size);
        }
        function rollP(user, opponent) {
            const low = SEX_COMBAT_LEVELS[user].min, high = 100 - SEX_COMBAT_LEVELS[opponent].min;
            return high <= low ? low : Math.round(low + (high - low) * ((die(100) + die(100)) / 2) / 100);
        }
        function begin(floor, names) {
            const userLevel = levelIndex(count('user'));
            const strongest = Math.max(0, ...names.map((name) => levelIndex(count(name))));
            const p = rollP(userLevel, strongest);
            s.state = { active: true, battleId: key + ':' + floor, startFloor: floor, lastSettledFloor: floor - 1, scanFloor: floor, round: 0, p, nsfwhFloors: [], user: { pos: 0, ex: 0, lv: userLevel }, opps: names.map((name) => { const lv = levelIndex(count(name)); return { name, lv, p: names.length === 1 ? p : rollP(userLevel, lv), pos: 100, ex: 0, exited: false, present: true }; }), ended: null };
        }
        function rollHit(actor, defender) {
            const raw = die(100), stage = stageOf(actor.ex);
            const total = raw + 40 + actor.lv * 10 + (stageOf(defender.ex) >= 3 ? 15 : 0) + (stage === 3 ? 10 : stage >= 4 ? -10 : 0);
            return raw >= 96 ? 'Tuyệt chiêu' : total < 50 ? 'Trượt nặng' : total < 100 ? 'Trượt một phần' : 'Thành công';
        }
        function netPush(actor, defender, verdict, single, actorStage, defenderStage) {
            let n = actor.lv + 1 + (single ? Number(actorStage >= 2) + Number(actorStage >= 4) + Number(actorStage >= 5) : 0);
            if (verdict === 'Trượt một phần') n = Math.ceil(n / 2);
            return Math.max(0, dice(n, 6) - dice(defender.lv + 1 + Number(defenderStage >= 4), 4)) + (verdict === 'Tuyệt chiêu' ? 10 : 0);
        }
        function d1(name) { return '<情潮指南 类型="不应期" 角色="' + name + '">\nChỉ dẫn diễn: ' + name + ' đã vào giai đoạn trơ — trạng thái sinh lý: độ nhạy giảm mạnh, kích thích tình dục không còn gây phản ứng, thậm chí thấy khó chịu; thể lực và độ trơn ướt cùng rút xuống.\nNên viết: sự thật cơ thể trong giai đoạn trơ, cảm xúc trong dư vị, quá trình dần trở lại bình thường.\nKhông viết: mọi phản ứng do kích thích tình dục gây ra — cương lại, ướt lại hay lên đỉnh lần nữa trong giai đoạn trơ đều không hợp lệ.\n</情潮指南>'; }
        function bOpp(name) { return '<情潮收场 类型="对手高潮" 角色="' + name + '">\nChỉ dẫn viết: ' + name + ' đã lên đỉnh và vào giai đoạn trơ — viết trạng thái và dư vị sau khi lên đỉnh, biểu hiện cụ thể do tính cách và thiết lập quyết định. Cấm viết người này tiếp tục bất kỳ hành vi tình dục chủ động nào; từ đây chỉ viết phản ứng dư vị.\n</情潮收场>'; }
        function finish(type) {
            const st = s.state;
            if (!st?.active) return;
            st.active = false;
            st.ended = { type, names: type === 'opp' ? st.opps.map((o) => o.name) : [] };
            st.endedFloor = st.lastSettledFloor;
            if (!st.xpApplied) {
                for (const name of new Set(['user', ...st.opps.map((o) => o.name)])) s.levels[name] = Math.min(100, count(name) + st.nsfwhFloors.length);
                st.xpApplied = true;
            }
            st.endEntries = [];
            const add = (suffix, text) => st.endEntries.push({ key: KEYS.end + suffix, text });
            const rivals = st.opps.filter((o) => !o.exited && o.present !== false).map((o) => o.name).join(', ') || 'đối phương';
            if (type === 'opp') add('对手高潮', st.opps.map((o) => bOpp(o.name)).join('\n'));
            if (type === 'user') {
                add('user高潮', '<情潮收场 类型="user高潮" 角色="user">\nChỉ dẫn viết: user đã lên đỉnh và vào giai đoạn trơ — viết trạng thái giai đoạn trơ của user, cấm viết thêm bất kỳ tiếp xúc bộ phận sinh dục hay việc tiếp tục quan hệ.\n' + rivals + ' vẫn còn sức, chọn một phản ứng hợp tính cách và thiết lập: giả vờ lên đỉnh để trêu / buông lời giễu / ôm an ủi / ngoài miệng cho qua / phản ứng thong dong khác hợp thiết lập.\n</情潮收场>');
                add('女方反应指南', '<情潮指南 类型="user高潮后反应" 角色="' + rivals + '">\nChỉ dẫn diễn: user đã lên đỉnh và vào giai đoạn trơ — ' + rivals + ' vẫn chưa tới đỉnh, cơ thể còn lơ lửng giữa chừng, nhưng phải lo cho người trước mặt đã.\nPhản ứng do tính cách và thiết lập quyết định, trộn vài kiểu cũng được: có thể là giả vờ lên đỉnh, rên theo và làm như mình cũng tới, nhưng phải để lộ sơ hở — nhịp không khớp, ánh mắt tỉnh táo, về sau tự vạch ra hoặc bị nhận ra; có thể là giễu cợt, từ trên nhìn xuống mà chỉ ra sự nhanh và ít, lời có gai mà vẫn cười; có thể là hụt hẫng, không giấu cảm giác chưa thoả, cũng lười diễn thêm; có thể là an ủi, ôm và nói không sao, chuyện này bình thường, lời mềm nhiều hơn trêu; cũng có thể chỉ là chăm sóc, dọn dẹp, đưa nước, lau mồ hôi, ít nói.\nLời giục không nằm ở sau cuộc — nó xảy ra trong vài giây cuối khi user còn đang động: sao dừng rồi, khó chịu quá, động đi. Đến khi user thật sự ra rồi mới tiếp câu kiểu "À, anh ra rồi à, cũng dễ chịu đấy", hoặc "Ơ? Sao anh ra rồi" — đủ hay chưa đủ, tất cả nằm trong khoảnh khắc nối lời đó.\nHãy dựa vào thiết lập nhân vật để chọn trước một hoặc vài kiểu dễ xảy ra nhất lúc này rồi mới viết; đừng diễn chia đều.\n</情潮指南>');
            }
            if (type === 'flaccid') add('疲软收场', '<情潮收场 类型="疲软收场">\nChỉ dẫn viết: cả hai bên đều vào giai đoạn trơ — hết cương, âm đạo giảm tiết dịch, về sinh lý không thể tiếp tục quan hệ. Viết trạng thái giai đoạn trơ của cả hai và cách cuộc này khép lại (dừng, nghỉ, dọn dẹp). Không ai lên đỉnh. Cấm viết tiếp tục quan hệ.\n</情潮收场>');
            if (type === 'userWin') add('user胜利终局', '<情潮收场 类型="user胜利终局">\nChỉ dẫn viết: mọi đối phương có mặt đã lên đỉnh và vào giai đoạn trơ — viết trạng thái và sự thong dong của user. Từ đây user tự quyết theo tính cách cách đối xử với những người đang trong giai đoạn trơ; các đối phương chỉ viết phản ứng dư vị, không có hành động chủ động.\n</情潮收场>');
            add('不应期指南', [...(type === 'opp' ? [] : ['user']), ...st.opps.map((o) => o.name)].map(d1).join('\n'));
        }
        function settle(rep, floor) {
            const st = s.state, user = st.user;
            if (!st.active || !rep || floor <= st.lastSettledFloor) return;
            const roster = [{ name: 'user', actor: user }, ...st.opps.filter((o) => !o.exited && o.present !== false).map((o) => ({ name: o.name, actor: o }))];
            const actionFor = (name) => rep[Object.keys(rep).find((other) => nameEq(name, other))];
            if (!roster.some(({ name }) => { const a = actionFor(name); return a && (a.单向 + a.双向 > 0 || a.targets.some((t) => t.count > 0)); })) return;
            st.round++;
            st.lastSettledFloor = floor;
            const distance = (actor) => actor === user ? st.p - actor.pos : actor.pos - actor.p;
            const charged = new Set(), fallen = [], results = [];
            let userClimax = distance(user) <= 0;
            const push = (actor, amount) => { actor.pos = actor === user ? Math.min(st.p, actor.pos + amount) : Math.max(actor.p, actor.pos - amount); };
            const gain = (actor, base, verdict) => { const amount = base + (distance(actor) <= 15 ? 3 : 0); actor.ex = Math.min(100, actor.ex + (verdict === 'Trượt một phần' ? Math.ceil(amount / 2) : amount)); charged.add(actor); };
            for (const { name, actor } of roster) {
                const action = actionFor(name);
                if (!action || actor.exited) continue;
                for (const kind of ['单向', '双向']) {
                    let remaining = kind === '单向' ? 3 : 2;
                    const choices = action.targets.filter((t) => t.kind === kind);
                    if (action[kind]) choices.push({ count: action[kind] });
                    for (const choice of choices) {
                        const n = Math.min(remaining, choice.count); remaining -= n;
                        const target = choice.name ? roster.find((r) => r.actor !== actor && !r.actor.exited && nameEq(r.name, choice.name)) : actor === user ? roster.find((r) => r.actor !== user && !r.actor.exited) : roster.find((r) => r.actor === user);
                        if (!target) continue;
                        const defender = target.actor;
                        for (let i = 0; i < n; i++) {
                            if (actor.exited || defender.exited || userClimax) break;
                            const aStage = stageOf(actor.ex), dStage = stageOf(defender.ex), single = kind === '单向';
                            const peer = actor !== user && defender !== user;
                            const verdict = peer ? 'Thành công' : rollHit(actor, defender);
                            results.push(`${name} → ${target.name} ${kind}: ${peer ? 'đã kết toán' : verdict}`);
                            if (verdict === 'Trượt nặng') continue;
                            push(defender, netPush(actor, defender, verdict, single, aStage, dStage));
                            if (single) gain(defender, SEX_COMBAT_LEVELS[defender.lv].charge + die(4), verdict);
                            else {
                                push(actor, netPush(defender, actor, verdict, false, dStage, aStage));
                                gain(defender, 2, verdict); gain(actor, 2, verdict);
                            }
                            for (const participant of [actor, defender]) if (participant !== user && distance(participant) === 0) { participant.exited = true; fallen.push(participant.name); }
                            if (distance(user) === 0) userClimax = true;
                        }
                    }
                }
            }
            for (const { actor } of roster) if (!actor.exited && !charged.has(actor) && actor.ex < 80) actor.ex = Math.max(0, actor.ex - 2);
            st.results = results;
            if (userClimax) finish('user');
            else if (st.opps.every((o) => o.exited)) finish(st.opps.length === 1 ? 'opp' : 'userWin');
            else if (st.round >= 10) finish('flaccid');
            else if (fallen.length) {
                const previous = new Map((st.endEntries || []).map((e) => [e.key, e.text]));
                st.endEntries = [{ key: KEYS.end + '对手高潮', text: fallen.map(bOpp).join('\n') }, { key: KEYS.end + '不应期指南', text: fallen.map(d1).join('\n') }].map((e) => ({ ...e, text: [previous.get(e.key), e.text].filter(Boolean).join('\n') }));
            }
        }
        function protocol() {
            const { actionTag: tag, trigger, roster } = s.config;
            const active = s.state?.active;
            const names = active ? s.state.opps.filter((o) => !o.exited && o.present !== false).map((o) => o.name) : ['Tên đối phương'];
            const examples = ['user', ...names].flatMap((name) => [name + ':', '  单向: 0', '  双向: 0']);
            return [
                '<report协议>',
                `Khi trường “${trigger.field}” trong <${trigger.tag}> xuất ở lượt này là “${trigger.value}” và có đối phương thật sự tham gia, bắt buộc xuất đúng một khối <${tag}> ở cuối cùng của phản hồi, sau chính văn và khối cảnh; phản hồi đầu tiên bước vào cảnh này cũng phải khai báo. Không phải cảnh khởi động thì không xuất khối này.`,
                active ? 'Danh sách khai báo hiện tại: user, ' + names.join(', ') + '. Cập nhật theo người thật sự có mặt ở lượt này, không thêm người đã rời đi hoặc đã rút.' : `Tên đoạn của đối phương lấy từ tên thật trong “${roster.field}” của <${roster.tag}> ở lượt này; “Tên đối phương” chỉ là chỗ giữ, không được chép nguyên.`,
                'Mẫu định dạng như sau: tên đoạn của user luôn ghi là user, không thay bằng tên người chơi; mỗi người thật sự tham gia có một đoạn riêng, tên khoá cố định là 单向 (một chiều) và 双向 (hai chiều), giữ nguyên hai khoá này, dùng dấu hai chấm nửa chiều rộng và thụt vào hai dấu cách.',
                '<' + tag + '>', examples.join('\n'), '</' + tag + '>',
                'Số 0 trong mẫu nghĩa là không hành động. Điền theo hành động mới thật sự xảy ra trong chính văn của tầng này: 单向 0-3, 双向 0-2, bắt buộc là số nguyên; người không hành động điền 0 cả hai mục. Mọi người đều không hành động cũng phải giữ khai báo toàn số 0, cấm bỏ qua, cấm ghi “không hành động” hoặc để khối trống.',
                '单向 là hành động chỉ tác động lên đối phương; 双向 là tương tác mà cả hai cùng chịu tác động. Một lần tương tác hai chiều chỉ do bên chủ động khai một lần, không tính lặp ở đoạn của cả hai.',
                'Khi có nhiều người, có thể dùng “单向 -> tên nhân vật: 1” hoặc “双向 -> tên nhân vật: 1” để chỉ định mục tiêu hợp lệ hiện tại. Số lần cùng loại cộng trên mọi mục tiêu, 单向 tối đa 3, 双向 tối đa 2; không chỉ định mục tiêu thì user tác động lên đối phương đầu tiên còn hành động được, nhân vật khác tác động lên user.',
                'Chỉ khai hành động thật trong chính văn của tầng này, không tính ý định, hồi tưởng, động tác lượt trước hay ví dụ; không được viết thêm hành động không có trong chính văn chỉ để điền bảng. Trong report không viết mô tả động tác, điểm xúc xắc, công thức hay kết quả số; kết quả do script kết toán.',
                'Tự kiểm trước khi gửi: khi đủ điều kiện khởi động thì có đúng một khối khai báo, thẻ đóng đủ, tên đoạn hợp lệ, đủ hai mục số lần và nằm trong phạm vi. Không bọc khai báo thật bằng khối mã Markdown.',
                '</report协议>',
            ].join('\n');
        }
        function guidanceText() {
            return [
                '<情潮扮演约束>',
                'Tình hình, trạng thái, kết cục và chỉ dẫn tình triều (情潮) cung cấp ở lượt này là sự thật đã kết toán, có hiệu lực, và là chỉ dẫn diễn bắt buộc, không phải gợi ý tuỳ chọn. Chính văn phải nhất quán với chúng.',
                'Ưu tiên trước hết là ràng buộc kết cục và giai đoạn trơ đang có hiệu lực, kế đến là tình hình đã kết toán, sau cùng là chỉ dẫn của giai đoạn hưng phấn hiện tại; ý định người chơi, kỳ vọng cốt truyện cũ hay khai báo cũ không được ghi đè các sự thật này. Tính cách nhân vật quyết định cách thể hiện sự thật, không đổi được trạng thái sinh lý và kết quả kết toán đã xác nhận.',
                'Đã xác nhận trượt thì viết tiếp theo sự thật đã trượt; ai gần đỉnh hơn, ai đã kết thúc, ai còn sức, đều viết theo thông báo hiện tại. Không được sửa phán định, đảo ngược hay báo khống tiến triển để chiều yêu cầu người chơi hoặc không khí truyện.',
                'Khi hành động mới của tầng này chưa kết toán, chỉ thuật lại hành động và cảm nhận hợp với giai đoạn hiện tại, rồi khai báo ở cuối; không được xác nhận trước kết quả số, tự vượt giai đoạn hưng phấn hay tự phán lên đỉnh.',
                'Khi kết cục và giai đoạn trơ đã xảy ra, phải viết việc dừng lại, dư vị và phản ứng sau đó tương ứng; không được tiếp tục mô tả hành vi tình dục chủ động của người đã kết thúc, hay tự mở lại ván để kéo dài. Trường cảnh phải phản ánh sự thật hiện tại, không dùng lại giá trị khởi động đã hết hạn.',
                'Khi có nhiều người, chỉ dẫn thực hiện riêng theo nhân vật được ghi, không áp việc rút hay giai đoạn trơ của một người lên tất cả. Quy tắc chỉ để ràng buộc cách diễn, không viết mục hệ thống, giao thức report hay cơ chế script thành lời thoại nhân vật.',
                '</情潮扮演约束>',
            ].join('\n');
        }
        function battleText() {
            const st = s.state, distance = Math.max(0, st.p - st.user.pos);
            const rivals = st.opps.filter((o) => !o.exited && o.present !== false).map((o) => { const d = Math.max(0, o.pos - o.p); return o.name + ' còn cách đỉnh ' + d + '; ' + (distance > d ? 'user' : o.name) + ' thong dong hơn'; });
            return '【情潮战况】\nDưới đây là trạng thái thật đã kết toán trước khi tạo chính văn lượt này, bắt buộc viết tiếp dựa trên đó; hành động mới của lượt này không được viết lại trước các kết quả này.\nThanh cao trào: user còn cách đỉnh ' + distance + (rivals.length ? ' | ' + rivals.join(' | ') : '') + (st.results?.length ? '\nPhán định đã kết toán: ' + st.results.join('; ') : '');
        }
        function openText() {
            const st = s.state, names = ['user', ...st.opps.filter((o) => !o.exited && o.present !== false).map((o) => o.name)].join(', ');
            return ['<情潮开局 角色="' + names + '">', 'Chỉ dẫn viết: quan hệ tình dục đã bắt đầu. ' + (st.opps.length === 1 ? 'Cuộc hoà quyện của hai người cũng là cuộc đọ sức hướng tới đỉnh — ai cũng muốn đối phương tới trước, còn mình trụ lâu hơn.' : 'Trong cuộc hoà quyện, user và mỗi đối phương tạo thành một cuộc đọ sức riêng hướng tới đỉnh.'), 'Lời nhập của user chỉ là ý định: user định làm gì, mong điều gì xảy ra — viết ra không có nghĩa là kết quả thật.', 'Tiến triển và kết quả thật của hai bên đều lấy theo con số trong tình hình tình triều — chưa tới mức đó thì là chưa tới, đủ dễ chịu thì là đủ dễ chịu, bị vắt kiệt thì là bị vắt kiệt; viết theo con số, không tô vẽ, không gượng ép lật ngược, không làm lung lay thế thong dong giữa hai bên.', 'Phải thực hiện chỉ dẫn của giai đoạn và kết cục hiện tại, không tự phán ai gần đỉnh hơn, không tự mô tả việc lên đỉnh, không báo khống bất kỳ tiến triển nào.', 'Việc của bạn là không khí và cảm nhận cơ thể: động tác, phản ứng, hơi thở, âm thanh, nhịp điệu — phần da thịt ngoài con số do bạn đắp lên.', 'Cuối mỗi tầng của cảnh khởi động phải khai báo theo giao thức report, không hành động cũng ghi rõ 0, không được bỏ qua.', '</情潮开局>'].join('\n');
        }
        function stageText() {
            return [{ name: 'user', ...s.state.user }, ...s.state.opps.filter((o) => !o.exited && o.present !== false)].map((o) => {
                const stage = stageOf(o.ex);
                const text = stage === 3 ? o.name + ' vào giai đoạn dồn dập. Trạng thái: hành động một chiều tăng lên, động tác dày và sát hơn, nhịp cũng nhanh hơn.' : stage === 4 ? o.name + ' có độ hưng phấn lên tới giai đoạn ④. Trạng thái: chuyển sang chủ động, bắt đầu giành thế dẫn dắt — hành động một chiều nhiều lên rõ rệt, trong hai chiều cũng không chịu lép vế.' : stage === 5 ? o.name + ' vào giai đoạn cháy hết. Trạng thái: hành động một chiều nhiều nhất, giữ mức trần cho tới khi ván này kết thúc.' : o.name + (stage === 2 ? ' hiện ở giai đoạn ấm dần.' : ' hiện ở giai đoạn bình lặng.');
                return '<情潮状态 角色="' + o.name + '" 阶段="' + stage + '" 进度="' + o.ex + '/100">\nPhải diễn theo giai đoạn hiện tại: ' + text + ' Phản ứng cụ thể giữ đúng thiết lập nhân vật, không tự nhảy sang giai đoạn khác hay viết trạng thái giai đoạn thành đã lên đỉnh.\n</情潮状态>';
            }).filter(Boolean).join('\n');
        }
        function judgmentText() {
            const config = s.config, trigger = config.trigger, roster = config.roster;
            const sameBlock = roster.tag.toLowerCase() === trigger.tag.toLowerCase();
            const format = config.rosterFormat === 'json' ? 'mảng chuỗi JSON' : config.rosterFormat === 'loose' ? 'tên nhân vật cách nhau bằng dấu phẩy, chấm phẩy hoặc xuống dòng' : 'danh sách YAML xuống dòng, nên viết mỗi dòng “- tên nhân vật”; cũng chấp nhận bỏ gạch đầu dòng, có thể thêm |trang phục sau tên';
            const example = (value) => {
                const names = ['Nhân vật A', 'Nhân vật B'];
                if (config.rosterFormat === 'json') {
                    const fields = { [trigger.field]: value };
                    if (sameBlock) fields[roster.field] = names;
                    const first = `<${trigger.tag}>\n${JSON.stringify(fields, null, 2)}\n</${trigger.tag}>`;
                    return sameBlock ? first : first + `\n<${roster.tag}>\n${JSON.stringify({ [roster.field]: names }, null, 2)}\n</${roster.tag}>`;
                }
                const rosterLine = config.rosterFormat === 'loose'
                    ? `${roster.field}: Nhân vật A, Nhân vật B`
                    : `${roster.field}:\n- Nhân vật A\n- Nhân vật B`;
                const first = `<${trigger.tag}>\n${trigger.field}: ${value}${sameBlock ? '\n' + rosterLine : ''}\n</${trigger.tag}>`;
                return sameBlock ? first : first + `\n<${roster.tag}>\n${rosterLine}\n</${roster.tag}>`;
            };
            const inactiveValue = trigger.value === 'SFW' ? 'NSFW' : 'SFW';
            return [
                '<场景与角色判断>',
                'Mỗi phản hồi xuất thêm ngoài chính văn một khối <' + trigger.tag + '>, trong đó trường “' + trigger.field + '” ghi loại cảnh hiện tại.',
                'Chỉ khi thật sự có quan hệ tình dục, có tiếp xúc bộ phận sinh dục, trường này mới được ghi là “' + trigger.value + '”; chỉ mập mờ, khoả thân, chuẩn bị hay nghỉ sau cuộc đều chưa đủ, phải ghi SFW hoặc NSFW hay giá trị khác không khởi động.',
                (sameBlock ? 'Trong cùng khối đó, ' : 'Xuất thêm một khối <' + roster.tag + '>, ') + 'dùng trường “' + roster.field + '” liệt kê các nhân vật thật sự có mặt, định dạng là ' + format + '.',
                'Danh sách chỉ ghi đối phương thật sự có mặt, không ghi user, {{user}} hay tên nhân vật của người chơi; người chơi luôn do hệ thống quản lý riêng. Không thêm người trong hồi tưởng, tưởng tượng hoặc chỉ được nhắc tới mà không có mặt.',
                'Xuất đúng theo định dạng đầy đủ dưới đây, thẻ phải đóng mở thành cặp, giữ nguyên tên trường. Không bọc đầu ra thật bằng khối mã Markdown.',
                'Tên trong ví dụ chỉ minh hoạ định dạng; khi xuất thật hãy thay bằng tên thật của nhân vật đang có mặt, đừng chép “Nhân vật A/Nhân vật B”. Ở đây chỉ cần trường cảnh và nhân vật, đừng chép thêm trường địa điểm hay thời gian của thẻ khác.',
                '【Ví dụ đầu ra khi chưa đủ điều kiện khởi động】',
                example(inactiveValue),
                '【Ví dụ đầu ra khi thật sự đủ điều kiện khởi động】',
                example(trigger.value),
                'Mỗi lượt chỉ xuất một nhóm đúng với trạng thái thật hiện tại, cấm xuất cùng lúc cả hai ví dụ; giá trị khởi động phải ghi đúng từng chữ là “' + trigger.value + '”.',
                '</场景与角色判断>',
            ].join('\n');
        }
        async function publish(desired) {
            if (s.config.enabled && s.config.defaultJudgment) desired.set(KEYS.judgment, judgmentText());
            if (s.config.enabled && (s.config.preSceneProtocol || s.state?.active)) desired.set(KEYS.protocol, protocol());
            for (const entryKey of new Set([...s.known, ...desired.keys()])) {
                const text = desired.get(entryKey) || '', placement = PLACEMENTS.get(entryKey) || { position: 4, depth: 1, order: 895 };
                const fingerprint = JSON.stringify([text, placement]);
                if (s.published.get(entryKey) === fingerprint) continue;
                await put(entryKey, text, placement, Boolean(text));
                s.published.set(entryKey, fingerprint);
            }
        }
        function desiredEntries() {
            const desired = new Map();
            if (s.state?.active) { desired.set(KEYS.report, battleText()); desired.set(KEYS.open, openText()); desired.set(KEYS.stage, stageText()); }
            if (s.state && !s.state.endConsumed) for (const entry of s.state.endEntries || []) desired.set(entry.key, entry.text);
            if (s.state?.active || (s.state && !s.state.endConsumed && s.state.endEntries?.length)) desired.set(KEYS.guidance, guidanceText());
            return desired;
        }
        async function persist() {
            await put(KEYS.state, JSON.stringify({ version: 3, state: s.state, levels: s.levels, lockedThrough: s.lockedThrough, receipts: s.receipts, scan: s.scan }));
            await publish(desiredEntries());
            const names = Object.keys(s.levels), exp = names.map((name) => '  ' + name + ': ' + s.levels[name]).join('\n');
            if (names.length && s.savedExp !== exp) {
                await put(KEYS.exp, exp);
                for (const name of names) await put(KEYS.level + name, '等级: ' + SEX_COMBAT_LEVELS[levelIndex(s.levels[name])].name + '\n经验: ' + s.levels[name]);
                s.savedExp = exp;
            }
            s.dirty = false;
        }
        function clear(resetLedger = false) {
            s.state = null; s.scan = 0; s.dirty = true; s.prompt = null; s.signature = null;
            if (resetLedger) { s.receipts = {}; s.lockedThrough = -1; }
        }
        async function tick(config, preparing = false) {
            if (isAgentMode(getContext())) return;
            guard(); s.config = config;
            if (!s.ready) await restore();
            if (!config.enabled) {
                s.scene = null;
                if (s.state) { clear(); await persist(); }
                else await publish(new Map());
                s.signature = null;
                return;
            }
            const aliases = playerNames();
            // Older checkpoints may contain the expanded player name as a second combatant.
            // Repair identities without replaying settled actions or changing genuine opponent stats.
            if (s.state?.opps.some((o) => isPlayerName(o.name, aliases))) {
                s.state.opps = s.state.opps.filter((o) => !isPlayerName(o.name, aliases));
                s.state.results = [];
                s.dirty = true;
                if (!s.state.opps.length) clear();
            }
            if (s.dirty) await persist();
            const c = getContext();
            if (!Array.isArray(c.chat) || (!preparing && (s.generating || (c.streamingProcessor && !c.streamingProcessor.isFinished)))) return;
            let last = c.chat.length - 1;
            while (last >= 0 && (c.chat[last]?.is_user || c.chat[last]?.is_system || c.chat[last]?.extra?.ruby_agent)) last--;
            if (last < 0) { if (s.state || s.lockedThrough >= 0) { clear(true); await persist(); } else await publish(new Map()); return; }
            const sceneFor = (text) => {
                const scene = parseSexCombatScene(text, config);
                const names = scene.characters.filter((name) => !isPlayerName(name, aliases)).slice(0, 6);
                return { ...scene, roster: names, characters: names };
            };
            // Refresh the visible roster even when this floor has already been settled and locked.
            s.scene = sceneFor(c.chat[last].mes);
            const signature = JSON.stringify([last, c.chat[last].swipe_id, c.chat[last].mes, config, aliases]);
            if (s.signature === signature) return;
            if (s.state?.startFloor > last) clear();
            const start = s.state ? Math.min(s.scan, last) : last;
            for (let floor = start; floor <= last; floor++) {
                const message = c.chat[floor];
                if (!message || message.is_user || message.is_system || message.extra?.ruby_agent || floor <= s.lockedThrough) continue;
                const signature = JSON.stringify([floor, message.swipe_id, message.mes]);
                if (signature === s.failedReply) continue;
                const scene = sceneFor(message.mes);
                s.scene = scene;
                if (!scene.active) { if (s.state) clear(); await publish(new Map()); break; }
                const names = scene.characters;
                if (!names.length) { if (s.state) clear(); await publish(new Map()); break; }
                if (s.state?.ended) { if (!s.state.endConsumed) break; s.state = null; }
                if (s.state && !names.some((name) => s.state.opps.some((o) => nameEq(o.name, name)))) s.state = null;
                await hydrate(names);
                if (!s.state) begin(floor, names);
                else {
                    s.state.opps.forEach((o) => { o.present = names.some((name) => nameEq(name, o.name)); });
                    for (const name of names) if (s.state.opps.length < 6 && !s.state.opps.some((o) => nameEq(o.name, name))) { const lv = levelIndex(count(name)); s.state.opps.push({ name, lv, p: rollP(s.state.user.lv, lv), pos: 100, ex: 0, exited: false, present: true }); }
                }
                const st = s.state;
                if (!st.nsfwhFloors.includes(floor)) st.nsfwhFloors.push(floor);
                const rep = parseSexCombatReport(message.mes, config.actionTag, aliases);
                s.dirty = true;
                if (!rep) { s.scan = floor === last ? floor : floor + 1; st.scanFloor = s.scan; continue; }
                settle(rep, floor);
                s.scan = st.lastSettledFloor === floor || floor < last ? floor + 1 : floor;
                st.scanFloor = s.scan;
                if (st.lastSettledFloor === floor) { s.lockedThrough = floor; s.receipts[floor] = JSON.stringify([message.swipe_id, message.mes]); }
                if (st.ended) break;
            }
            if (s.dirty) await persist();
            else await publish(desiredEntries());
            s.signature = signature;
        }
        return Object.assign(s, { guard, tick, persist, clear });
    }
    function render() {
        // The Regex-owned standalone HTML iframe requests state through the message bridge below.
    }
    function viewSnapshot() {
        const c = getContext();
        const card = configForCard();
        const key = identity(c);
        const session = key ? sessions.get(key) : null;
        if (!card.exists || !session || !canRun(c, card)) return null;
        return clone({ configured: true, state: session.state, levels: session.levels, scene: session.scene, defaultExperience: session.config?.defaultExperience ?? card.config.defaultExperience ?? 10, error: session.error });
    }
    function respondToView(event) {
        const data = event?.data;
        if (data?.type !== 'ruby-sex-combat-view-request' || typeof data.nonce !== 'string' || data.nonce.length > 160 || !event.source) return;
        const frames = host?.document?.querySelectorAll?.('#chat .mes .mes_text iframe') || [];
        const frame = [...frames].find((candidate) => candidate.isConnected !== false && candidate.contentWindow === event.source);
        if (!frame) return;
        let owned = String(frame.getAttribute?.('srcdoc') || '').includes('data-ruby-sex-combat="true"');
        try { owned ||= Boolean(frame.contentDocument?.querySelector('[data-ruby-sex-combat="true"]')); } catch { /* Isolated documents use their srcdoc marker. */ }
        if (!owned) return;
        const c = getContext();
        const card = configForCard();
        if (!canRun(c, card) || !identity(c)) return;
        const snapshot = viewSnapshot() || Object.freeze({ configured: true, state: null, levels: {}, scene: null, error: '' });
        event.source.postMessage({ type: 'ruby-sex-combat-view-state', nonce: data.nonce, identity: identity(c), html: renderSexCombatContent(snapshot) }, event.origin && event.origin !== 'null' ? event.origin : '*');
    }
    async function tick(preparing = false) {
        const c = getContext(), card = configForCard();
        if (!c || !identity(c)) return;
        if (!card.exists) {
            const previous = sessions.get(identity(c));
            if (previous?.ready && (previous.state || previous.known.size)) await previous.tick({ ...previous.config, enabled: false });
            activeSession = null; render(); return;
        }
        if (!canRun(c, card)) { activeSession = null; render(); return; }
        const session = sessionFor(c);
        try { await session.tick(card.config, preparing); session.error = ''; }
        catch (error) { session.error = error?.message || String(error); throw error; }
        finally { if (identity(getContext()) === identity(c)) render(); }
    }
    function syncMarkers(messageId) {
        const c = getContext(), card = configForCard();
        if (!canRun(c, card) || !Array.isArray(c?.chat)) return;
        if (c.streamingProcessor && !c.streamingProcessor.isFinished) return;
        const id = Number.isInteger(Number(messageId)) && Number(messageId) >= 0 ? Number(messageId) : c.chat.length - 1;
        const message = c.chat[id];
        if (!message || message.is_user || message.is_system) return;
        let source = message.mes;
        const previousMarker = message.extra?.rubySexCombatMarker;
        if (previousMarker && previousMarker !== card.config.marker) source = syncSexCombatMarkers(source, { ...card.config, enabled: false, marker: previousMarker });
        const next = syncSexCombatMarkers(source, card.config);
        message.extra ||= {};
        message.extra.rubySexCombatMarker = card.config.marker;
        if (next === message.mes) return;
        message.mes = next;
        c.updateMessageBlock?.(id, message);
        Promise.resolve(c.saveChat?.()).catch(reportError);
    }
    function listen(events, type, listener) {
        if (!type || subscribedEvents.has(type)) return;
        subscribedEvents.add(type);
        events.on(type, listener);
        bindings.push(() => events.removeListener?.(type, listener));
    }
    async function before(type, options, dryRun) {
        if (dryRun || type === 'quiet' || type === 'impersonate') return;
        const c = getContext(), card = configForCard();
        if (!canRun(c, card) || !identity(c)) return;
        try {
            await withTimeout(enqueue(async () => {
                if (identity(getContext()) !== identity(c) || getContext()?.chatMetadata !== c.chatMetadata) throw new Error('chat or character changed');
                await tick(true);
                const session = sessionFor(c); session.guard();
                session.epoch++; session.generating = true; session.built = false; session.signal = options?.signal;
                session.prompt = session.state?.endEntries?.length ? { state: session.state, entries: session.state.endEntries } : null;
            }), EMIT_TIMEOUT_MS, 'đồng bộ trạng thái trước khi tạo');
        } catch (error) {
            // 存档失败只记录，不掐宿主生成：emitter 会吞掉异常，生成照常进行，后台队列稍后自愈。
            reportError(error);
            throw error;
        }
    }
    async function received(id, type) {
        const c = getContext(), session = sessions.get(identity(c));
        if (type === 'quiet' || type === 'impersonate') return;
        const stream = c?.streamingProcessor, message = c?.chat?.[id];
        if (session?.signal?.aborted || (stream && (stream.isStopped || !stream.isFinished || stream.abortController?.signal?.aborted))) return;
        if (session?.generating && session.built && message && !message.is_user && !message.is_system && String(message.mes || '').trim()) {
            const delivery = session.prompt;
            session.generating = false; session.prompt = null; session.built = false; session.failedReply = null;
            await withTimeout(enqueue(async () => {
                session.guard();
                if (delivery && session.state === delivery.state && session.state.endEntries === delivery.entries) { session.state.endConsumed = Boolean(session.state.ended); session.state.endEntries = []; session.dirty = true; await session.persist(); }
            }), EMIT_TIMEOUT_MS, 'ghi sổ mục kết cục');
        }
        if (identity(getContext()) !== identity(c) || getContext()?.chatMetadata !== c?.chatMetadata) return;
        syncMarkers(id);
        await withTimeout(enqueue(() => tick()), EMIT_TIMEOUT_MS, 'đồng bộ trạng thái sau trận');
    }
    function init() {
        if (initialized) return;
        const c = getContext();
        if (!c?.eventSource || !c?.eventTypes) return;
        initialized = true;
        const events = c.eventSource, types = c.eventTypes;
        const safe = (fn) => (...args) => Promise.resolve(fn(...args)).catch(reportError);
        if (host?.addEventListener) {
            host.addEventListener('message', respondToView);
            bindings.push(() => host.removeEventListener('message', respondToView));
        }
        listen(events, types.GENERATION_AFTER_COMMANDS, before);
        listen(events, types.GENERATE_AFTER_DATA, (_data, dryRun) => { const session = sessions.get(identity(getContext())); if (!dryRun && session?.generating) session.built = true; });
        listen(events, types.MESSAGE_RECEIVED, safe(received));
        listen(events, types.GENERATION_ENDED, () => {
            const c = getContext(), session = sessions.get(identity(c));
            if (!session?.generating) return;
            const last = c.chat?.length - 1, message = c.chat?.[last], epoch = session.epoch;
            session.failedReply = message ? JSON.stringify([last, message.swipe_id, message.mes]) : null;
            setTimeout(() => { if (session.epoch === epoch) { session.generating = false; session.built = false; session.prompt = null; } }, 0);
        });
        listen(events, types.GENERATION_STOPPED, () => { const c = getContext(), session = sessions.get(identity(c)); if (session) { const last = c.chat?.length - 1, m = c.chat?.[last]; session.failedReply = m ? JSON.stringify([last, m.swipe_id, m.mes]) : null; session.epoch++; session.generating = false; session.built = false; session.prompt = null; } });
        for (const type of [types.CHAT_CHANGED, types.CHARACTER_SELECTED]) listen(events, type, safe(() => {
            for (const session of sessions.values()) { session.epoch++; session.generating = false; session.built = false; session.prompt = null; }
            activeSession = null;
            syncMarkers(); return enqueue(() => tick());
        }));
        for (const type of [types.MESSAGE_UPDATED, types.MESSAGE_SWIPED, types.MESSAGE_DELETED]) listen(events, type, safe((id) => { syncMarkers(id); return enqueue(() => tick()); }));
        if (host?.addEventListener) { const changed = safe(() => { syncMarkers(); return enqueue(() => tick()); }); host.addEventListener('ruby:config-changed', changed); bindings.push(() => host.removeEventListener('ruby:config-changed', changed)); }
        if (dependencies.poll !== false) {
            let pending = false;
            timer = setInterval(() => {
                if (pending) return;
                pending = true;
                syncMarkers();
                enqueue(() => tick()).catch(reportError).finally(() => { pending = false; });
            }, 1000);
        }
        syncMarkers(); enqueue(() => tick()).catch(reportError);
    }
    return { init, tick: () => enqueue(() => tick()), syncMarkers, before, received, snapshot: () => activeSession ? clone({ state: activeSession.state, levels: activeSession.levels, scene: activeSession.scene, error: activeSession.error }) : null, dispose() { for (const unbind of bindings.splice(0)) unbind(); subscribedEvents.clear(); clearInterval(timer); initialized = false; } };
}

let runtime;
export function initScriptRuntime() { runtime ||= createScriptRuntime(); runtime.init(); return runtime; }
export function syncScriptMarkers(messageId) { runtime?.syncMarkers(messageId); }
export function getScriptRuntimeState() { return runtime?.snapshot() || null; }
