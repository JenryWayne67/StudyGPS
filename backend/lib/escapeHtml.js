// backend/lib/escapeHtml.js
//
// For putting user text (names, task titles, course names) into HTML the
// server builds, such as reminder emails, so it shows as text and can't add
// markup or links of its own. The frontend has the same helper in
// frontend/javascript/theme.js.

function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[ch]);
}

module.exports = { escapeHtml };
