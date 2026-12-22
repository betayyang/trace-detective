const state = {
  replayMode: false,
  replayData: null,
  scenarios: [],
  currentScenario: null,
  currentTrigger: null,
  currentWaterfall: null,
  sessionId: `sess_${Date.now().toString(36)}`,
  v1Totals: { in: 0, out: 0, ms: 0, calls: 0, payload: 0 },
  v2Totals: { in: 0, out: 0, ms: 0, calls: 0, payload: 0 },
};

const els = {
  replayBadge: document.getElementById('replayBadge'),
  sentryBadge: document.getElementById('sentryBadge'),
  modelBadge: document.getElementById('modelBadge'),
  scenarioSelect: document.getElementById('scenarioSelect'),
  triggerOnlyBtn: document.getElementById('triggerOnlyBtn'),
  compareBtn: document.getElementById('compareBtn'),
  statusBanner: document.getElementById('statusBanner'),
  traceMeta: document.getElementById('traceMeta'),
  payloadBadge: document.getElementById('payloadBadge'),
  completenessAlert: document.getElementById('completenessAlert'),
  primaryWaterfall: document.getElementById('primaryWaterfall'),
  relatedTracesContainer: document.getElementById('relatedTracesContainer'),
  logsCount: document.getElementById('logsCount'),
  logsList: document.getElementById('logsList'),
  kpiStrip: document.getElementById('kpiStrip'),
  v1Status: document.getElementById('v1Status'),
  v2Status: document.getElementById('v2Status'),
  v1Metrics: document.getElementById('v1Metrics'),
  v2Metrics: document.getElementById('v2Metrics'),
  v1Thread: document.getElementById('v1Thread'),
  v2Thread: document.getElementById('v2Thread'),
  followUpChips: document.getElementById('followUpChips'),
  followUpForm: document.getElementById('followUpForm'),
  followUpInput: document.getElementById('followUpInput'),
  sendFollowUpBtn: document.getElementById('sendFollowUpBtn'),
  resetSessionBtn: document.getElementById('resetSessionBtn'),
  spanDialog: document.getElementById('spanDialog'),
  spanDialogTitle: document.getElementById('spanDialogTitle'),
  spanDialogBody: document.getElementById('spanDialogBody'),
  spanDialogClose: document.getElementById('spanDialogClose'),
  replayBar: document.getElementById('replayBar'),
  datasetSelect: document.getElementById('datasetSelect'),
  repeatSelect: document.getElementById('repeatSelect'),
  leftVariantSelect: document.getElementById('leftVariantSelect'),
  rightVariantSelect: document.getElementById('rightVariantSelect'),
  datasetNote: document.getElementById('datasetNote'),
  matrixSummary: document.getElementById('matrixSummary'),
  matrixSummaryBody: document.getElementById('matrixSummaryBody'),
  compareHeading: document.getElementById('compareHeading'),
  v1Tag: document.getElementById('v1Tag'),
  v1Name: document.getElementById('v1Name'),
  v1Note: document.getElementById('v1Note'),
  v2Tag: document.getElementById('v2Tag'),
  v2Name: document.getElementById('v2Name'),
  v2Note: document.getElementById('v2Note'),
};

