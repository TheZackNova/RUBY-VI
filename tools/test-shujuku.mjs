// Tương thích với Long Huyết Huyền Hoàng · CSDL (shujuku / ST-Memory-Database). Chạy: node tools/test-shujuku.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

let books = {};
let chat = [];
globalThis.window = globalThis;
globalThis.SillyTavern = { getContext: () => ({ chat, loadWorldInfo: async (name) => books[name] || null }) };
const { getShujukuBoundary, getShujukuSummary, stripShujukuCodes } = await import('../src/reader.js');

const P = 'TavernDB-ACU-CustomExport-';
const book = (rows) => ({ entries: Object.fromEntries(rows.map(([comment, content], uid) => [uid, { uid, comment, content }])) });
const filled = { mes: 'x', is_user: false, TavernDB_ACU_IsolatedData: { '': { independentData: { sheet_a: {} } } } };

const NAMES = {
    'bản Việt': { header: '-Tiêu đề', before: '-Bao-trên', after: '-Bao-dưới', table: 'Kỷ yếu', people: 'Bảng nhân vật quan trọng' },
    'bản gốc': { header: '-表头', before: '-包裹-上', after: '-包裹-下', table: '纪要', people: '重要人物表' },
};
for (const [label, n] of Object.entries(NAMES)) for (const form of ['NFC', 'NFD']) {
    test(`${label} (${form}): hàng ghép đúng tiêu đề cột, không lọt chữ bao`, async () => {
        chat = [filled];
        books = { Main: book([
            [`${P}${n.table}${n.before}`, '<Hồi tưởng>\n\n# T\n\n| Mã chỉ mục | Kỷ yếu |\n|---|---|'],
            [`${P}${n.table}-2`, '| AM0002 | hai |'], [`${P}${n.table}-1`, '| AM0001 | một |'],
            [`${P}${n.table}${n.after}`, '</Hồi tưởng>'],
            [`${P}${n.people}${n.header}`, '# P\n\n| Tên |\n|---|'], [`${P}${n.people}-1`, '| Lan |'],
            [`ACU-[x]-${P}${n.table}-1`, '| KHÁC | nhóm cách ly |'],
        ].map(([c, t]) => [c.normalize(form), t])) };
        const { text } = await getShujukuSummary(['Main']);
        assert.match(text, /\| Kỷ yếu \|\n\| một \|\n\| hai \|/);
        assert.match(text, /\| Tên \|\n\| Lan \|/);
        assert.doesNotMatch(text, /AM\d|Mã chỉ mục|Hồi tưởng|Tiêu đề|表头|Bao-|包裹|KHÁC/);
        assert.equal(text.match(/【/g).length, 2);
    });
}

test('mốc đã điền bảng: bỏ qua trường cấu hình và vỏ rỗng', () => {
    chat = [{ mes: 'chào', TavernDB_ACU_ScopedConfig: { a: 1 }, TavernDB_ACU_InternalSheetGuide: { a: 1 } }, { mes: 'b' }];
    assert.equal(getShujukuBoundary(), -1);
    chat.push(filled, { mes: 'c', TavernDB_ACU_IsolatedData: {}, TavernDB_ACU_LocalMessageAnchor: 'x' });
    assert.equal(getShujukuBoundary(), 2);
    chat = [{ mes: 'cũ', TavernDB_ACU_Data: { mate: {} } }];
    assert.equal(getShujukuBoundary(), 0);
});

test('bỏ mã chỉ mục, giữ nguyên dữ liệu khác', () => {
    assert.equal(stripShujukuCodes('| Mã chỉ mục | Tổng quan |\n|---|---|\n| AM0001 | gặp Lan (AM0002) ở chợ |'), '| Tổng quan |\n|---|\n| gặp Lan ở chợ |');
    assert.equal(stripShujukuCodes('Nối tiếp [AM0011], Lan về.\n\n| Tên | Tuổi |\n| Lan | 20 |'), 'Nối tiếp, Lan về.\n\n| Tên | Tuổi |\n| Lan | 20 |');
    assert.equal(stripShujukuCodes('súng AM12, SAM0001x'), 'súng AM12, SAM0001x');
});
