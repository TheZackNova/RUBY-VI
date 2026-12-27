// Kiểm tra bộ xử lý chữ với tiếng Việt có dấu. Chạy: node tools/test-vietnamese.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { clipEnd, clipStart, foldVi, includesTerm, matchesSearch, namesSimilar, viKey } from '../src/vi-text.js';
import { sanitizeReply } from '../src/sanitizer.js';
import { shouldRunByKeywordScan } from '../src/scheduler.js';
import { buildDirectorPrompt, extractTaskBrief, parseDirectorSchedule } from '../src/director.js';
import { DEFAULT_JAILBREAK_ITEMS, migrateLegacyItems, cloneDefaultItems } from '../src/jailbreak.js';
import { BUILTIN_REFERENCES, findShadowingKey } from '../src/builtin-refs.js';

const nfd = (s) => s.normalize('NFD');

test('khoá so sánh: gộp NFC/NFD và hai kiểu đặt dấu, không đụng từ khác', () => {
    assert.equal(viKey(nfd('Nguyễn  Thị Hoà')), viKey('nguyễn thị hòa'));
    assert.equal(viKey('Thuý'), viKey('Thúy'));
    assert.equal(viKey('Hoàn quý toàn'), 'hoàn quý toàn');
    assert.notEqual(viKey('ma'), viKey('mà'));
    assert.equal(foldVi('Đường Nguyễn Ước'), 'duong nguyen uoc');
});

test('quét từ khoá: khớp trọn từ, phân biệt dấu; chữ Trung như cũ', () => {
    assert.equal(includesTerm('Lan bước vào sân.', 'An'), false);
    assert.equal(includesTerm('“An!” cô gọi.', 'An'), true);
    assert.equal(includesTerm('Con ma đứng đó', 'mà'), false);
    assert.equal(includesTerm(nfd('Bà Hoà về rồi'), 'Hòa'), true);
    assert.equal(includesTerm('nhà\nĐường gia', 'đường gia'), true);
    assert.equal(includesTerm('沛霖正在说话', '沛霖'), true);
    assert.equal(includesTerm('học C++ rất vui', 'C++'), true);
    const task = { keywordScanEnabled: true, keywordScanKeywords: ['An', 'Đông'] };
    assert.equal(shouldRunByKeywordScan(task, 'Lan nhìn đồng lúa').run, false);
    assert.deepEqual(shouldRunByKeywordScan(task, 'Gió ĐÔNG thổi').matched, ['Đông']);
});

test('tên gần giống: theo cụm từ, không theo chuỗi con', () => {
    assert.equal(namesSimilar('Lan', 'Nội tâm Lan'), true);
    assert.equal(namesSimilar('An', 'Nội tâm Lan'), false);
    assert.equal(namesSimilar('Nguyen_Lan', 'nguyen lan'), true);
    assert.equal(namesSimilar('沛霖', '沛霖内心'), true);
});

test('ô lọc: gõ không dấu vẫn tìm được, gõ có dấu thì đúng dấu', () => {
    assert.equal(matchesSearch('Nội tâm Lan', 'noi tam'), true);
    assert.equal(matchesSearch('Đường gia', 'duong'), true);
    assert.equal(matchesSearch('Con ma', 'mà'), false);
    assert.equal(matchesSearch('bất kỳ', ''), true);
});

test('cắt chữ không làm đôi một tiếng', () => {
    assert.equal(clipStart('Nguyễn Thị Hoà', 9), 'Nguyễn');
    assert.equal(clipEnd('đi về phía nghiêng', 4), '');
    assert.equal(clipEnd('đi về phía sông', 6), 'sông');
    assert.equal(clipStart('沛霖正在说话', 3), '沛霖正');
});

test('bộ lọc văn sáo: câu còn lại trọn vẹn, không thừa khoảng trắng', () => {
    const cases = [
        ['Cô dường như đã mệt.', 'Cô đã mệt.'],
        ['Dường như cô đã mệt.', 'Cô đã mệt.'],
        ['Anh vô cùng tức giận, cực kỳ khó chịu.', 'Anh tức giận, khó chịu.'],
        ['Đó không phải là mưu kế, mà là trực giác.', 'Đó là trực giác.'],
        ['Không phải A mà là B.', 'Là B.'],
        ['Anh bất giác lùi lại.', 'Anh lùi lại.'],
        ['Cô nép vào góc như một chú nai con hoảng sợ.', 'Cô nép vào góc.'],
        ['Anh nói bằng giọng trầm thấp không cho phép từ chối.', 'Anh nói.'],
        ['"Cực kỳ tốt," cô nói.', '"Tốt," cô nói.'],
        [nfd('Cô dường như đã mệt.'), 'Cô đã mệt.'],
    ];
    for (const [input, want] of cases) assert.equal(sanitizeReply(input).text, want);
});

test('bộ lọc văn sáo: không đảo nghĩa, không phá YAML, không đụng văn sạch', () => {
    for (const text of [
        'Cô không hoàn toàn tin anh.', 'Anh chưa tuyệt đối chắc chắn.', 'Hai người khác nhau hoàn toàn khác.',
        'Không chỉ đẹp mà còn thông minh.', 'giao dịch ở chợ, tính tiền xong thì về',
        'Quan hệ:\n  - Lan: tin tưởng\n  - Minh: xa cách\n    ghi chú: "đi vắng"\n',
        'Từ "có vẻ" vẫn ở lại .',
    ]) assert.equal(sanitizeReply(text).text, text);
    const yaml = 'Nội tâm:\n  trạng thái: cực kỳ mệt\n  ghi chú: Dường như, cô đã đổi ý\n';
    assert.equal(sanitizeReply(yaml).text, 'Nội tâm:\n  trạng thái: mệt\n  ghi chú: Cô đã đổi ý\n');
    const twice = sanitizeReply(sanitizeReply(yaml).text);
    assert.deepEqual(twice.removed, []);
    assert.equal(sanitizeReply('她似乎累了').text, '她累了');
});