const VARIANT_INFO = {
  v1: { tag: 'v1 · BEFORE', note: 'Raw verbose OTLP JSON · No integrity audit · No cross-trace search · Generic prompt' },
  v2: { tag: 'v2 · AFTER', note: 'Trace summary + integrity audit · Cross-trace search · Protocol prompt · Turn compaction · Loop guard' },
  'v2-no-integrity': { tag: 'ABLATION', note: 'v2 without the integrity audit (summaries carry no integrity object). Prompt unchanged.' },
  'v2-no-correlation': { tag: 'ABLATION', note: 'v2 without find_related_traces and the order_id / level log filters. Known harness bug: those filters are silently dropped, so such a query returns every log in the store.' },
  'v2-no-protocol': { tag: 'ABLATION', note: 'v2 tools with a generic prompt instead of the branching protocol.' },
  'v2-no-compaction': { tag: 'ABLATION', note: 'v2 without turn compaction and the [ACTIVE_TRACE_ID] anchor.' },
  'v2-no-guard': { tag: 'ABLATION', note: 'v2 without ToolLoopGuard (no empty-result circuit breaker).' },
};

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInlineMarkdown(escapedLine) {
  return escapedLine
    .replace(/`([^`]+)`/g, '<code class="md-code">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

function renderSafeMarkdown(rawText) {
  const escaped = esc(rawText || '(empty)');
  const lines = escaped.split(/\r?\n/);
  const out = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      continue;
    }
    if (/^---+$/.test(trimmed)) {
      closeList();
      out.push('<hr class="md-hr" />');
      continue;
    }
    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      closeList();
      out.push(`<div class="md-h">${formatInlineMarkdown(heading[2])}</div>`);
      continue;
    }
    const bullet = trimmed.match(/^(?:[-*]|\d+\.)\s+(.+)$/);
    if (bullet) {
      if (!inList) {
        out.push('<ul class="md-ul">');
        inList = true;
      }
      out.push(`<li>${formatInlineMarkdown(bullet[1])}</li>`);
      continue;
    }
    closeList();
    out.push(`<p class="md-p">${formatInlineMarkdown(trimmed)}</p>`);
  }
  closeList();
  return out.join('');
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function showBanner(msg, isError = false) {
  els.statusBanner.textContent = msg;
  els.statusBanner.classList.toggle('error', isError);
  els.statusBanner.classList.remove('hidden');
}

function hideBanner() {
  els.statusBanner.classList.add('hidden');
}

function svcClass(service) {
  if (service.includes('order')) return 'svc-order';
  if (service.includes('payment') || service.includes('refund')) return 'svc-payment';
  if (service.includes('worker')) return 'svc-worker';
  return '';
}

function openSpanDialog(span) {
  els.spanDialogTitle.textContent = `${span.serviceName} · ${span.name}`;
  els.spanDialogBody.textContent = JSON.stringify(span, null, 2);
  els.spanDialog.showModal();
}

function renderTraceSection(traceObj, opts = {}) {
  const spans = traceObj.spans || [];
  if (spans.length === 0) return document.createElement('div');
  const minStart = Math.min(...spans.map((s) => s.startTimeMs));
  const maxEnd = Math.max(...spans.map((s) => s.endTimeMs));
  const totalDur = Math.max(1, maxEnd - minStart);
  const gaps = opts.gaps || [];

  const wrapper = document.createElement('div');
  const header = document.createElement('div');
  header.className = 'wf-trace-label';
  header.innerHTML = `<span>${esc(opts.label || 'Primary Trace')}: <strong>${esc(traceObj.traceId)}</strong></span><span>${spans.length} spans · ${Math.round(totalDur)} ms</span>`;
  wrapper.appendChild(header);

  for (const span of spans) {
    const startPct = Math.max(0, ((span.startTimeMs - minStart) / totalDur) * 100);
    const widthPct = Math.max(1.5, ((span.endTimeMs - span.startTimeMs) / totalDur) * 100);
    const isError = span.status?.code === 'ERROR';
    const matchingGap = gaps.find((g) => g.parentSpanId === span.spanId);

    const row = document.createElement('button');
    row.type = 'button';
    row.className = `wf-row${isError ? ' is-error' : ''}`;
    row.addEventListener('click', () => openSpanDialog(span));

    const nameCell = document.createElement('div');
    nameCell.className = 'wf-name';
    nameCell.innerHTML = `<span class="wf-svc ${svcClass(span.serviceName)}">${esc(span.serviceName)}</span>${esc(span.name)}`;
    row.appendChild(nameCell);

    const track = document.createElement('div');
    track.className = 'wf-track';
    const bar = document.createElement('div');
    bar.className = `wf-bar${isError ? ' is-error' : ''}`;
    bar.style.left = `${startPct}%`;
    bar.style.width = `${Math.min(100 - startPct, widthPct)}%`;
    track.appendChild(bar);

    if (matchingGap) {
      const gapStartPct = Math.max(0, (matchingGap.gapStartOffsetMs / totalDur) * 100);
      const gapWidthPct = Math.max(3, (matchingGap.gapDurationMs / totalDur) * 100);
      const gapEl = document.createElement('div');
      gapEl.className = 'wf-gap';
      gapEl.style.left = `${gapStartPct}%`;
      gapEl.style.width = `${Math.min(100 - gapStartPct, gapWidthPct)}%`;
      gapEl.title = matchingGap.reason;
      track.appendChild(gapEl);
    }

    const dur = document.createElement('span');
    dur.className = 'wf-dur';
    dur.textContent = `${Math.round(span.durationMs)} ms`;
    track.appendChild(dur);
    row.appendChild(track);
    wrapper.appendChild(row);

    if (matchingGap) {
      const note = document.createElement('div');
      note.className = 'wf-gap-note';
      note.textContent = `Missing span gap (${matchingGap.gapDurationMs}ms): ${matchingGap.reason}`;
      wrapper.appendChild(note);
    }
  }

  return wrapper;
}

function renderWaterfall(wf) {
  state.currentWaterfall = wf;
  const p = wf.primaryTrace;
  els.traceMeta.textContent = `order.id=${p.summary.businessKeys['order.id'] || 'n/a'} · ${p.summary.spanCount} spans · ${p.summary.totalDurationMs}ms`;
  els.payloadBadge.textContent = `raw ${fmtBytes(p.rawBytes)} → summary ${fmtBytes(p.summaryBytes)} (-${Math.round((1 - p.summaryBytes / Math.max(1, p.rawBytes)) * 100)}%)`;
  els.payloadBadge.classList.remove('hidden');

  const items = [...p.completeness.warnings];
  // Gaps with an expected peer are already summarized in warnings; list the rest so the count matches the waterfall.
  for (const gap of p.completeness.unexplainedTimeGaps || []) {
    if (!gap.expectedDownstreamHint) {
      items.push(`Unexplained ${gap.gapDurationMs}ms gap in ${gap.parentService} (${gap.parentSpanName}): no child span covers that window, so a downstream span may have been dropped.`);
    }
  }
  for (const rel of wf.relatedTraces) {
    if (rel.isAsyncOrphan) {
      items.push(`Disconnected async trace found (${rel.traceId.slice(0, 12)}…) with ${rel.summary.errorCount} error span(s) — no parent span in this trace; found by order.id or messaging.message.id.`);
    }
  }

  // A complete trace whose related traces are ordinary (e.g. the next turn's trace) is still healthy: no "Warnings (0)" box.
  if (p.completeness.isComplete && items.length === 0) {
    els.completenessAlert.className = 'alert-box ok';
    els.completenessAlert.innerHTML = `<strong>Trace Integrity OK</strong>No dangling parent references, missing downstream gaps, or broken async links detected.`;
    els.completenessAlert.classList.remove('hidden');
  } else {
    els.completenessAlert.className = 'alert-box';
    els.completenessAlert.innerHTML = `<strong>Completeness Audit Warnings (${items.length})</strong><ul>${items.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>`;
    els.completenessAlert.classList.remove('hidden');
  }

  els.primaryWaterfall.innerHTML = '';
  els.primaryWaterfall.appendChild(
    renderTraceSection(p, { label: 'Primary Trace', gaps: p.completeness.unexplainedTimeGaps }),
  );

  if (wf.relatedTraces.length > 0) {
    els.relatedTracesContainer.innerHTML = '';
    for (const rel of wf.relatedTraces) {
      const banner = document.createElement('div');
      banner.className = 'related-banner';
      const hasLink = (rel.spans || []).some((sp) => (sp.links || []).length > 0);
      banner.textContent = !rel.isAsyncOrphan
        ? 'Second trace in multi-turn conversation:'
        : hasLink
          ? 'Linked consumer trace — new trace with a span link back to the producer:'
          : 'Broken traceparent — orphan async trace, found only by a business key (order.id / messaging.message.id):';
      els.relatedTracesContainer.appendChild(banner);
      els.relatedTracesContainer.appendChild(
        renderTraceSection(rel, { label: rel.isAsyncOrphan ? 'Orphan Trace' : 'Trace B' }),
      );
    }
    els.relatedTracesContainer.classList.remove('hidden');
  } else {
    els.relatedTracesContainer.classList.add('hidden');
  }

  const logs = wf.logs || [];
  els.logsCount.textContent = String(logs.length);
  els.logsList.innerHTML = logs.length === 0
    ? '<div class="log-item">No matching logs recorded.</div>'
    : logs.map((l) => `<div class="log-item ${esc(l.level)}"><strong>[${esc(l.level)}] ${esc(l.service)}</strong>: ${esc(l.message)}</div>`).join('');
}

function resetColumns() {
  state.v1Totals = { in: 0, out: 0, ms: 0, calls: 0, payload: 0 };
  state.v2Totals = { in: 0, out: 0, ms: 0, calls: 0, payload: 0 };
  els.v1Thread.innerHTML = '';
  els.v2Thread.innerHTML = '';
  els.v1Metrics.innerHTML = '';
  els.v2Metrics.innerHTML = '';
  els.v1Status.textContent = 'Idle';
  els.v2Status.textContent = 'Idle';
  els.kpiStrip.classList.add('hidden');
}

function updateMetrics(mode) {
  const t = mode === 'v1' ? state.v1Totals : state.v2Totals;
  const target = mode === 'v1' ? els.v1Metrics : els.v2Metrics;
  target.innerHTML = [
    `<span class="metric-chip">in: ${t.in.toLocaleString()}</span>`,
    `<span class="metric-chip">out: ${t.out.toLocaleString()}</span>`,
    `<span class="metric-chip">tools: ${t.calls} (${fmtBytes(t.payload)})</span>`,
    `<span class="metric-chip">${t.ms} ms</span>`,
  ].join('');

  if (state.v1Totals.in > 0 && state.v2Totals.in > 0) {
    const tokenDelta = Math.round(((state.v2Totals.in - state.v1Totals.in) / Math.max(1, state.v1Totals.in)) * 100);
    const payloadDelta = Math.round(((state.v2Totals.payload - state.v1Totals.payload) / Math.max(1, state.v1Totals.payload)) * 100);
    els.kpiStrip.innerHTML = [
      `<div class="kpi-card"><div class="kpi-label">Input Tokens</div><div class="kpi-val ${tokenDelta <= 0 ? 'good' : 'bad'}">${tokenDelta > 0 ? '+' : ''}${tokenDelta}%</div></div>`,
      `<div class="kpi-card"><div class="kpi-label">Tool Payload</div><div class="kpi-val ${payloadDelta <= 0 ? 'good' : 'bad'}">${payloadDelta > 0 ? '+' : ''}${payloadDelta}%</div></div>`,
      `<div class="kpi-card"><div class="kpi-label">Tool Calls</div><div class="kpi-val">${state.v1Totals.calls} → ${state.v2Totals.calls}</div></div>`,
      `<div class="kpi-card"><div class="kpi-label">Latency Δ</div><div class="kpi-val">${state.v2Totals.ms - state.v1Totals.ms >= 0 ? '+' : ''}${state.v2Totals.ms - state.v1Totals.ms} ms</div></div>`,
    ].join('');
    els.kpiStrip.classList.remove('hidden');
  }
}

function appendUserMessage(mode, text) {
  const thread = mode === 'v1' ? els.v1Thread : els.v2Thread;
  const el = document.createElement('div');
  el.className = 'msg msg-user';
  el.textContent = text;
  thread.appendChild(el);
}

function appendAgentResponse(mode, res) {
  const totals = mode === 'v1' ? state.v1Totals : state.v2Totals;
  const payloadSum = (res.toolCalls || []).reduce((acc, tc) => acc + (tc.resultBytes || 0), 0);
  totals.in += res.usage?.inputTokens || 0;
  totals.out += res.usage?.outputTokens || 0;
  totals.ms += res.durationMs || 0;
  totals.calls += (res.toolCalls || []).length;
  totals.payload += payloadSum;
  updateMetrics(mode);

  const thread = mode === 'v1' ? els.v1Thread : els.v2Thread;
  const el = document.createElement('div');
  el.className = 'msg';

  const verdict = document.createElement('div');
  verdict.className = 'msg-verdict';
  const culpritBad = !res.suspectedService || res.suspectedService === 'unknown';
  const empties = (res.toolCalls || []).filter((tc) => tc.resultCount === 0).length;
  verdict.innerHTML = `<span class="metric-chip ${culpritBad ? 'chip-err' : 'chip-ok'}">culprit: <strong>${esc(res.suspectedService)}</strong></span><span class="metric-chip">turn #${res.turnNumber}</span><span class="metric-chip">in ${(res.usage?.inputTokens || 0).toLocaleString()} / out ${(res.usage?.outputTokens || 0).toLocaleString()}</span>`
    + (empties ? `<span class="metric-chip chip-warn" title="tool.result_count = 0 on a 200 OK tool call">empty results: ${empties}</span>` : '')
    + (res.guardTripped ? '<span class="metric-chip chip-err">loop guard tripped</span>' : '')
    + (res.maxStepsExceeded ? '<span class="metric-chip chip-err">step cap hit</span>' : '');
  el.appendChild(verdict);

  const answer = document.createElement('div');
  answer.className = 'msg-answer';
  answer.innerHTML = renderSafeMarkdown(res.answer || '(empty)');
  el.appendChild(answer);

  if (res.toolCalls?.length) {
    const details = document.createElement('details');
    details.className = 'tools-accordion';
    details.innerHTML = `<summary>${res.toolCalls.length} tool call(s) · ${fmtBytes(payloadSum)}</summary>` +
      res.toolCalls.map((tc) => `
        <div class="tool-step${tc.isError ? ' is-error' : ''}">
          <div class="tool-step-head"><span>${esc(tc.name)}</span><span>${fmtBytes(tc.resultBytes)} · ${tc.durationMs}ms${tc.resultCount != null ? ` · ${tc.resultCount} result(s)` : ''}</span></div>
          <div>args: ${esc(JSON.stringify(tc.args))}</div>
          <div>result: ${esc(tc.resultPreview)}</div>
        </div>
      `).join('');
    el.appendChild(details);
  }

  thread.appendChild(el);
  thread.scrollTop = thread.scrollHeight;
}

