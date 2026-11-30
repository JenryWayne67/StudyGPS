// Turning a PDF's text into pages and study sections (backend/lib/sections.js),
// and the C++ engine that turns sections into prioritized tasks.

const test = require('node:test');
const assert = require('node:assert/strict');
const { splitIntoPages, detectSections } = require('../backend/lib/sections');
const { runEngine, engineField } = require('../backend/lib/runEngine');

// Text the way pdf-parse gives it: each page followed by "-- n of total --".
function pdfText(pages) {
    return pages.map((content, i) => `${content}\n\n-- ${i + 1} of ${pages.length} --\n\n`).join('');
}
const pagesOf = (contents) => splitIntoPages(pdfText(contents));
const titles = (sections) => sections.map((s) => `${s.title} [${s.start_page}-${s.end_page}]`);

test('text is split into numbered pages at the page markers', () => {
    const pages = splitIntoPages('First page text\n-- 1 of 2 --\nSecond page text\n-- 2 of 2 --\n');
    assert.deepEqual(pages, [
        { page_number: 1, content: 'First page text' },
        { page_number: 2, content: 'Second page text' }
    ]);
});

test('text without page markers becomes a single page', () => {
    assert.deepEqual(splitIntoPages('  Just some text  '), [{ page_number: 1, content: 'Just some text' }]);
    assert.deepEqual(splitIntoPages('   '), []);
});

test('text after the last marker is kept on the last page', () => {
    const pages = splitIntoPages('Page one\n-- 1 of 1 --\nstray footer');
    assert.equal(pages[0].content, 'Page one\nstray footer');
});

test('pages repeating a numbered label ("6.1 Title") become one section', () => {
    const sections = detectSections(pagesOf([
        '6.1 Class and Object\nwhat a class is',
        '6.1 Class and Object\nmore on objects',
        '6.2 Inheritance\nextends',
        '6.2 Inheritance\nsuper calls',
        '6.3 Polymorphism\noverriding'
    ]));
    assert.deepEqual(titles(sections), [
        '6.1 Class and Object [1-2]',
        '6.2 Inheritance [3-4]',
        '6.3 Polymorphism [5-5]'
    ]);
});

test('a contents page listing several sections joins the section after it', () => {
    const sections = detectSections(pagesOf([
        'Overview\n6.1 Class and Object\n6.2 Inheritance',
        '6.1 Class and Object\nbody',
        '6.2 Inheritance\nbody'
    ]));
    assert.deepEqual(titles(sections), ['6.1 Class and Object [1-2]', '6.2 Inheritance [3-3]']);
});

test('"Chapter 2: Title" style headings are recognized', () => {
    const sections = detectSections(pagesOf([
        'Chapter 1: Sets\nbody text',
        'Chapter 1: Sets\nmore',
        'Chapter 2: Logic\nbody'
    ]));
    assert.deepEqual(titles(sections), ['Chapter 1: Sets [1-2]', 'Chapter 2: Logic [3-3]']);
});

test('an unnumbered title counts only when it repeats on several pages', () => {
    const sections = detectSections(pagesOf([
        'Propositions\nlowercase body',
        'Propositions\nlowercase body two',
        'Truth Tables\nlowercase body',
        'Truth Tables\nlowercase body two'
    ]));
    assert.deepEqual(titles(sections), ['Propositions [1-2]', 'Truth Tables [3-4]']);
});

test('a PDF with no recognizable headings is one untitled section', () => {
    const sections = detectSections(pagesOf(['lowercase only', 'still lowercase']));
    assert.deepEqual(titles(sections), ['Untitled Section [1-2]']);
});

test('each section gets 3 minutes per page, at least 5', () => {
    const sections = detectSections(pagesOf([
        '1.1 Short\nx',
        '1.2 Long\nx', '1.2 Long\nx', '1.2 Long\nx'
    ]));
    assert.deepEqual(sections.map((s) => s.estimated_minutes), [5, 9]);
    assert.ok(sections.every((s) => s.difficulty === 1));
});

test('engine text fields lose "|" and line breaks', () => {
    assert.equal(engineField('Part 1 | Basics\r\nIntro'), 'Part 1 Basics Intro');
    assert.equal(engineField(null), '');
});

test('the task engine makes one task per section, including odd titles', async () => {
    const sections = [
        { id: 11, title: 'Part 1 | Basics', start_page: 1, end_page: 4, estimated_minutes: 12, difficulty: 1 },
        { id: 12, title: 'Hard part', start_page: 5, end_page: 20, estimated_minutes: 48, difficulty: 3 }
    ];
    const input = sections
        .map((s) => [s.id, engineField(s.title), s.start_page, s.end_page, s.estimated_minutes, s.difficulty].join('|'))
        .join('\n') + '\n';
    const out = await runEngine('sectionTaskManager', input);
    const tasks = [...out.matchAll(/section_id=(\d+)\s+priority=(\d+)/g)].map((m) => ({ id: Number(m[1]), priority: Number(m[2]) }));
    assert.deepEqual(tasks.map((t) => t.id).sort(), [11, 12]);
    const byId = Object.fromEntries(tasks.map((t) => [t.id, t.priority]));
    assert.ok(byId[12] > byId[11], 'a harder, longer section should get a higher priority');
});
