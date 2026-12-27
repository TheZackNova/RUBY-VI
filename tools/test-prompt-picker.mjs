// Danh sách "Mục prompt": mỗi mục một dòng, chọn dòng nào đọc đúng mục đó. Chạy: node tools/test-prompt-picker.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const entries = {
    0: { comment: '【Thế lực】Giang hồ', key: ['võ đạo', 'Phá Phong đao'], content: 'luật võ' },
    1: { comment: 'Trùng khoá', key: ['võ đạo', 'riêng'], content: 'b' },
    2: { comment: 'Prompt quên khoá', key: [], disable: true, content: 'c' },
    3: { comment: 'Bị che hết', key: ['võ đạo'], content: 'd' },
    4: { comment: 'TavernDB-ACU-CustomExport-Kỷ yếu-1', key: ['AM0001'], content: 'e' },
    74: { comment: 'Prompt tình hình nữ chính', key: ['prompt tình hình nữ chính'.normalize('NFD')], disable: true, content: 'Mô tả nhiệm vụ' },
};
globalThis.window = globalThis;
globalThis.SillyTavern = { getContext: () => ({ loadWorldInfo: async () => ({ entries }) }) };
const { listPromptEntries, findEntry } = await import('../src/worldbook.js');
const list = listPromptEntries(entries);

test('mỗi mục một dòng, bỏ mục của cơ sở dữ liệu', () => {
    assert.deepEqual(list.map((e) => e.title), ['【Thế lực】Giang hồ', 'Trùng khoá', 'Prompt quên khoá', 'Bị che hết', 'Prompt tình hình nữ chính']);
    assert.deepEqual(list.map((e) => e.enabled), [true, true, false, true, false]);
});

test('từ khoá của từng dòng trỏ đúng về mục đó', async () => {
    assert.deepEqual(list.map((e) => e.key), ['võ đạo', 'riêng', null, null, 'prompt tình hình nữ chính']);
    for (const item of list.filter((e) => e.key !== null)) {
        for (const key of item.keys) assert.equal((await findEntry('b', key)).entry.comment, item.title);
    }
});