function renderFollowUpChips(prompts) {
  els.followUpChips.innerHTML = '';
  for (const p of prompts || []) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.textContent = p;
    btn.addEventListener('click', () => {
      els.followUpInput.value = p;
      els.followUpInput.focus();
    });
    els.followUpChips.appendChild(btn);
  }
}

function populateScenarioSelect(scenarios) {
  const groups = [
    ['missing-span', 'Class A · Tail-Sampling Missing Span'],
    ['broken-async', 'Class B · Broken Async traceparent'],
    ['multi-turn', 'Class C · Multi-Turn Conversations'],
    ['healthy', 'Class D · Healthy Controls'],
  ];
  const previous = els.scenarioSelect.value;
  els.scenarioSelect.innerHTML = '';
  const addGroup = (label, list) => {
    if (!list.length) return;
    const og = document.createElement('optgroup');
    og.label = label;
    for (const item of list) {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = item.label;
      og.appendChild(opt);
    }
    els.scenarioSelect.appendChild(og);
  };
  const core = scenarios.filter((s) => (s.suite || 'core') === 'core');
  for (const [cls, label] of groups) {
    addGroup(label, core
      .filter((s) => s.failureClass === cls)
      .map((s) => ({ id: s.id, label: s.isShowcase && !state.replayMode ? `★ ${s.shortLabel}` : s.shortLabel })));
  }
  addGroup('Held-out · written after the code freeze († = co-designed with the detector)', scenarios
    .filter((s) => s.suite === 'heldout')
    .map((s) => ({ id: s.id, label: `${s.shortLabel}${s.coDesigned ? ' †' : ''}` })));
  if (previous && scenarios.some((s) => s.id === previous)) els.scenarioSelect.value = previous;
}

