import assert from 'node:assert/strict';
import test from 'node:test';
import { applyTaskTagFilter, extractContent, incrementalRead, readFloorsRange, stripTagBlocks } from '../src/reader.js';
import { getGlobalExcludeTags } from '../src/config.js';

test('game is recognized without user configuration and excludes surrounding text', () => {
    assert.equal(extractContent('<thinking>思考</thinking>\n<game>正文内容</game>\n<status>状态</status>'), '正文内容');
    assert.equal(extractContent('<GAME mode="story">\n大小写与属性\n</GAME >'), '大小写与属性');
});

test('game takes precedence over other default and custom body tags', () => {
    assert.equal(extractContent('<content>其他</content><novel>自定义</novel><game>实际正文</game>', ['novel']), '实际正文');
});

test('partial tag names and incomplete game tags retain existing fallback behavior', () => {
    assert.equal(extractContent('<gameplay>其他</gameplay><content>正文</content>'), '正文');
    assert.equal(extractContent('<game>未结束<novel>自定义正文</novel>', ['novel']), '自定义正文');
    assert.equal(extractContent('普通无标签正文'), '普通无标签正文');
});

test('thẻ loại trừ chung bị bỏ trước khi tìm chính văn', () => {
    const mes = '<imgthink><content>nháp ảnh</content></imgthink>\n<content>Tô Vãn cười.\n<image a="1">prompt</image>\nNàng quay đi.</content>';
    assert.equal(extractContent(mes, [], ['imgthink', 'IMAGE']), 'Tô Vãn cười.\n\nNàng quay đi.');
    assert.equal(extractContent(mes), 'nháp ảnh');
    assert.equal(extractContent('<image>chỉ có ảnh</image>', [], ['image']), '');
});

test('bỏ thẻ không ăn nhầm: thẻ tự đóng, thẻ thiếu đóng, tên gần giống, tên có dấu', () => {
    assert.equal(stripTagBlocks('A <image src="x"/> B <image>c</image> D', ['image']), 'A\nB\nD');
    assert.equal(stripTagBlocks('A <image/> B', ['image']), 'A\nB');
    assert.equal(stripTagBlocks('A <image> B', ['image']), 'A <image> B');
    assert.equal(stripTagBlocks('<images>giữ</images>', ['image']), '<images>giữ</images>');
    assert.equal(stripTagBlocks('A<suy-nghĩ>x</suy-nghĩ >', ['suy-nghĩ']), 'A');
    assert.equal(stripTagBlocks('  nguyên  ', []), '  nguyên  ');
    assert.equal(applyTaskTagFilter('A <zh>x</zh> B', { readTagMode: 'exclude', readTags: ['zh'] }), 'A\nB');
});

test('cả hai đường đọc tầng đều dùng thẻ loại trừ và cài đặt nằm ở phần chung', () => {
    const chat = [{ name: 'An', is_user: false, mes: '<content>Truyện<zh>中文</zh></content>' }];
    const store = { ui: { excludeTags: ['zh', ' zh ', '', 3] } };
    const before = globalThis.window;
    globalThis.window = { SillyTavern: { getContext: () => ({ chat, chatMetadata: {}, name2: 'An', extensionSettings: { RubyAnalyzer: store } }) } };
    try {
        assert.equal(incrementalRead('t', [], { excludeTags: ['zh'] }).text, '【An】Truyện');
        assert.equal(readFloorsRange(1, 1, [], ['zh']).text, '【An】Truyện');
        assert.match(readFloorsRange(1, 1).text, /中文/);
        assert.deepEqual(getGlobalExcludeTags(), ['zh']);
    } finally { globalThis.window = before; }
});
