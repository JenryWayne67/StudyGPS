const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../frontend/schedule.html'), 'utf8');
const script = html.split('<script>').pop().split('</script>')[0];
const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function setup() {
  const elements = new Map();
  const element = key => {
    if (!elements.has(key)) {
      const classes = new Set(['hidden']);
      elements.set(key, {
        value: '', innerHTML: '',
        classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) }
      });
    }
    return elements.get(key);
  };
  const document = {
    addEventListener() {},
    getElementById: element,
    querySelector: element,
    querySelectorAll: () => [{ dataset: { day: 'Monday' } }, { dataset: { day: 'Tuesday' } }]
  };
  const context = vm.createContext({ document, escapeHtml: value => String(value), fetch: async () => ({ status: 200, json: async () => ({
    success: true, study_days: 'Monday,Tuesday', preferred_start: '09:00', preferred_end: '11:00',
    max_daily_minutes: 60, session_length: 50, break_length: 10, day_schedule: {}
  }) }) });
  vm.runInContext(script, context);
  return { context, element };
}

test('changing all-day times updates day windows without erasing individual targets', () => {
  const { context, element } = setup();
  element('prefStartTime').value = '10:00';
  element('prefEndTime').value = '12:00';
  element('prefMaxDaily').value = '2';
  for (const day of days) {
    element(`[data-windows="${day}"]`).value = '09:00-11:00';
    element(`[data-target="${day}"]`).value = '1';
  }
  context.copyDefaultsToDays('times');
  assert.equal(element('[data-windows="Monday"]').value, '10:00-12:00');
  assert.equal(element('[data-target="Monday"]').value, '1');
  context.copyDefaultsToDays('target');
  assert.equal(element('[data-target="Monday"]').value, '2');
});

test('Customize Study Hours reloads preferences when the first page load failed', async () => {
  const { context, element } = setup();
  await context.openHoursModal();
  assert.equal(element('hoursModal').classList.contains('hidden'), false);
  assert.match(element('perDayAvailability').innerHTML, /Monday available times/);
});

test('a failed recalculation keeps the modal open and does not call the separate preferences endpoint', async () => {
  const { context, element } = setup();
  const calls = [];
  context.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { status: 409, json: async () => ({ success: false, error: 'A fixed session is outside available time.' }) };
  };
  element('prefStartTime').value = '10:00';
  element('prefEndTime').value = '12:00';
  element('prefSessionLength').value = '50';
  element('prefBreakLength').value = '0';
  element('prefMaxDaily').value = '2';
  for (const day of days) {
    element(`[data-windows="${day}"]`).value = '10:00-12:00';
    element(`[data-target="${day}"]`).value = '2';
  }
  await context.saveHoursModal();
  assert.deepEqual(calls.map(c => c.url), ['/api/schedule/generate']);
  assert.equal(calls[0].body.preferences.break_length, 0);
  assert.equal(calls[0].body.preferences.day_schedule.Monday.windows[0].start, '10:00');
  assert.equal(element('hoursModal').classList.contains('hidden'), true);
  assert.match(element('hoursModalError').textContent, /fixed session/i);
});