function fillSelect(select, options, preferred) {
  select.innerHTML = options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
  if (preferred != null && options.some((o) => String(o.value) === String(preferred))) select.value = String(preferred);
}

function currentDataset() {
  const data = state.replayData;
  return data.datasets.find((d) => d.id === els.datasetSelect.value) || data.datasets[0];
}

function renderMatrixSummary(ds) {
  const cell = (s, key) => (s ? `${s[key]}/${s.n}` : '—');
  const rows = ds.variants.map((v) => {
    const c = ds.summary[v]?.core;
    const h = ds.summary[v]?.heldout;
    return `<tr><td><code>${esc(v)}</code></td><td>${cell(c, 'strict')}</td><td>${cell(c, 'lenient')}</td><td>${cell(h, 'strict')}</td>`
      + `<td>${c ? c.avgInputTokens.toLocaleString() : '—'}</td><td>${c ? `${(c.p50DurationMs / 1000).toFixed(1)} s` : '—'}</td></tr>`;
  }).join('');
  els.matrixSummaryBody.innerHTML = `<table class="matrix-table"><thead><tr><th>Variant</th><th>Core strict</th><th>Core lenient</th><th>Held-out strict</th><th>Core avg input tok</th><th>Core p50</th></tr></thead><tbody>${rows}</tbody></table>`
    + `<p class="matrix-foot">Strict: the parsed "Suspected root cause service" must be an accepted service. Lenient: an accepted service named anywhere in the answer. Held-out is always strict. Commit <code>${esc(ds.commit)}</code> · ${esc(ds.model)} · store reset ${esc(ds.storeIsolation)}.</p>`;
  els.matrixSummary.classList.remove('hidden');
}

