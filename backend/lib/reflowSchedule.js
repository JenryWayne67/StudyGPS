const { buildSlotsAndDateMap, timeToMinutes, minutesToTime, formatDate } = require('./scheduling');

function planMove(rows, ids, move, preferences, clock) {
  const wanted = new Set(ids);
  const selected = rows.filter(r => wanted.has(Number(r.id)));
  const today = formatDate(clock.today);
  const { slots, dateByDayIndex } = buildSlotsAndDateMap(preferences, clock);
  const dateIndex = new Map([...dateByDayIndex].map(([index, date]) => [date, index]));
  let moved = null;
  if (ids.length) {
    if (selected.length !== wanted.size) throw new Error('Session not found. Reload the schedule.');
    const original = selected[0];
    if (selected.some(r => r.date !== original.date || r.start_time !== original.start_time || r.end_time !== original.end_time) ||
        rows.some(r => r.date === original.date && r.start_time === original.start_time && r.end_time === original.end_time && !wanted.has(Number(r.id)))) {
      throw new Error('Select the whole study session.');
    }
    if (selected.some(r => r.completed)) throw new Error('A completed session cannot be moved.');
    const start = timeToMinutes(move.start_time), end = timeToMinutes(move.end_time);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(move.date) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start || end > 2880 ||
        move.date < today || (move.date === today && start <= clock.nowMinutes)) throw new Error('Choose a future date and a valid time.');
    const moveIndex = dateIndex.get(move.date);
    if (moveIndex == null || !slots.some(s => s.dayIndex === moveIndex && start >= s.startMinutes && end <= s.endMinutes)) {
      throw new Error('The moved session must fit entirely inside an available time window.');
    }
    moved = { date: move.date, start, end, items: selected, fixed: true };
  }
  const groups = new Map();
  for (const r of rows) {
    const key = `${r.date}|${r.start_time}|${r.end_time}`;
    if (!groups.has(key)) groups.set(key, { date: r.date, start: timeToMinutes(r.start_time), end: timeToMinutes(r.end_time), items: [] });
    groups.get(key).items.push(r);
  }
  const anchors = moved ? [moved] : [], flexible = [];
  for (const group of groups.values()) {
    if (group.items.some(r => wanted.has(Number(r.id)))) continue;
    const past = group.date < today || (group.date === today && group.start <= clock.nowMinutes);
    if (past) continue;
    if (group.items.some(r => r.fixed || r.completed)) anchors.push(group);
    else flexible.push(group);
  }
  // Reserve fixed blocks and breaks around them, and deduct their study
  // minutes from the day's target. Past blocks are outside the future slots.
  const reserved = new Map();
  for (const anchor of anchors) {
    const day = dateIndex.get(anchor.date);
    if (day == null) throw new Error('A fixed session falls outside the planning window.');
    if (!slots.some(s => s.dayIndex === day && anchor.start >= s.startMinutes && anchor.end <= s.endMinutes)) {
      throw new Error('A fixed session is outside available time. Change that session or availability first.');
    }
    const list = reserved.get(day) || [];
    if (list.some(r => anchor.start < r.end && anchor.end > r.start)) throw new Error('Fixed sessions overlap.');
    list.push(anchor); reserved.set(day, list);
  }
  const free = [];
  for (const slot of slots) {
    const anchorsHere = reserved.get(slot.dayIndex) || [];
    const used = anchorsHere.reduce((n, r) => n + r.end - r.start, 0);
    const dailyTarget = slot.dailyTarget - used;
    if (dailyTarget < 0) throw new Error('Fixed sessions exceed the daily study target.');
    let pieces = [{ start: slot.startMinutes, end: slot.endMinutes }];
    for (const anchor of anchorsHere) {
      const gap = preferences.break_length || 0;
      const blockedStart = anchor.start - gap, blockedEnd = anchor.end + gap;
      pieces = pieces.flatMap(p => p.end <= blockedStart || p.start >= blockedEnd ? [p] : [
        { start: p.start, end: Math.min(p.end, blockedStart) },
        { start: Math.max(p.start, blockedEnd), end: p.end }
      ].filter(x => x.end > x.start));
    }
    free.push(...pieces.map(p => ({ ...p, day: slot.dayIndex, target: dailyTarget })));
  }
  free.sort((a, b) => a.day - b.day || a.start - b.start);
  const usedByDay = new Map();
  const changes = [];
  flexible.sort((a, b) => a.date.localeCompare(b.date) || a.start - b.start);
  for (const group of flexible) {
    const duration = group.end - group.start;
    const slot = free.find(s => s.end - s.start >= duration && (usedByDay.get(s.day) || 0) + duration <= s.target);
    if (!slot) throw new Error('The remaining sessions do not fit the available time and daily targets.');
    const date = dateByDayIndex.get(slot.day);
    changes.push({ ids: group.items.map(r => r.id), date, start_time: minutesToTime(slot.start), end_time: minutesToTime(slot.start + duration), fixed: false });
    usedByDay.set(slot.day, (usedByDay.get(slot.day) || 0) + duration);
    slot.start += duration + (preferences.break_length || 0);
  }
  if (moved) changes.push({ ids, date: move.date, start_time: move.start_time, end_time: move.end_time, fixed: true });
  return changes;
}

function planReflow(rows, preferences, clock) {
  return planMove(rows, [], null, preferences, clock);
}

function slotsAroundHeld(slots, heldRows, dateByDayIndex, breakMinutes = 0) {
  const indexByDate = new Map([...dateByDayIndex].map(([i, date]) => [date, i]));
  const blocks = new Map();
  for (const row of heldRows) {
    const key = `${row.date}|${row.start_time}|${row.end_time}`;
    if (!blocks.has(key)) blocks.set(key, { date: row.date, start: timeToMinutes(row.start_time), end: timeToMinutes(row.end_time) });
  }
  const byDay = new Map();
  for (const block of blocks.values()) {
    const index = indexByDate.get(block.date);
    if (index == null) continue;
    const list = byDay.get(index) || [];
    list.push(block); byDay.set(index, list);
  }
  const result = [];
  for (const slot of slots) {
    const held = byDay.get(slot.dayIndex) || [];
    const used = held.reduce((n, b) => n + b.end - b.start, 0);
    const target = Math.max(0, slot.dailyTarget - used);
    let pieces = [{ start: slot.startMinutes, end: slot.endMinutes }];
    for (const block of held) {
      pieces = pieces.flatMap(p => p.end <= block.start - breakMinutes || p.start >= block.end + breakMinutes ? [p] : [
        { start: p.start, end: Math.min(p.end, block.start - breakMinutes) },
        { start: Math.max(p.start, block.end + breakMinutes), end: p.end }
      ].filter(x => x.end > x.start));
    }
    result.push(...pieces.map(p => ({ ...slot, startMinutes: p.start, endMinutes: p.end, dailyTarget: target })).filter(p => p.dailyTarget > 0));
  }
  return result;
}

module.exports = { planMove, planReflow, slotsAroundHeld };
