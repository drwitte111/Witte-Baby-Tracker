// Stats: daily rhythm, sleep, feeds and diapers over a chosen window.
import { db } from '../db.js';
import { T, byDay, sleepSecondsPerDay, summarizeDay, feedSeconds, sleepSeconds } from '../model.js';
import { DAY, startOfDay, endOfDay, dur, time, dateLong } from '../format.js';
import { esc, icon } from '../ui.js';
import { barChart, stackedBarChart, rhythmChart, sleepMapChart, vizCard } from '../charts.js';

let days = 7;
const RANGES = [7, 14, 30];

/* ---- sleep map: its own window, remembered across visits ---- */
const MAP_RANGES = [
  { key: '2w', chip: '2 wk', days: 14, title: 'Two weeks' },
  { key: '1m', chip: '1 mo', days: 30, title: 'A month' },
  { key: '3m', chip: '3 mo', days: 91, title: 'Three months' },
  { key: '6m', chip: '6 mo', days: 182, title: 'Six months' },
  { key: 'all', chip: 'All', days: 0, title: 'Every day' },
];
let mapRange = localStorage.getItem('statsMapRange') || '1m';

async function sleepMapCard(ctx, now) {
  const choice = MAP_RANGES.find(r => r.key === mapRange) || MAP_RANGES[1];
  const birth = ctx.state.profile?.birth ?? null;
  const today = startOfDay(now);
  let from;
  if (choice.days) { const d = new Date(today); d.setDate(d.getDate() - (choice.days - 1)); from = d.getTime(); }
  else {
    const all = await db.all();                                             // newest first; the last one is the oldest entry
    const first = all[all.length - 1] || null;
    const candidates = [birth, first?.start].filter(Boolean);
    from = candidates.length ? startOfDay(Math.min(...candidates)) : today;
  }
  const raw = await db.ofType(T.SLEEP, from - 36 * 3600 * 1000, now + 1);
  const live = ctx.state.activeSleep ? [{ type: T.SLEEP, id: 'live', start: ctx.state.activeSleep.start, end: null }] : [];
  const sleeps = raw.filter(e => e.end).concat(live);
  const anyDay = new Set((await db.range(from, now + 1)).map(e => startOfDay(e.start)));

  const rows = [];
  for (let t = from, i = 0; t <= today && i < 2000; i++) {
    const dayStart = t, dayEnd = endOfDay(t), len = dayEnd - dayStart;
    const hours = ms => Math.max(0, Math.min(24, (ms - dayStart) / len * 24));
    const blocks = [];
    let asleep = 0;
    for (const s of sleeps) {
      const sEnd = s.end || now;
      if (s.start >= dayEnd || sEnd <= dayStart) continue;
      const a = Math.max(s.start, dayStart), b = Math.min(sEnd, dayEnd);
      asleep += b - a;
      blocks.push({ from: hours(a), to: hours(b), tip: `${dateLong(dayStart)} · asleep ${time(s.start)}–${s.end ? time(s.end) : 'now'}` });
    }
    const hasData = anyDay.has(dayStart) || blocks.length > 0;
    rows.push({ dayStart, hasData, blocks, tip: hasData ? `${dateLong(dayStart)} · ${dur(asleep / 1000)} asleep` : `${dateLong(dayStart)} · nothing logged` });
    t = dayEnd;
  }

  // left-hand markers: months of age when we know the birthday, else calendar months; weekly dates on short ranges
  const labels = [];
  if (rows.length <= 35) {
    rows.forEach((r, i) => { if (i % 7 === 0) labels.push({ row: i, text: dateLabel(r.dayStart) }); });
  } else if (birth) {
    let lastMo = -1;
    rows.forEach((r, i) => {
      const b = new Date(birth), d = new Date(r.dayStart);
      let mo = (d.getFullYear() - b.getFullYear()) * 12 + (d.getMonth() - b.getMonth());
      if (d.getDate() < b.getDate()) mo--;
      if (mo !== lastMo) { labels.push({ row: i, text: `Month ${mo + 1}`, sub: `Day ${Math.round((r.dayStart - startOfDay(birth)) / (DAY * 1000)) + 1}` }); lastMo = mo; }
    });
  } else {
    let lastKey = '';
    rows.forEach((r, i) => {
      const d = new Date(r.dayStart), key = `${d.getFullYear()}-${d.getMonth()}`;
      if (key !== lastKey) { labels.push({ row: i, text: d.toLocaleDateString([], { month: 'short' }), sub: i ? '' : String(d.getDate()) }); lastKey = key; }
    });
  }

  const chips = MAP_RANGES.map(r => `<button class="chip" data-map-range="${r.key}" aria-pressed="${r.key === choice.key}">${r.chip}</button>`).join('');
  const title = choice.days ? `${choice.title} of sleep, one day at a time` : `${rows.length} days of sleep, one day at a time`;
  return vizCard({
    title,
    sub: `Each row is a day, midnight to midnight. ${birth ? 'Day 1 is her birthday.' : ''}`,
    build: w => sleepMapChart({ days: rows, labels, width: w }),
    legendItems: [
      { label: 'Asleep', color: 'var(--series-1)' },
      { label: 'Awake', color: 'var(--awake-fill)' },
      { label: 'Nothing logged', color: 'var(--surface-3)' },
    ],
    controls: `<div class="chips range">${chips}</div>`,
  });
}