function setColumnHeader(side, variant) {
  const info = VARIANT_INFO[variant] || { tag: variant, note: '' };
  els[`${side}Tag`].textContent = info.tag;
  els[`${side}Name`].textContent = `TraceDetective-${variant}`;
  els[`${side}Note`].textContent = info.note;
}

function verdictText(run) {
  if (!run) return 'Not run';
  if (run.error) return 'Error';
  if (run.passedStrict) return 'Pass (strict)';
  return run.passed ? 'Fail (strict) · lenient pass' : 'Fail';
}

function onDatasetChange() {
  const ds = currentDataset();
  const variants = ds.variants.map((v) => ({ value: v, label: v }));
  const left = els.leftVariantSelect.value;
  const right = els.rightVariantSelect.value;
  fillSelect(els.leftVariantSelect, variants, ds.variants.includes(left) ? left : ds.variants[0]);
  fillSelect(els.rightVariantSelect, variants, ds.variants.includes(right) ? right : ds.variants[Math.min(1, ds.variants.length - 1)]);
  fillSelect(
    els.repeatSelect,
    Array.from({ length: ds.repeats }, (_, i) => ({ value: i + 1, label: `#${i + 1} of ${ds.repeats}` })),
    els.repeatSelect.value,
  );
  els.datasetNote.textContent = ds.note;
  els.modelBadge.textContent = `Model: ${ds.model}`;
  populateScenarioSelect(state.replayData.scenarios.filter((s) => ds.runs[s.id]));
  renderMatrixSummary(ds);
  loadReplayCase();
}

