const state = {
  replayMode: false,
  replayData: null,
  scenarios: [],
  currentScenario: null,
  currentTrigger: null,
  currentWaterfall: null,
  sessionId: `sess_${Date.now().toString(36)}`,
  v1Totals: { in: 0, out: 0, cost: 0, ms: 0, calls: 0, payload: 0 },
  v2Totals: { in: 0, out: 0, cost: 0, ms: 0, calls: 0, payload: 0 },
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

function fmtCost(usd) {
  if (!Number.isFinite(usd) || usd === 0) return '$0.0000';
  return `$${usd.toFixed(4)}`;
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

  if (p.completeness.isComplete && wf.relatedTraces.length === 0) {
    els.completenessAlert.className = 'alert-box ok';
    els.completenessAlert.innerHTML = `<strong>Trace Integrity OK</strong>No dangling parent references, missing downstream gaps, or broken async links detected.`;
    els.completenessAlert.classList.remove('hidden');
  } else {
    const items = [...p.completeness.warnings];
    for (const rel of wf.relatedTraces) {
      if (rel.isAsyncOrphan) {
        items.push(`Disconnected orphan async trace found (${rel.traceId.slice(0, 12)}…) with ${rel.summary.errorCount} error span(s) — linked only by order.id.`);
      }
    }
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
      banner.textContent = rel.isAsyncOrphan
        ? 'Broken traceparent — Orphan async trace linked only by order.id:'
        : 'Second trace in multi-turn conversation:';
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
  state.v1Totals = { in: 0, out: 0, cost: 0, ms: 0, calls: 0, payload: 0 };
  state.v2Totals = { in: 0, out: 0, cost: 0, ms: 0, calls: 0, payload: 0 };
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
    `<span class="metric-chip">${fmtCost(t.cost)}</span>`,
  ].join('');

  if (state.v1Totals.in > 0 && state.v2Totals.in > 0) {
    const tokenDelta = Math.round(((state.v2Totals.in - state.v1Totals.in) / Math.max(1, state.v1Totals.in)) * 100);
    const payloadDelta = Math.round(((state.v2Totals.payload - state.v1Totals.payload) / Math.max(1, state.v1Totals.payload)) * 100);
    const costDelta = Math.round(((state.v2Totals.cost - state.v1Totals.cost) / Math.max(0.000001, state.v1Totals.cost)) * 100);
    els.kpiStrip.innerHTML = [
      `<div class="kpi-card"><div class="kpi-label">Input Tokens</div><div class="kpi-val ${tokenDelta <= 0 ? 'good' : 'bad'}">${tokenDelta > 0 ? '+' : ''}${tokenDelta}%</div></div>`,
      `<div class="kpi-card"><div class="kpi-label">Tool Payload</div><div class="kpi-val ${payloadDelta <= 0 ? 'good' : 'bad'}">${payloadDelta > 0 ? '+' : ''}${payloadDelta}%</div></div>`,
      `<div class="kpi-card"><div class="kpi-label">Est. Cost</div><div class="kpi-val ${costDelta <= 0 ? 'good' : 'bad'}">${costDelta > 0 ? '+' : ''}${costDelta}%</div></div>`,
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
  totals.cost += res.usage?.estimatedCostUsd || 0;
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
  verdict.innerHTML = `<span class="metric-chip ${culpritBad ? 'chip-err' : 'chip-ok'}">culprit: <strong>${esc(res.suspectedService)}</strong></span><span class="metric-chip">turn #${res.turnNumber}</span><span class="metric-chip">in ${(res.usage?.inputTokens || 0).toLocaleString()} / out ${(res.usage?.outputTokens || 0).toLocaleString()}</span>`;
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
          <div class="tool-step-head"><span>${esc(tc.name)}</span><span>${fmtBytes(tc.resultBytes)} · ${tc.durationMs}ms</span></div>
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
  const groups = {
    'missing-span': 'Class A · Tail-Sampling Missing Span',
    'broken-async': 'Class B · Broken Async traceparent',
    'multi-turn': 'Class C · Multi-Turn Conversations',
    'healthy': 'Class D · Healthy Controls',
  };
  els.scenarioSelect.innerHTML = '';
  for (const [cls, label] of Object.entries(groups)) {
    const list = scenarios.filter((s) => s.failureClass === cls);
    if (!list.length) continue;
    const og = document.createElement('optgroup');
    og.label = label;
    for (const s of list) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.isShowcase ? `★ ${s.shortLabel}` : s.shortLabel;
      og.appendChild(opt);
    }
    els.scenarioSelect.appendChild(og);
  }
}

async function loadReplayIfAvailable() {
  try {
    const res = await fetch('./replay-data.json');
    if (!res.ok) return false;
    const data = await res.json();
    state.replayMode = true;
    state.replayData = data;
    state.scenarios = data.cases.map((c) => ({
      id: c.scenarioId,
      shortLabel: c.title,
      title: c.title,
      failureClass: c.failureClass,
      isShowcase: true,
    }));
    els.replayBadge.classList.remove('hidden');
    els.sentryBadge.textContent = 'Sentry: recorded';
    els.sentryBadge.classList.add('pill-ok');
    els.modelBadge.textContent = `Model: ${data.model || 'qwen3-32b'}`;
    els.compareBtn.textContent = 'Load Recorded Run';
    els.triggerOnlyBtn.classList.add('hidden');
    els.sendFollowUpBtn.disabled = true;
    els.followUpInput.disabled = true;
    els.followUpInput.placeholder = 'Static replay mode — showing recorded real eval runs.';
    populateScenarioSelect(state.scenarios);
    if (data.cases.length > 0) loadReplayCase(data.cases[0].scenarioId);
    return true;
  } catch {
    return false;
  }
}

function loadReplayCase(scenarioId) {
  const c = state.replayData.cases.find((x) => x.scenarioId === scenarioId);
  if (!c) return;
  resetColumns();
  if (c.waterfall) renderWaterfall(c.waterfall);
  for (const t of c.v1.turns) {
    appendUserMessage('v1', t.prompt);
    appendAgentResponse('v1', t.response);
  }
  for (const t of c.v2.turns) {
    appendUserMessage('v2', t.prompt);
    appendAgentResponse('v2', t.response);
  }
  els.v1Status.textContent = c.v1.passed ? 'Passed' : 'Failed';
  els.v2Status.textContent = c.v2.passed ? 'Passed' : 'Failed';
  els.v1Thread.scrollTop = 0;
  els.v2Thread.scrollTop = 0;
  showBanner(`Recorded eval snapshot (${c.scenarioId}) — Ground truth: ${c.groundTruthSummary}`);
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
    els.scenarioSelect.addEventListener('change', () => {
      loadReplayCase(els.scenarioSelect.value);
    });
    els.compareBtn.addEventListener('click', () => {
      loadReplayCase(els.scenarioSelect.value);
    });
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
      loadReplayCase(els.scenarioSelect.value);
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
    if (state.replayMode) loadReplayCase(els.scenarioSelect.value);
  });
}

init();