const dayLabel = ms => new Date(ms).toLocaleDateString([], { weekday: 'narrow' });
const dateLabel = ms => new Date(ms).toLocaleDateString([], { month: 'numeric', day: 'numeric' });

export async function render(root, ctx) {
  const now = Date.now();
  const fromDate = new Date(startOfDay(now)); fromDate.setDate(fromDate.getDate() - (days - 1));   // real midnights, not 24h steps
  const from = fromDate.getTime();
  const events = await db.range(from, now + 1);
  // Sleeps that began before the window can still cover its first night.
  const earlier = await db.range(from - 36 * 3600 * 1000, from);
  const liveSleep = ctx.state.activeSleep
    ? [{ type: T.SLEEP, id: 'live', start: ctx.state.activeSleep.start, end: null }]
    : [];
  // Finished sleeps plus the timer that is actually running now; an imported
  // record that was never closed is not "still asleep".
  const sleeps = [...events, ...earlier].filter(e => e.type === T.SLEEP && e.end).concat(liveSleep);

  const buckets = byDay(events, days, now);
  const sleepPerDay = sleepSecondsPerDay(sleeps, days, now);

  const chips = RANGES.map(d =>
    `<button class="chip" data-range="${d}" aria-pressed="${days === d}">${d} days</button>`).join('');

  if (!events.length) {
    root.innerHTML = `<div class="chips">${chips}</div><p class="empty">Nothing logged in this window.</p>`;
    root.addEventListener('click', e => {
      const c = e.target.closest('[data-range]');
      if (c) { days = Number(c.dataset.range); ctx.refresh(); }
    });
    return;
  }

  /* ---- rhythm: sleep blocks + feed ticks per day ---- */
  const rhythmDays = buckets.map(b => {
    const dayStart = b.dayStart, dayEnd = endOfDay(dayStart);
    const blocks = [];
    for (const s of sleeps) {
      const sEnd = s.end || now;                       // an unfinished sleep runs to "now"
      if (s.start >= dayEnd || sEnd <= dayStart) continue;
      const from0 = Math.max(s.start, dayStart), to0 = Math.min(sEnd, dayEnd);
      const hours = ms => Math.min(24, (ms - dayStart) / (DAY * 1000) * 24);   // a 25-hour day still draws as 24
      blocks.push({
        from: hours(from0),
        to: hours(to0),
        tip: `${dateLong(dayStart)} · asleep ${time(s.start)}–${s.end ? time(s.end) : 'now'} (${dur(sleepSeconds(s) || (sEnd - s.start) / 1000)})`,
      });
    }
    const ticks = b.events.filter(e => e.type === T.FEED).map(e => ({
      at: Math.min(24, (e.start - dayStart) / (DAY * 1000) * 24),
      tip: `Feed ${time(e.start)} · ${dur(feedSeconds(e))}`,
    }));
    return { label: dateLabel(dayStart), blocks, ticks };
  });

  /* ---- per-day series ---- */
  const sleepData = buckets.map(b => {
    const s = sleepPerDay.get(b.dayStart) || { day: 0, night: 0 };
    return {
      label: dayLabel(b.dayStart),
      parts: { night: s.night / 3600, day: s.day / 3600 },
      tip: `${dateLong(b.dayStart)} · ${dur(s.night + s.day)} total (night ${dur(s.night)}, day ${dur(s.day)})`,
    };
  });

  const feedData = buckets.map(b => {
    const feeds = b.events.filter(e => e.type === T.FEED);
    const sec = feeds.reduce((a, e) => a + feedSeconds(e), 0);
    return {
      label: dayLabel(b.dayStart), value: feeds.length,
      tip: `${dateLong(b.dayStart)} · ${feeds.length} feeds · ${dur(sec)} at the breast`,
    };
  });

  const diaperData = buckets.map(b => {
    const s = summarizeDay(b.events);
    return {
      label: dayLabel(b.dayStart),
      parts: { wet: s.wet, dirty: s.dirty, both: s.both },
      tip: `${dateLong(b.dayStart)} · ${s.diapers} diapers (${s.wet} wet, ${s.dirty} dirty, ${s.both} both)`,
    };
  });

  /* ---- headline averages ---- */
  const totalSleep = sleepData.reduce((a, d) => a + d.parts.night + d.parts.day, 0);
  const totalFeeds = feedData.reduce((a, d) => a + d.value, 0);
  const totalFeedSec = buckets.reduce((a, b) => a + b.events.filter(e => e.type === T.FEED).reduce((x, e) => x + feedSeconds(e), 0), 0);
  const totalDiapers = diaperData.reduce((a, d) => a + d.parts.wet + d.parts.dirty + d.parts.both, 0);
  const longest = sleeps.reduce((best, s) => sleepSeconds(s) > (best ? sleepSeconds(best) : 0) && s.start >= from ? s : best, null);

  let html = `<div class="chips">${chips}</div>
  <section class="card tone-accent">
    <div class="card-head"><span class="chip-ico">${icon('i-stats')}</span><span class="card-title">Daily average</span><span class="meta">last ${days} days</span></div>
    <div class="grid2">
      <div class="stat tone-sleep"><b>${icon('i-sleep')}${(totalSleep / days).toFixed(1)}h</b><span>sleep per day</span></div>
      <div class="stat tone-feed"><b>${icon('i-feed')}${(totalFeeds / days).toFixed(1)}</b><span>feeds per day</span></div>
      <div class="stat tone-feed"><b>${icon('i-clock')}${dur(totalFeedSec / Math.max(1, totalFeeds))}</b><span>per feed</span></div>
      <div class="stat tone-diaper"><b>${icon('i-diaper')}${(totalDiapers / days).toFixed(1)}</b><span>diapers per day</span></div>
    </div>
    ${longest ? `<p class="sub">Longest stretch ${dur(sleepSeconds(longest))} starting ${time(longest.start)} on ${esc(dateLong(longest.start))}</p>` : ''}
  </section>`;

  html += await sleepMapCard(ctx, now);

  html += vizCard({
    title: 'Daily rhythm',
    sub: 'Blue blocks are sleep; orange ticks are feeds. Midnight to midnight.',
    build: w => rhythmChart({ days: rhythmDays, width: w }),
    legendItems: [
      { label: 'Sleep', color: 'var(--series-1)' },
      { label: 'Feed', color: 'var(--series-2)' },
    ],
  });

  html += vizCard({
    title: 'Sleep per day',
    sub: 'Night counts 7pm–7am. A night split over midnight lands on both days.',
    build: w => stackedBarChart({
      data: sleepData, width: w, fmt: v => `${v.toFixed(0)}h`,
      series: [
        { key: 'night', label: 'Night', color: 'var(--series-1)' },
        { key: 'day', label: 'Day', color: 'var(--series-2)' },
      ],
    }),
    legendItems: [
      { label: 'Night 7pm–7am', color: 'var(--series-1)' },
      { label: 'Daytime naps', color: 'var(--series-2)' },
    ],
  });

  html += vizCard({
    title: 'Feeds per day',
    build: w => barChart({ data: feedData, width: w, color: 'var(--series-2)', fmt: v => v.toFixed(0) }),
  });

  const diaperTotal = diaperData.reduce((a, d) => a + d.parts.wet + d.parts.dirty + d.parts.both, 0);
  html += diaperTotal === 0 ? `<section class="viz"><h3>Diapers per day</h3>
    <p class="viz-sub">Nothing logged in this window.</p></section>` : vizCard({
    title: 'Diapers per day',
    build: w => stackedBarChart({
      data: diaperData, width: w, fmt: v => v.toFixed(0),
      series: [
        { key: 'wet', label: 'Wet', color: 'var(--series-1)' },
        { key: 'dirty', label: 'Dirty', color: 'var(--series-2)' },
        { key: 'both', label: 'Both', color: 'var(--series-3)' },
      ],
    }),
    legendItems: [
      { label: 'Wet', color: 'var(--series-1)' },
      { label: 'Dirty', color: 'var(--series-2)' },
      { label: 'Wet + dirty', color: 'var(--series-3)' },
    ],
  });

  /* Table view: the same numbers, readable without color. */
  html += `<section class="viz"><h3>Day by day</h3>
    <table class="tbl"><thead><tr><th>Day</th><th>Sleep</th><th>Feeds</th><th>At breast</th><th>Diapers</th></tr></thead><tbody>
    ${buckets.slice().reverse().map((b, i) => {
      const idx = buckets.length - 1 - i;
      const s = sleepPerDay.get(b.dayStart) || { day: 0, night: 0 };
      const f = feedData[idx], d = diaperData[idx];
      const sec = b.events.filter(e => e.type === T.FEED).reduce((a, e) => a + feedSeconds(e), 0);
      return `<tr><td>${esc(dateLong(b.dayStart))}</td><td>${dur(s.night + s.day)}</td><td>${f.value}</td><td>${dur(sec)}</td><td>${d.parts.wet + d.parts.dirty + d.parts.both}</td></tr>`;
    }).join('')}
    </tbody></table></section>`;

  root.innerHTML = html;
  root.addEventListener('click', e => {
    const m = e.target.closest('[data-map-range]');
    if (m) { mapRange = m.dataset.mapRange; localStorage.setItem('statsMapRange', mapRange); return ctx.refresh(); }
    const c = e.target.closest('[data-range]');
    if (c) { days = Number(c.dataset.range); ctx.refresh(); }
  });
}