async function loadReplayIfAvailable() {
  try {
    const res = await fetch('./replay-data.json');
    if (!res.ok) return false;
    const data = await res.json();
    if (data.format !== 2 || !Array.isArray(data.datasets) || data.datasets.length === 0) return false;
    state.replayMode = true;
    state.replayData = data;
    els.replayBadge.classList.remove('hidden');
    els.replayBar.classList.remove('hidden');
    els.sentryBadge.textContent = 'Sentry: recorded';
    els.sentryBadge.classList.add('pill-ok');
    els.compareBtn.textContent = 'Reload Recorded Run';
    els.triggerOnlyBtn.classList.add('hidden');
    els.resetSessionBtn.classList.add('hidden');
    els.sendFollowUpBtn.disabled = true;
    els.followUpInput.disabled = true;
    els.followUpInput.placeholder = 'Static replay mode — showing recorded eval runs.';
    fillSelect(els.datasetSelect, data.datasets.map((d) => ({ value: d.id, label: d.label })), data.datasets[0].id);
    onDatasetChange();
    return true;
  } catch {
    return false;
  }
}

function loadReplayCase() {
  const ds = currentDataset();
  const scenarioId = els.scenarioSelect.value;
  const sc = state.replayData.scenarios.find((s) => s.id === scenarioId);
  if (!sc) return;
  const repeat = Number(els.repeatSelect.value || 1);
  const sides = [['v1', els.leftVariantSelect.value], ['v2', els.rightVariantSelect.value]];
  resetColumns();
  const wf = ds.waterfalls?.[scenarioId] || sc.waterfall;
  if (wf) renderWaterfall(wf);
  els.compareHeading.textContent = `Agent Comparison: ${sides[0][1]} vs ${sides[1][1]}`;
  for (const [side, variant] of sides) {
    setColumnHeader(side, variant);
    const run = ds.runs[scenarioId]?.[variant]?.[repeat - 1];
    for (const t of run?.turns || []) {
      appendUserMessage(side, t.prompt);
      appendAgentResponse(side, t.response);
    }
    els[`${side}Status`].textContent = verdictText(run);
    els[`${side}Thread`].scrollTop = 0;
  }
  const tally = (variant) => {
    const rs = (ds.runs[scenarioId]?.[variant] || []).filter(Boolean);
    return `${variant} ${rs.filter((r) => r.passedStrict).length}/${rs.length}`;
  };
  showBanner(
    `Ground truth: ${sc.groundTruthSummary} · Strict passes across repeats: ${tally(sides[0][1])}, ${tally(sides[1][1])}`
    + `${sc.coDesigned ? ' · † co-designed with the detector, not an independent probe' : ''} · ${ds.waterfallNote}`,
  );
}

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function triggerCurrentScenario() {
  const id = els.scenarioSelect.value;
  hideBanner();
  const trigger = await fetchJson(`/api/scenarios/${encodeURIComponent(id)}/trigger`, { method: 'POST' });
  state.currentTrigger = trigger;
  const qs = new URLSearchParams();
  if (trigger.secondaryTraceId) qs.set('secondaryTraceId', trigger.secondaryTraceId);
  if (trigger.orderId) qs.set('orderId', trigger.orderId);
  const wf = await fetchJson(`/api/traces/${encodeURIComponent(trigger.traceId)}/waterfall?${qs.toString()}`);
  renderWaterfall(wf);
  renderFollowUpChips(trigger.followUpPrompts);
  return trigger;
}

