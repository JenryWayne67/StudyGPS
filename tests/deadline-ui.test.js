const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('saving a PDF deadline immediately rebuilds the schedule', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../frontend/materials.html'), 'utf8');
  const script = html.split('<script>').pop().split('</script>')[0];
  const calls = [];
  const alerts = [];
  const context = vm.createContext({
    document: { addEventListener() {}, getElementById: () => ({
      addEventListener() {}, classList: { add() {}, remove() {} }
    }) },
    console,
    alert: message => alerts.push(message),
    fetch: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return { ok: true, json: async () => url.includes('/deadline')
        ? { success: true, deadline: '2026-12-06' }
        : { success: true, warnings: [], deadline_shortfall_minutes: 0 } };
    }
  });
  vm.runInContext(script, context);
  await context.updateMaterialDeadline(7, '2026-12-06');
  assert.deepEqual(calls.map(c => c.url), ['/api/materials/7/deadline', '/api/schedule/generate']);
  assert.equal(calls[0].body.deadline, '2026-12-06');
  assert.equal(alerts.length, 0);
});