const tasks = [{ id: 1, name: 'Nội tâm Lan' }, { id: 5, name: 'Quan hệ An' }, { id: 9, name: 'Lan' }];
const parse = (text) => parseDirectorSchedule(text, tasks).assignments;

test('lịch đạo diễn: đọc khoá tiếng Việt có dấu, không dấu, NFD và tên nhiệm vụ nhiều chữ', () => {
    const vi = '```yaml\nLịch chu kỳ:\n- Vị trí: 2\n  Nhiệm vụ: task9\n- Vị trí: 6\n  Nhiệm vụ: Nội tâm Lan\n```';
    const want = [{ position: 2, taskId: 9 }, { position: 6, taskId: 1 }];
    for (const text of [vi, nfd(vi), foldVi(vi), vi.replaceAll('Vị trí', 'vi_tri').replaceAll('Nhiệm vụ', 'nhiem_vu'), vi.replaceAll('Vị trí', '"Vị trí"')]) {
        assert.deepEqual(parse(text), want);
    }
    assert.deepEqual(parse('Vị trí 3: Nội tâm Lan, Quan hệ An\nTầng 7: task9'), [
        { position: 3, taskId: 1 }, { position: 3, taskId: 5 }, { position: 7, taskId: 9 }]);
    assert.equal(parseDirectorSchedule('Lịch chu kỳ: []', tasks).retryable, false);
    assert.equal(parseDirectorSchedule('Lịch chu kỳ: không', tasks).retryable, false);
    const gap = parseDirectorSchedule('Vị trí: 2\nNhiệm vụ: task1\nKhoảng cách đạo diễn tiếp theo: 12', tasks);
    assert.equal(gap.directorGap, 12);
    assert.deepEqual(parse('周期安排:\n- 位置: 2\n  任务: task9'), [{ position: 2, taskId: 9 }]);
});

test('ví dụ trong prompt đạo diễn đọc lại được bằng chính bộ đọc', () => {
    const prompt = buildDirectorPrompt({ tasks: tasks.map((t) => ({ ...t, priority: 0, brief: '' })), cycleLength: 10, minSpacing: 0, aggressive: true, round: 1, lastCycle: [], woken: [], overdue: [], lastStats: null, contextText: '', refSections: [] });
    const example = prompt.slice(prompt.indexOf('```yaml')).replaceAll('\n\n', '\n');
    const result = parseDirectorSchedule(example.slice(0, example.lastIndexOf('```') + 3), tasks);
    assert.deepEqual(result.assignments, [{ position: 2, taskId: 1 }]);
    assert.equal(result.directorGap, 12);
});

test('giới thiệu nhiệm vụ: bắt được dấu mốc tiếng Việt', () => {
    const brief = extractTaskBrief(`${'mở đầu '.repeat(60)}\nMô tả nhiệm vụ: theo dõi nội tâm của Lan`);
    assert.match(brief, /Mô tả nhiệm vụ: theo dõi nội tâm của Lan/);
});

test('mặc định tiếng Trung chưa sửa thì lên bản tiếng Việt; thư viện ràng buộc nhận cả hai tên', async () => {
    const { CHINESE_DEFAULT_ITEMS } = await import('../src/jailbreak.js');
    const upgraded = migrateLegacyItems(CHINESE_DEFAULT_ITEMS);
    assert.equal(upgraded.migrated, true);
    assert.equal(upgraded.items[0].content, DEFAULT_JAILBREAK_ITEMS[0].content);
    const edited = structuredClone(CHINESE_DEFAULT_ITEMS); edited[0].content += 'x';
    assert.equal(migrateLegacyItems(edited).migrated, false);
    assert.equal(migrateLegacyItems(cloneDefaultItems()).migrated, false);
    assert.equal(findShadowingKey(BUILTIN_REFERENCES[0], ['thư viện ràng buộc']), 'thư viện ràng buộc');
    assert.equal(findShadowingKey(BUILTIN_REFERENCES[0], ['约束库']), '约束库');
});

test('giới hạn chính văn đủ cho 20 tầng truyện tiếng Việt dài, số trong giao diện khớp với code', async () => {
    const { MAX_INPUT_CHARS, capText } = await import('../src/reader.js');
    assert.equal(capText('a'.repeat(20 * 19000)).truncated, 0);
    assert.equal(capText('a'.repeat(MAX_INPUT_CHARS + 5)).truncated, 5);
    const { readFile } = await import('node:fs/promises');
    const panel = await readFile(new URL('../src/panel.js', import.meta.url), 'utf8');
    const shown = panel.match(/\d{3}\.000(?= ký tự)/g);
    assert.ok(shown.length >= 5);
    assert.ok(shown.every((value) => Number(value.replace('.', '')) === MAX_INPUT_CHARS));
});

test('jailbreak mặc định không áp bố cục riêng lên nhiệm vụ; bản tiếng Việt đầu tiên tự nâng cấp', async () => {
    const { VIETNAMESE_V1_ITEMS } = await import('../src/jailbreak.js');
    const text = DEFAULT_JAILBREAK_ITEMS.map((item) => item.content).join('\n');
    assert.doesNotMatch(text, /^\d+\. /m);
    assert.match(text, /Giới hạn về số người, số dòng, số chữ trong prompt phân tích là bắt buộc/);
    const upgraded = migrateLegacyItems(VIETNAMESE_V1_ITEMS);
    assert.equal(upgraded.migrated, true);
    assert.equal(upgraded.items[0].content, DEFAULT_JAILBREAK_ITEMS[0].content);
});