async function runCompareMessage(message, { resetBefore = false, traceId, orderId } = {}) {
  els.v1Status.textContent = 'Running…';
  els.v2Status.textContent = 'Running…';
  els.compareBtn.disabled = true;
  els.sendFollowUpBtn.disabled = true;
  appendUserMessage('v1', message);
  appendUserMessage('v2', message);

  try {
    const data = await fetchJson('/api/compare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: state.sessionId,
        message,
        traceId,
        orderId,
        resetBefore,
      }),
    });
    appendAgentResponse('v1', data.v1);
    appendAgentResponse('v2', data.v2);
    els.v1Status.textContent = `Done (${data.v1.durationMs}ms)`;
    els.v2Status.textContent = `Done (${data.v2.durationMs}ms)`;
  } catch (err) {
    els.v1Status.textContent = 'Error';
    els.v2Status.textContent = 'Error';
    showBanner(`Diagnosis failed: ${err.message}`, true);
  } finally {
    els.compareBtn.disabled = false;
    els.sendFollowUpBtn.disabled = false;
  }
}

async function init() {
  els.spanDialogClose.addEventListener('click', () => els.spanDialog.close());

  try {
    const health = await fetchJson('/api/health');
    els.sentryBadge.textContent = health.sentryEnabled ? 'Sentry: connected' : 'Sentry: no DSN';
    els.sentryBadge.classList.add(health.sentryEnabled ? 'pill-ok' : 'pill-amber');
    els.modelBadge.textContent = `Model: ${health.model}`;

    if (!health.dashscopeConfigured) {
      showBanner('DASHSCOPE_API_KEY is not set yet. You can still trigger & inspect real OTel waterfalls now — fill .env to run live v1 vs v2 diagnosis.');
    }

    const { scenarios } = await fetchJson('/api/scenarios');
    state.scenarios = scenarios;
    populateScenarioSelect(scenarios);
  } catch {
    const loadedReplay = await loadReplayIfAvailable();
    if (!loadedReplay) {
      showBanner('Backend API unreachable and no replay-data.json found.', true);
      return;
    }
    els.scenarioSelect.addEventListener('change', () => loadReplayCase());
    els.compareBtn.addEventListener('click', () => loadReplayCase());
    els.datasetSelect.addEventListener('change', () => onDatasetChange());
    for (const sel of [els.repeatSelect, els.leftVariantSelect, els.rightVariantSelect]) {
      sel.addEventListener('change', () => loadReplayCase());
    }
    return;
  }

  els.triggerOnlyBtn.addEventListener('click', async () => {
    try {
      els.triggerOnlyBtn.disabled = true;
      await triggerCurrentScenario();
    } catch (err) {
      showBanner(`Failed to trigger scenario: ${err.message}`, true);
    } finally {
      els.triggerOnlyBtn.disabled = false;
    }
  });

  els.compareBtn.addEventListener('click', async () => {
    if (state.replayMode) {
      loadReplayCase();
      return;
    }
    state.sessionId = `sess_${Date.now().toString(36)}`;
    resetColumns();
    try {
      const trigger = await triggerCurrentScenario();
      await runCompareMessage(trigger.prompt, {
        resetBefore: true,
        traceId: trigger.traceId,
        orderId: trigger.orderId,
      });
    } catch (err) {
      showBanner(`Compare failed: ${err.message}`, true);
    }
  });

  els.followUpForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const msg = els.followUpInput.value.trim();
    if (!msg) return;
    els.followUpInput.value = '';
    await runCompareMessage(msg);
  });

  els.resetSessionBtn.addEventListener('click', async () => {
    if (state.replayMode) return;
    await fetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/reset`, { method: 'POST' });
    state.sessionId = `sess_${Date.now().toString(36)}`;
    resetColumns();
  });

  els.scenarioSelect.addEventListener('change', () => {
    if (state.replayMode) loadReplayCase();
  });
}

init();
