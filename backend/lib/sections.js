// backend/lib/sections.js
//
// Turning a PDF's extracted text into pages, and pages into study sections.
// Used by backend/routes/materials.js; tested in tests/sections.test.js.

// Split the full extracted text into per-page chunks using the
// "-- <page> of <total> --" markers pdf-parse inserts between pages.
// Content BEFORE a marker belongs to the page number named in that
// marker (verified against material 2: 54 markers for 54 pages).
function splitIntoPages(fullText) {
    const markerRe = /--\s*(\d+)\s*of\s*(\d+)\s*--/g;
    const pages = [];
    let lastIndex = 0;
    let match;

    while ((match = markerRe.exec(fullText)) !== null) {
        const pageNumber = Number(match[1]);
        const content = fullText.slice(lastIndex, match.index).trim();
        pages.push({ page_number: pageNumber, content });
        lastIndex = markerRe.lastIndex;
    }

    // No markers found at all (single-page PDF, or a PDF whose text
    // extraction doesn't emit them) - fall back to one page.
    if (pages.length === 0) {
        const content = fullText.trim();
        if (content) pages.push({ page_number: 1, content });
        return pages;
    }

    // Anything after the final marker (rare) gets folded into the last page
    const trailing = fullText.slice(lastIndex).trim();
    if (trailing) {
        pages[pages.length - 1].content += '\n' + trailing;
    }

    return pages;
}

// Detect logical sections from each page's heading/footer line.
// These slide decks repeat the current subsection label (e.g.
// "6.1 Class and Object") on most pages; a page missing that label
// (a chapter-overview / table-of-contents page) is folded into the
// section it introduces. Consecutive pages sharing a label become one
// section, so a section can span multiple pages.
//
// Not every PDF numbers its subsections that way - some have real
// section titles and page numbers but no "6.1"-style label at all
// (just "Propositions", "Truth Tables", etc. repeated on each page of
// that section). Without a fallback for that, none of those pages ever
// matched, every page fell back to one giant "Untitled Section" for the
// whole document, and processing effectively produced nothing useful.
// Two extra patterns are tried per line, in that order:
//   1. "Chapter 6: Title" / "Unit 3 - Title" / "Lecture 2 Title" -
//      still has a number, just not the "6.1" decimal shape.
//   2. Any other short (<=80 char) line starting with a capital letter,
//      but ONLY if that exact line repeats verbatim on 2+ pages of this
//      document - the same "same label reappears on most pages" signal
//      the numbered case relies on, just without requiring a number.
//      Requiring a repeat is what keeps this from grabbing random
//      one-off body text as a fake section boundary.
function detectSections(pages) {
    const numberedPattern = /^(\d+\.\d+)\s+([A-Z][^\n]{1,80})$/;
    const chapterPattern = /^((?:Chapter|Unit|Section|Lecture|Lesson)\s+\d+\s*[:.\-]?\s*[A-Z][^\n]{1,80})$/i;
    const looseHeadingPattern = /^[A-Z][^\n]{1,80}$/;

    // Count how many distinct pages each unnumbered heading-shaped line
    // appears on, so only genuinely repeating titles are trusted.
    const unnumberedPageCounts = new Map();
    for (const p of pages) {
        const lines = p.content.split('\n').map((l) => l.trim()).filter(Boolean);
        const seenOnThisPage = new Set();
        for (const line of lines) {
            if (numberedPattern.test(line) || chapterPattern.test(line)) continue;
            if (looseHeadingPattern.test(line) && !seenOnThisPage.has(line)) {
                seenOnThisPage.add(line);
                unnumberedPageCounts.set(line, (unnumberedPageCounts.get(line) || 0) + 1);
            }
        }
    }

    const labeled = pages.map((p) => {
        const lines = p.content.split('\n').map((l) => l.trim()).filter(Boolean);

        // Numbered/chapter matches are checked FIRST and, if any are
        // found, are the only thing that counts for this page - a slide
        // that says "6.1 Class and Object" often also has its own
        // unrelated subheading on it (e.g. "Getters and Setters"), and if
        // that subheading happens to repeat on another page too, it would
        // otherwise get counted as a second candidate and wrongly
        // disqualify a page that actually has a perfectly good numbered
        // label. The loose unnumbered fallback only gets a turn on pages
        // that have no numbered/chapter heading at all.
        const strongMatches = [];
        for (const line of lines) {
            const numbered = line.match(numberedPattern);
            if (numbered) { strongMatches.push(`${numbered[1]} ${numbered[2]}`); continue; }

            const chapter = line.match(chapterPattern);
            if (chapter) strongMatches.push(chapter[1]);
        }

        let matches = strongMatches;
        if (matches.length === 0) {
            matches = lines.filter((line) =>
                looseHeadingPattern.test(line) && (unnumberedPageCounts.get(line) || 0) >= 2
            );
        }

        // Dedupe first (the same heading can legitimately appear twice on
        // one page - e.g. once in a header, once repeated in a footer -
        // that's still only ONE subsection, not several).
        const uniqueMatches = [...new Set(matches)];

        // A page naming exactly one subsection is confidently "on" that
        // subsection. A page naming several (a table-of-contents /
        // chapter-overview page listing 6.1, 6.2, 6.3...) isn't reliably
        // about any single one of them, so leave it unlabeled and let it
        // fold into whichever section follows it.
        const label = uniqueMatches.length === 1 ? uniqueMatches[0] : null;
        return { page_number: p.page_number, label };
    });

    // Backward-fill: a label-less page belongs to the section
    // introduced by the next labeled page.
    let nextLabel = null;
    for (let i = labeled.length - 1; i >= 0; i--) {
        if (labeled[i].label) nextLabel = labeled[i].label;
        else labeled[i].label = nextLabel;
    }
    // Forward-fill any still-unlabeled trailing pages (edge case: no
    // labeled page exists at all after them).
    let prevLabel = null;
    for (let i = 0; i < labeled.length; i++) {
        if (labeled[i].label) prevLabel = labeled[i].label;
        else labeled[i].label = prevLabel || 'Untitled Section';
    }

    const sections = [];
    for (const { page_number, label } of labeled) {
        const last = sections[sections.length - 1];
        if (last && last.title === label) {
            last.end_page = page_number;
        } else {
            sections.push({ title: label, start_page: page_number, end_page: page_number });
        }
    }

    return sections.map((s) => {
        const pageCount = s.end_page - s.start_page + 1;
        return {
            ...s,
            estimated_minutes: Math.max(5, pageCount * 3),
            difficulty: 1
        };
    });
}

module.exports = { splitIntoPages, detectSections };
